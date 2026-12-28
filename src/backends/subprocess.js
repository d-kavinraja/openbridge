// src/backends/subprocess.js — helpers shared by the CLI subprocess backends.
//
// Harnesses fan out (titles, subagents, retries). Without a bound, every
// parallel request becomes another full CLI process on the user's machine.

/** Create an abort-aware FIFO limiter: `await run(fn, signal)`. */
export function createLimiter(max = 4) {
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('Limiter needs a positive integer');
  let active = 0;
  const waiting = [];

  const release = () => {
    const next = waiting.shift();
    // Hand the slot over directly so a new caller can't jump the queue.
    if (next) next.start();
    else active--;
  };

  const acquire = (signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    if (active < max) {
      active++;
      return resolve();
    }
    const entry = {
      start() {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = () => {
      const at = waiting.indexOf(entry);
      if (at >= 0) waiting.splice(at, 1);
      reject(signal.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiting.push(entry);
  });

  return {
    async run(fn, signal = null) {
      await acquire(signal);
      try {
        return await fn();
      } finally {
        release();
      }
    },
    get active() { return active; },
    get queued() { return waiting.length; },
  };
}

/** Clients compact their history when they see this error, so keep the wording. */
export function promptTooLong(id) {
  return Object.assign(new Error(`prompt is too long: the conversation exceeds what the ${id} CLI accepts`), {
    statusCode: 400, code: 'context_length_exceeded',
  });
}

/** Map a CLI failure to a status without echoing prompts or raw diagnostics. */
export function classifyCliFailure(id, message, signalled = false) {
  const fail = (statusCode, text) => Object.assign(new Error(id + ' CLI ' + text), { statusCode });
  if (/unknown feature flag|unknown configuration field|flags? provided but not defined|unexpected argument/i.test(message)) {
    return fail(502, 'does not support the options that keep its own tools off. Update it and retry.');
  }
  if (/context.?(window|length)|(prompt|input) (is )?too long|input exceeds/i.test(message)) return promptTooLong(id);
  if (/usage limit|hit your .{0,20}limit|quota|rate.?limit|resource.?exhausted/i.test(message)) {
    // Account limits last hours, so client retries would only spawn more CLIs.
    return Object.assign(fail(429, 'has reached its usage limit. Wait for the reset or pick another provider.'), { retryable: false });
  }
  if (/credit balance|insufficient (?:credits?|funds)|out of credits?|payment required|billing|spend(?:ing)? limit/i.test(message)) {
    // Billing failures will not clear during a client retry loop; surface them once.
    return Object.assign(fail(402, 'has no remaining credit. Check billing or pick another provider.'), { retryable: false });
  }
  if (/invalid model selection|model is not supported|unknown model|model .*not (recognized|found)|issue with the selected model/i.test(message)) {
    return fail(400, 'rejected the selected model');
  }
  if (/not (logged|signed) in|please (log|sign) in|unauthorized|authentication/i.test(message)) {
    return fail(401, 'is not signed in');
  }
  return signalled
    ? fail(504, 'stopped before completion')
    : fail(502, 'failed. Check sign-in and quota.');
}
