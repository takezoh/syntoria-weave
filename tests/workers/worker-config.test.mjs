import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = new URL('../../', import.meta.url);

test('the private Worker renderer binds one owner and uses the configured DLQ without attaching its consumer', async t => {
  const work = await mkdtemp(join(tmpdir(), 'worker-config-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  await mkdir(join(work, 'scripts'));
  await cp(new URL('scripts/render-worker-config.mjs', root), join(work, 'scripts/render-worker-config.mjs'));
  await cp(new URL('infra/cloudflare/', root), join(work, 'infra/cloudflare'), { recursive: true });
  const args = ['scripts/render-worker-config.mjs', 'infra/cloudflare/runtime-input.example.json'];
  await run(process.execPath, args, { cwd: work });
  const path = join(work, '.local/cloudflare/wrangler.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(config.vars.OWNER_ID, 'example-owner');
  assert.equal(config.vars.OWNER_EMAIL, 'owner@example.com');
  assert.equal(Object.hasOwn(config.vars, 'WRITE_MODE'), false);
  assert.deepEqual(config.compatibility_flags, ['global_fetch_strictly_public']);
  assert.equal(config.vars.ITEM_DLQ_NAME, config.queues.consumers[0].dead_letter_queue);
  assert.equal(config.queues.consumers.length, 1);
  assert.equal(config.assets.run_worker_first, true);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  await assert.rejects(run(process.execPath, args, { cwd: work }));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
});
