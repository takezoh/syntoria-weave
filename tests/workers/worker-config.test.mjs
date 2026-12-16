import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = new URL('../../', import.meta.url);

test('the private renderer keeps both existing Worker versions route and Queue free', async t => {
  const work = await mkdtemp(join(tmpdir(), 'worker-config-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  await mkdir(join(work, 'scripts'));
  await cp(new URL('scripts/render-worker-config.mjs', root), join(work, 'scripts/render-worker-config.mjs'));
  await cp(new URL('infra/cloudflare/', root), join(work, 'infra/cloudflare'), { recursive: true });
  const args = ['scripts/render-worker-config.mjs', 'infra/cloudflare/runtime-input.example.json'];
  await run(process.execPath, args, { cwd: work });
  const configs = {};
  for (const role of ['web', 'bot']) {
    const path = join(work, '.local/cloudflare/wrangler-' + role + '.jsonc');
    const config = JSON.parse(await readFile(path, 'utf8'));
    configs[role] = config;
    assert.equal(config.name, 'example-items-' + role);
    assert.equal(config.vars.OWNER_ID, 'example-owner');
    assert.equal(config.vars.OWNER_EMAIL, 'owner@example.com');
    assert.equal(Object.hasOwn(config.vars, 'WRITE_MODE'), false);
    assert.deepEqual(config.compatibility_flags, ['global_fetch_strictly_public']);
    assert.equal(Object.hasOwn(config, 'routes'), false);
    assert.equal(Object.hasOwn(config, 'queues'), false);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
  }
  assert.deepEqual(configs.web.d1_databases, configs.bot.d1_databases);
  assert.deepEqual(configs.web.vars, configs.bot.vars);
  assert.equal(configs.web.assets.run_worker_first, true);
  assert.equal(Object.hasOwn(configs.bot, 'assets'), false);
  await assert.rejects(run(process.execPath, args, { cwd: work }));
  for (const role of ['web', 'bot']) {
    const path = join(work, '.local/cloudflare/wrangler-' + role + '.jsonc');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), configs[role]);
  }
});
