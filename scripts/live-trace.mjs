// Preloaded into the gateway by live-matrix.mjs. Records which markers each
// model request carried, never the request itself.
import http from 'node:http';
import { appendFileSync } from 'node:fs';

const { LIVE_TRACE_FILE: file, LIVE_TRACE_HINT: hint, LIVE_TRACE_SECRET: secret } = process.env;
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function traced(event, req, res, ...rest) {
  if (event === 'request' && file && req.method === 'POST' && req.url.startsWith('/v1')) {
    const chunks = [];
    const started = Date.now();
    req.on('data', c => chunks.push(c));
    res.on('close', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      appendFileSync(file, JSON.stringify({
        path: req.url.split('?')[0], status: res.statusCode, ms: Date.now() - started,
        bytes: body.length, hint: body.includes(hint), secret: body.includes(secret),
        finished: res.writableFinished,
      }) + '\n');
    });
  }
  return emit.call(this, event, req, res, ...rest);
};
