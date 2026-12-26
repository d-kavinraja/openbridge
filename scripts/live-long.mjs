// Long-session scenarios for live-matrix.mjs: a graded coding task and a
// multi-turn chat that resumes the client's own session between launches.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BIG_COUNT = 300;
const bigLine = (i, value = i * 7) => `export function code${i}() { return ${value}; } // entry ${i}`;

const SPEC = `# Shop toolkit
Fix the files so they match this spec. Do not add dependencies.

1. src/money.js \`toCents(text)\`: "12.34" -> 1234, "1,234.5" -> 123450, "-0.07" -> -7. Throw TypeError for anything that is not a number.
2. src/cart.js \`total(items, percentOff)\`: items are {price, qty} in cents. Subtract the discount from the whole sum, then round the resulting total half up. It is never negative.
3. src/csv.js \`parseCsv(text)\`: returns rows of strings. Support quoted fields with commas, newlines and doubled quotes, and both LF and CRLF. A trailing newline adds no row. Empty text gives [].
4. src/big.js: every codeN() must return N * 7. Exactly one is wrong. Fix that line only and leave the rest of the file untouched.
5. Create src/report.js exporting \`report(csvText, percentOff)\`. The CSV has the header name,price,qty with prices like "12.34". Use the other modules. Return exactly this string, where the total has two decimals: \`Items: <row count>\\nTotal: $<total>\\nPath: C:\\\\shop\\\\"café"\\n\`. In that result \\\\ is one backslash and \\n is a newline.
`;

const FILES = {
  'package.json': '{ "name": "shop", "type": "module" }\n',
  'SPEC.md': SPEC,
  'src/money.js': 'export function toCents(text) {\n  return parseFloat(text) * 100;\n}\n',
  'src/cart.js': 'export function total(items, percentOff = 0) {\n  let sum = 0;\n  for (const item of items) sum += item.price;\n  return sum - percentOff;\n}\n',
  'src/csv.js': "export function parseCsv(text) {\n  return text.split('\\n').map(line => line.split(','));\n}\n",
};

export const TASK_PROMPT = 'Read SPEC.md in the current directory and make every change it asks for, editing the files in place. Read each source file before changing it. Use only file tools: do not run any shell commands, and check your work by reading. When finished, reply with DONE.';

export function setupTask(dir) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text);
  const wrong = randomInt(120, 280);
  writeFileSync(join(dir, 'src/big.js'), Array.from({ length: BIG_COUNT }, (_, i) => bigLine(i, i === wrong ? i * 7 + 1 : i * 7)).join('\n') + '\n');
}

/** Return a list of failed checks; empty means the task was done correctly. */
export async function gradeTask(dir) {
  const failures = [];
  const load = file => import(`${pathToFileURL(join(dir, file)).href}?v=${randomUUID()}`);
  const check = async (name, fn) => {
    try { if (!await fn()) failures.push(name); } catch (err) { failures.push(`${name} (${String(err.message).split('\n')[0]})`); }
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  await check('toCents', async () => {
    const { toCents } = await load('src/money.js');
    let threw = 0;
    for (const bad of ['abc', '', '12x']) try { toCents(bad); } catch (e) { if (e instanceof TypeError) threw++; }
    return same([toCents('12.34'), toCents('1,234.5'), toCents('-0.07'), toCents('1.15'), threw], [1234, 123450, -7, 115, 3]);
  });
  await check('total', async () => {
    const { total } = await load('src/cart.js');
    return same([total([{ price: 101, qty: 5 }], 10), total([{ price: 5, qty: 1 }], 150), total([], 5)], [455, 0, 0]);
  });
  await check('parseCsv', async () => {
    const { parseCsv } = await load('src/csv.js');
    return same(parseCsv('a,"b,""x""\nz"\r\n1,\r\n'), [['a', 'b,"x"\nz'], ['1', '']]) && same(parseCsv(''), []);
  });
  await check('big.js', () => readFileSync(join(dir, 'src/big.js'), 'utf8').replaceAll('\r\n', '\n').trimEnd()
    === Array.from({ length: BIG_COUNT }, (_, i) => bigLine(i)).join('\n'));
  await check('report', async () => {
    const { report } = await load('src/report.js');
    return report('name,price,qty\n"Tea, green",12.34,2\nMug,"1,000.10",1\n', 10) === 'Items: 2\nTotal: $922.30\nPath: C:\\shop\\"café"\n';
  });
  const extra = [...readdirSync(dir), ...readdirSync(join(dir, 'src')).map(f => `src/${f}`)]
    .filter(f => !['src', 'src/big.js', 'src/report.js', 'files.cjs', ...Object.keys(FILES)].includes(f));
  if (extra.length) failures.push(`unexpected files: ${extra.join(', ')}`);
  return failures;
}

export function setupChat(dir) {
  const facts = { code: `heron-${randomBytes(3).toString('hex')}`, a: randomInt(1000, 9000), b: randomInt(1000, 9000) };
  writeFileSync(join(dir, 'value.txt'), String(facts.b));
  facts.turns = [
    [`For later in this chat: my project code is ${facts.code} and my number is ${facts.a}. Reply with just OK.`, []],
    ['Read value.txt in the current directory and reply with only the number in it.', [facts.b]],
    ['Add my number to the number from the file. Reply with only the sum, without separators.', [facts.a + facts.b]],
    ['Write a numbered list from 1 to 60. Each line must name a different common object and describe it in about ten words. End with the line LIST-END.', ['60', 'LIST-END']],
    ['Without reading any files again, reply on one line with my project code, my number, the number from the file, and their sum. Use no separators inside numbers.', [facts.code, facts.a, facts.b, facts.a + facts.b]],
  ];
  return facts;
}

/** Client arguments for one chat turn. `session` is null on the first turn. */
export const CHAT_ARGS = {
  claude: (prompt, session, state) => {
    state.id ??= randomUUID();
    return ['-p', '--allowedTools', 'Read', '--strict-mcp-config', '--setting-sources', '', session ? '--resume' : '--session-id', state.id, prompt];
  },
  codex: (prompt, session, state, base) => ['exec', ...(session ? ['resume'] : []), ...base, '--json', ...(session ? [session] : []), prompt],
  agy: (prompt, session) => ['--output-format', 'json', ...(session ? ['--conversation', session] : []), '--print', prompt],
  opencode: (prompt, session) => ['run', '--format', 'json', ...(session ? ['--session', session] : []), prompt],
};

/** Find the session id a client printed on its first turn. */
export function findSession(client, output, state) {
  if (client === 'claude') return state.id;
  const pattern = { codex: /"thread_id":"([^"]+)"/, agy: /"conversation_id":\s*"([^"]+)"/, opencode: /"sessionID":"([^"]+)"/ }[client];
  return pattern.exec(output)?.[1] || null;
}

