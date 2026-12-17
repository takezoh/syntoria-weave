import { open, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCutoverControl, sealCutoverSource, validateCutoverPlan } from './cloudflare-cutover-control.mjs';
import { cloudflareCutoverTarget } from './cloudflare-cutover-d1.mjs';
import { captureRemoteCutoverSource } from './cloudflare-cutover-source.mjs';

const argc = { preflight: 1, capture: 2, import: 3, assess: 4, release: 5, refence: 2 };

async function readPrivate(path) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('cutover_input_not_private');
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

async function writePrivate(path, readValue) {
  const file = await open(path, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify(await readValue())); }
    finally { await file.close(); }
  } catch (error) {
    await unlink(path);
    throw error;
  }
}

async function readCredential() {
  const stream = createReadStream(null, { fd: 3, autoClose: true, signal: AbortSignal.timeout(15_000) });
  const parts = [];
  let bytes = 0;
  for await (const part of stream) {
    bytes += part.length;
    if (bytes > 16_384) throw new Error('invalid_cutover_credential');
    parts.push(part);
  }
  const buffer = Buffer.concat(parts);
  try { return buffer.toString('utf8').trim(); }
  finally {
    buffer.fill(0);
    for (const part of parts) part.fill(0);
  }
}

async function run([command, ...args]) {
  if (!Object.hasOwn(argc, command) || args.length !== argc[command]) throw new Error('invalid_cutover_command');
  const [planFile, captureFile, ledgerFile, assessmentFile, signoffFile] = args;
  const plan = validateCutoverPlan(await readPrivate(planFile));
  if (command === 'capture') {
    await writePrivate(captureFile, async () =>
      sealCutoverSource(plan, await captureRemoteCutoverSource(plan, await readCredential())));
    return {};
  }
  const token = await readCredential();
  if (!/^[\x21-\x7e]{1,2048}$/u.test(token)) throw new Error('invalid_cutover_credential');
  const control = createCutoverControl({ target: cloudflareCutoverTarget(plan, token), now: () => new Date().toISOString() });
  if (command === 'preflight') return control.preflight(plan);
  if (command === 'refence') return control.refence(plan, await readPrivate(captureFile));
  const capture = await readPrivate(captureFile);
  const ledger = await readPrivate(ledgerFile);
  if (command === 'import') return control.import(plan, capture, ledger);
  if (command === 'assess') {
    await writePrivate(assessmentFile, () => control.assess(plan, capture, ledger));
    return {};
  }
  return control.release(plan, capture, ledger, await readPrivate(assessmentFile), await readPrivate(signoffFile));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify({ status: 'ok', result: await run(process.argv.slice(2)) })); }
  catch (error) {
    const code = /^[a-z][a-z0-9_]{2,79}$/u.test(error.message) ? error.message : 'cutover_operation_failed';
    console.error(JSON.stringify({ status: 'failed', code }));
    process.exitCode = 1;
  }
}
