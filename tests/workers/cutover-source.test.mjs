import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { captureCutoverSnapshot, cutoverConnection } from '../../scripts/cloudflare-cutover-source.mjs';
import { grantExport, grantRuntime, migrate } from '../../lib/adapters/postgres/migrations.ts';
import pgDriver from 'pg';
import { postgresFixture } from '../helpers/postgres.mjs';

const secretCanary = 'synthetic-dsn-canary';
const owner = 'synthetic-owner';
const fixturePlan = {
  source: { host: '127.0.0.1', port: 5432, database: 'postgres', fence_sha256: 'a'.repeat(64) },
  target: { account_id: 'b'.repeat(32), database_id: '11111111-1111-4111-8111-111111111111',
    database_name: 'synthetic-d1',
    web: { worker: 'synthetic-web', host: 'web.example.test', old_version: '11111111-1111-4111-8111-111111111111', new_version: '22222222-2222-4222-8222-222222222222' },
    bot: { worker: 'synthetic-bot', host: 'bot.example.test', old_version: '11111111-1111-4111-8111-111111111111', new_version: '33333333-3333-4333-8333-333333333333' },
  },
  owner_id: owner, owner_email: 'owner@example.test', epoch: '33333333-3333-4333-8333-333333333333', access_issuer: 'https://access.example.test', web_audience: 'web', mcp_audience: 'mcp',
};

test('source DSN is pinned to the approved host, port and database and requires TLS binding', () => {
  const accepted = 'postgresql://fixture:' + secretCanary + '@127.0.0.1/postgres?sslmode=require&channel_binding=require';
  assert.equal(cutoverConnection(fixturePlan, accepted).enableChannelBinding, true);
  for (const bad of [accepted.replace('require&channel', 'disable&channel'), accepted.replace('=require', '=allow'),
    accepted.replace('binding=require', 'binding=prefer'), accepted.replace('127.0.0.1', 'localhost'),
    accepted.replace('/postgres?', '/different?'), accepted.replace('/postgres?', ':5433/postgres?'),
    accepted + '&channel_binding=require', accepted + '&sslrootcert=/not-approved']) {
    assert.throws(() => cutoverConnection(fixturePlan, bad), { message: 'source_connection_mismatch' });
  }
});

test('production capture command uses local synthetic TLS and writes a private, same-snapshot artifact', async t => {
  const pg = await postgresFixture();
  let admin, runtime, closing = false;
  t.after(async () => {
    closing = true;
    try { await Promise.all([admin?.end(), runtime?.end()]); }
    finally { await pg.close(); }
  });
  const directory = await mkdtemp(join(tmpdir(), 'cutover-capture-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const databasePath = (await pg.admin.query('SHOW data_directory')).rows[0].data_directory;
  const cert = join(databasePath, 'cutover-test.crt');
  const key = join(databasePath, 'cutover-test.key');
  assert.equal(spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=synthetic', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  { stdio: 'ignore' }).status, 0);
  await chmod(key, 0o600);
  await pg.admin.query("CREATE ROLE cutover_export LOGIN PASSWORD 'only-synthetic-export-password'");
  await pg.admin.query('CREATE ROLE cutover_trust LOGIN');
  await pg.admin.query("CREATE DATABASE cutover_synthetic TEMPLATE template0 ENCODING 'UTF8'");
  const localAdmin = new URL(pg.url);
  localAdmin.username = 'postgres';
  localAdmin.pathname = '/cutover_synthetic';
  admin = new pgDriver.Pool({ connectionString: localAdmin.href });
  const runtimeUrl = new URL(pg.url);
  runtimeUrl.pathname = localAdmin.pathname;
  runtime = new pgDriver.Pool({ connectionString: runtimeUrl.href });
  for (const pool of [admin, runtime]) pool.on('error', error => {
    if (!(closing && error.code === '57P01')) throw error;
  });
  await migrate(admin, 'db/postgres/migrations');
  await grantExport(admin, 'cutover_export');
  await grantRuntime(admin, 'action_runtime');
  const hba = join(databasePath, 'pg_hba.conf');
  await writeFile(hba, 'hostssl all cutover_trust 127.0.0.1/32 trust\n' + await readFile(hba, 'utf8'));
  await pg.admin.query("ALTER SYSTEM SET ssl_cert_file='cutover-test.crt'");
  await pg.admin.query("ALTER SYSTEM SET ssl_key_file='cutover-test.key'");
  await pg.admin.query("ALTER SYSTEM SET ssl='on'");
  await pg.admin.query('SELECT pg_reload_conf()');
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await pg.admin.query('SHOW ssl')).rows[0].ssl === 'on') break;
    await wait(50);
  }
  assert.equal((await pg.admin.query('SHOW ssl')).rows[0].ssl, 'on');
  await admin.query("INSERT INTO identity.subjects (issuer,subject,user_id) VALUES ('urn:synthetic','subject-canary',$1)", [owner]);
  await admin.query("INSERT INTO state.mcp_subscriptions (user_id,connection_id,resource,expires_at) VALUES ($1,'subscription-canary','action-state://current','2000-01-01Z')", [owner]);
  const url = new URL(pg.url);
  url.pathname = '/cutover_synthetic';
  url.username = 'cutover_export';
  url.password = 'only-synthetic-export-password';
  url.search = '?sslmode=require&channel_binding=require';
  const pin = { ...fixturePlan, source: { ...fixturePlan.source, port: Number(url.port), database: 'cutover_synthetic' } };
  const plan = join(directory, 'plan.json');
  await writeFile(plan, JSON.stringify(pin), { mode: 0o600 });

  async function run(dsn, output, ca = cert) {
    const child = spawn(process.execPath, ['--import', './scripts/testing/register-loader.mjs',
      'scripts/cloudflare-cutover.mjs', 'capture', plan, output],
    { env: { ...process.env, NODE_EXTRA_CA_CERTS: ca }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', value => { stdout += value; });
    child.stderr.setEncoding('utf8').on('data', value => { stderr += value; });
    child.stdio[3].on('error', () => {});
    child.stdio[3].end(dsn.href);
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.doesNotMatch(stdout + stderr, /only-synthetic-export-password|subject-canary|subscription-canary/u);
    return { code, stdout, stderr };
  }

  const output = join(directory, 'source.json');
  const captured = await run(url, output);
  assert.equal(captured.code, 0, captured.stderr);
  assert.deepEqual(JSON.parse(captured.stdout), { status: 'ok', result: {} });
  const readback = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(readback.source.transfer.tables['identity.subjects'][0].user_id, owner);
  assert.equal(readback.source.inventory.tables['state.mcp_subscriptions'][0].user_id, owner);
  assert.equal(readback.source.inventory.sourceSha256, readback.source.manifest.sha256);
  assert.equal((await run(url, output)).code, 1);
  const untrusted = await run(url, join(directory, 'untrusted.json'), '');
  assert.equal(untrusted.code, 1);
  const trust = new URL(url);
  trust.username = 'cutover_trust';
  const rejected = await run(trust, join(directory, 'trust.json'));
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /source_channel_binding_unavailable/u);
  await assert.rejects(readFile(join(directory, 'trust.json')), { code: 'ENOENT' });
  await assert.rejects(captureCutoverSnapshot(runtime, pin.source), /authorized administrative export/);
  await admin.query('ALTER TABLE state.actions ENABLE ROW LEVEL SECURITY');
  const filtered = await run(url, join(directory, 'filtered.json'));
  assert.equal(filtered.code, 1);
  assert.match(filtered.stderr, /source_visibility_unavailable/u);
  await admin.query('ALTER TABLE state.actions DISABLE ROW LEVEL SECURITY');
  await admin.query('UPDATE public.schema_migrations SET checksum=$1 WHERE version=$2', ['tampered', '0001_state.sql']);
  await assert.rejects(captureCutoverSnapshot(admin, pin.source), /source_journal_mismatch/);
});
