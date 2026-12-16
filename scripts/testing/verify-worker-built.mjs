import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { unstable_readConfig } from 'wrangler';

const require = createRequire(import.meta.url);
const wrangler = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare');
const origin = 'https://items.example.test';
const issuer = 'https://access.example.test';
const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';
const opA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const opB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('built Worker isolates share D1, reject a competing revision, and roll back a failing SQL batch', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const bundle = await readFile(new URL('../../dist/worker/index.mjs', import.meta.url), 'utf8');
  const out = fileURLToPath(new URL('../../dist/worker/', import.meta.url));
  const modules = [
    { type: 'ESModule', path: out + 'fixture.mjs', contents: `
      import { createItemWorker } from './index.mjs';
      const keys = () => crypto.subtle.importKey('jwk', ${JSON.stringify(jwk)}, {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['verify']);
      export default createItemWorker({ keys });
    ` },
    { type: 'ESModule', path: out + 'index.mjs', contents: bundle },
  ];
  const config = unstable_readConfig({ config: 'infra/cloudflare/wrangler.example.jsonc' });
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.vars.WRITE_MODE, 'blocked');
  assert.equal(config.assets.run_worker_first, true);
  assert.equal(config.d1_databases[0].binding, 'DATA');
  assert.equal(config.queues.consumers[0].queue, config.queues.producers[0].queue);
  const common = {
    compatibilityDate: '2026-12-03', modulesRoot: out, modules,
    routes: [origin + '/*'],
    d1Databases: { DATA: 'synthetic-item-d1' },
    assets: { directory: out + 'assets', binding: 'ASSETS', run_worker_first: true },
    outboundService: () => new Response('Unexpected outbound request.', { status: 502 }),
    bindings: {
      APP_ORIGIN: origin, ACCESS_ISSUER: issuer, WEB_AUDIENCE: 'web', MCP_AUDIENCE: 'mcp', WRITE_MODE: 'enabled',
    },
  };
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{ ...common, name: 'items-a' }, { ...common, name: 'items-b' }],
    host: '127.0.0.1',
  }));
  t.after(() => mf.dispose());
  const database = await mf.getD1Database('DATA', 'items-a');
  const schema = await readFile(new URL('../../db/d1/migrations/0001_items.sql', import.meta.url), 'utf8');
  await database.batch(schema.split(';').map(line => line.trim()).filter(Boolean).map(sql => database.prepare(sql)));
  await database.batch([
    database.prepare("INSERT INTO user_heads VALUES ('user-a',0,'epoch-a'), ('user-b',0,'epoch-b')"),
    database.prepare(`INSERT INTO admissions VALUES
      ('https://access.example.test','mcp-a','mcp','user-a','actor-a','client',1,1,1),
      ('https://access.example.test','web-a','web','user-a','person-a','user',1,1,1),
      ('https://access.example.test','bot-b','mcp','user-b','actor-b','bot',1,1,0)`),
  ]);
  const workerA = await mf.getWorker('items-a');
  const workerB = await mf.getWorker('items-b');
  const token = (subject, aud) => new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer)
    .setAudience(aud).setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const jwtA = await token('mcp-a', 'mcp');
  const jwtB = await token('bot-b', 'mcp');
  const jwtWeb = await token('web-a', 'web');
  assert.equal((await workerA.fetch(origin + '/index.html')).status, 401);
  const asset = await workerA.fetch(origin + '/items.js', { headers: { 'cf-access-jwt-assertion': jwtWeb } });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('cache-control'), 'private, no-store');
  assert.match(await asset.text(), /get_item_operation/);
  async function rpc(worker, jwt, name, args) {
    const response = await worker.fetch(origin + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + jwt },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result.structuredContent;
  }
  const change = (operation_id, id, expected_revision = 0) => ({ operation_id, schemaVersion: 2, expected_revision,
    change: { kind: 'put_item', id, title: 'Synthetic title', notes: 'NUL\0 emoji 🪴 lone \ud800\n' } });
  const contenders = [change(opA, firstId), change(opB, secondId)];
  const results = await Promise.all(contenders.map((args, index) => rpc(index ? workerB : workerA, jwtA, 'apply_item_change', args)));
  const winner = results.findIndex(result => result.revision === 1);
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].error.code, 'revision_conflict');
  assert.deepEqual(await rpc(workerB, jwtA, 'apply_item_change', contenders[winner]), results[winner]);
  assert.deepEqual((await rpc(workerB, jwtB, 'list_items', {})).items, []);

  const web = await workerA.fetch(origin + '/api/session', { headers: { 'cf-access-jwt-assertion': jwtWeb } });
  assert.equal(web.status, 200);
  const { csrf_token } = await web.json();
  const items = await workerA.fetch(origin + '/api/items', { method: 'POST', headers: {
    'cf-access-jwt-assertion': jwtWeb, 'content-type': 'application/json', 'x-csrf-token': csrf_token, origin,
  }, body: JSON.stringify({ name: 'list_items', arguments: {} }) });
  assert.equal(items.status, 200, await items.clone().text());
  assert.deepEqual((await items.json()).items.map(row => row.notes), [contenders[winner].change.notes]);

  await assert.rejects(database.batch([
    database.prepare("UPDATE user_heads SET revision=2 WHERE user_id='user-a'"),
    database.prepare("INSERT INTO item_outbox (user_id,revision,epoch) VALUES ('user-a',999,'epoch-a')"),
  ]));
  assert.equal((await database.prepare("SELECT revision FROM user_heads WHERE user_id='user-a'").first()).revision, 1);
  assert.equal((await database.prepare("SELECT COUNT(*) AS total FROM operation_receipts WHERE user_id='user-a'").first()).total, 1);
  assert.equal((await database.prepare("SELECT COUNT(*) AS total FROM item_outbox WHERE user_id='user-a'").first()).total, 1);
});
