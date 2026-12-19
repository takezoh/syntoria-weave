import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { unstable_readConfig } from 'wrangler';
import { applyD1Backup, captureD1Backup, compareRecovery, createBackup, d1ImportSql, restoreBackup } from '../cloudflare-transfer.mjs';
import { publishBackupObject, readBackupObject } from '../cloudflare-backup-object.mjs';

const require = createRequire(import.meta.url);
const wrangler = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare');
const origin = 'https://items.example.test';
const botOrigin = 'https://items-bot.example.test';
const issuer = 'https://access.example.test';
const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';
const opA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const opB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const at = '2026-12-16T09:00:00.000Z';

test('built Web and Bot Workers share D1, reject a competing revision, and roll back a failing SQL batch', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const bundle = await readFile(new URL('../../dist/worker/index.mjs', import.meta.url), 'utf8');
  const out = fileURLToPath(new URL('../../dist/worker/', import.meta.url));
  const modules = [
    { type: 'ESModule', path: out + 'fixture.mjs', contents: `
      import { createItemWorker } from './index.mjs';
      const keys = () => crypto.subtle.importKey('jwk', ${JSON.stringify(jwk)}, {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['verify']);
      export default createItemWorker({ keys, now: () => '2026-12-16T09:00:00.000Z', itemStreamInterval: 20 });
    ` },
    { type: 'ESModule', path: out + 'index.mjs', contents: bundle },
  ];
  const config = unstable_readConfig({ config: 'infra/cloudflare/wrangler.example.jsonc' });
  assert.deepEqual(config.compatibility_flags, ['global_fetch_strictly_public']);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.vars.OWNER_ID, 'example-owner');
  assert.equal(config.assets.run_worker_first, true);
  assert.equal(config.d1_databases[0].binding, 'DATA');
  assert.deepEqual(config.queues, { producers: [], consumers: [] });
  assert.equal(config.routes, undefined);
  const common = {
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags, modulesRoot: out, modules,
    d1Databases: { DATA: 'synthetic-item-d1' },
    r2Buckets: { BACKUPS: 'synthetic-item-backups' },
    assets: { directory: out + 'assets', binding: 'ASSETS', run_worker_first: true },
    outboundService: () => new Response('Unexpected outbound request.', { status: 502 }),
    bindings: {
      APP_ORIGIN: origin, MCP_ORIGIN: botOrigin, ACCESS_ISSUER: issuer, WEB_AUDIENCE: 'web', MCP_AUDIENCE: 'mcp', OWNER_ID: 'user-a', OWNER_EMAIL: 'owner@example.test',
    },
  };
  const capacityFixtures = ['capacity', 'receipt-ok', 'receipt-fail', 'large-note'];
  const botConfig = { ...common, assets: undefined };
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [
      { ...common, name: 'items-a', routes: [origin + '/*'] },
      { ...botConfig, name: 'items-b', routes: [botOrigin + '/*'] },
      { ...common, name: 'items-observer' },
      { ...common, name: 'items-wrong-owner', bindings: { ...common.bindings, OWNER_ID: 'unrelated' } },
      ...['items-restored', 'items-bound', ...capacityFixtures].map(name => ({
        ...common, name, d1Databases: { DATA: 'synthetic-' + name + '-d1' },
      }))],
    host: '127.0.0.1',
  }));
  t.after(() => mf.dispose());
  const database = await mf.getD1Database('DATA', 'items-a');
  const restoredDatabase = await mf.getD1Database('DATA', 'items-restored');
  const boundDatabase = await mf.getD1Database('DATA', 'items-bound');
  const d1Statements = (db, sql) => sql.trim().split(/;\s*\n/u).map(line => line.trim()).filter(Boolean).map(line => db.prepare(line));
  const capacityDatabases = await Promise.all(capacityFixtures.map(name => mf.getD1Database('DATA', name)));
  for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql', '0007_cutover_fence_generation.sql', '0008_comments.sql', '0009_perspective_view.sql']) {
    const schema = await readFile(new URL('../../db/d1/migrations/' + migration, import.meta.url), 'utf8');
    for (const db of [database, restoredDatabase, boundDatabase, ...capacityDatabases]) await db.batch(d1Statements(db, schema));
  }
  await database.batch([
    database.prepare("INSERT INTO item_head VALUES ('user-a',0,'epoch-a')"),
    database.prepare(`INSERT INTO item_credentials VALUES
      ('https://access.example.test','mcp-a','mcp','actor-a','user',1,1,1),
      ('https://access.example.test','web-a','web','person-a','user',1,1,1),
      ('https://access.example.test','access-service:0123456789abcdef0123456789abcdef.access','mcp','actor-b','bot',1,1,0)`),
  ]);
  const workerA = await mf.getWorker('items-a');
  const workerB = { fetch: (url, init) => mf.dispatchFetch(url, init) };
  const token = (subject, aud, claims = { email: 'owner@example.test' }) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer)
      .setAudience(aud).setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const jwtA = await token('mcp-a', 'mcp');
  const jwtB = await token('', 'mcp', { type: 'app', common_name: '0123456789abcdef0123456789abcdef.access' });
  const jwtWeb = await token('web-a', 'web');
  const wrongOwner = await mf.getWorker('items-wrong-owner');
  assert.equal((await wrongOwner.fetch(origin + '/api/session', { headers: { 'cf-access-jwt-assertion': jwtWeb } })).status, 403);
  await assert.rejects(database.prepare("INSERT OR REPLACE INTO item_head VALUES ('user-b',0,'epoch-b')").run());
  assert.equal((await mf.dispatchFetch(origin + '/mcp')).status, 404);
  assert.equal((await mf.dispatchFetch(botOrigin + '/api/session')).status, 404);
  const botWorker = await mf.getWorker('items-b');
  for (const prefix of ['preview.', 'version-preview.']) {
    const previewOrigin = botOrigin.replace('https://', 'https://' + prefix);
    for (const [path, request] of [
      ['/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + jwtB, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_items', arguments: {} } }) }],
      ['/api/session', { headers: { 'cf-access-jwt-assertion': jwtWeb } }],
      ['/items.js', { headers: { 'cf-access-jwt-assertion': jwtWeb } }],
      ['/.well-known/oauth-protected-resource/mcp', {}],
    ]) {
      const denied = await botWorker.fetch(previewOrigin + path, request);
      assert.equal(denied.status, 404);
      assert.deepEqual(await denied.json(), { error: { code: 'not_found' } });
    }
  }
  assert.equal((await workerA.fetch(origin + '/index.html')).status, 401);
  const pageHeaders = { 'cf-access-jwt-assertion': jwtWeb };
  const workspaceRedirect = await mf.dispatchFetch(origin + '/workspace.html', { headers: pageHeaders, redirect: 'manual' });
  assert.equal(workspaceRedirect.status, 307);
  assert.equal(workspaceRedirect.headers.get('location'), '/workspace');
  for (const path of ['/workspace.html', '/workspace']) {
    const workspace = await mf.dispatchFetch(origin + path, { headers: pageHeaders });
    assert.equal(workspace.status, 200);
    assert.equal(workspace.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(workspace.headers.get('content-security-policy'), "frame-ancestors 'self'");
    assert.match(await workspace.text(), /ui\/initialize/);
  }
  const shell = await mf.dispatchFetch(origin + '/', { headers: pageHeaders });
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('x-frame-options'), 'DENY');
  assert.match(shell.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(shell.headers.get('referrer-policy'), 'no-referrer');
  // The Web shell's script is a Worker asset that relays to the Item API.
  const shellScript = (await readdir(out + 'assets/assets')).find(name => /^index-.*\.js$/.test(name));
  assert.ok(shellScript, 'the built Web shell script is present');
  const asset = await workerA.fetch(origin + '/assets/' + shellScript, { headers: { 'cf-access-jwt-assertion': jwtWeb } });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('cache-control'), 'private, no-store');
  assert.match(await asset.text(), /\/api\/items/);
  async function rpc(worker, jwt, name, args) {
    const response = await worker.fetch(botOrigin + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + jwt },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result.structuredContent;
  }
  const observer = await mf.getWorker('items-observer');
  const message = async (method, params) => {
    const response = await observer.fetch(botOrigin + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + jwtA },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method, params }),
    });
    return (await response.json()).result;
  };
  const open = (await message('tools/list', {})).tools.find(tool => tool.name === 'open_items');
  assert.equal(open._meta.ui.resourceUri, 'ui://action-tools/items');
  const [app] = (await message('resources/read', { uri: open._meta.ui.resourceUri })).contents;
  assert.equal(app.mimeType, 'text/html;profile=mcp-app');
  assert.match(app.text, /ui\/initialize/);
  assert.doesNotMatch(app.text, /<script[^>]* src=|<link[^>]* href=/i);
  assert.deepEqual(app._meta.ui.csp.connectDomains, []);
  const stream = await observer.fetch(botOrigin + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + jwtA,
      accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'subscriptions/listen' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'subscriptions/listen', params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      notifications: { resourceSubscriptions: ['item-state://current'] },
    } }),
  });
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  let received = '';
  const frame = async () => {
    while (!received.includes('\n\n')) {
      const part = await reader.read();
      assert.ok(!part.done, 'SSE ended before a complete frame');
      received += part.value;
    }
    const end = received.indexOf('\n\n');
    const encoded = received.slice(0, end);
    received = received.slice(end + 2);
    return JSON.parse(encoded.split('\n').find(line => line.startsWith('data: ')).slice(6));
  };
  assert.equal((await frame()).method, 'notifications/subscriptions/acknowledged');
  assert.equal((await frame()).params._meta.revision, 0);
  const change = (operation_id, id, expected_revision = 0) => ({ operation_id, schemaVersion: 2, expected_revision,
    change: { kind: 'put_item', id, title: 'Synthetic title', notes: 'NUL\0 emoji 🪴 lone \ud800\n' } });
  const { csrf_token: csrf } = await (await mf.dispatchFetch(origin + '/api/session', {
    headers: { 'cf-access-jwt-assertion': jwtWeb },
  })).json();
  const contenders = [change(opA, firstId), change(opB, secondId)];
  const results = await Promise.all([
    mf.dispatchFetch(origin + '/api/items', {
      method: 'POST', headers: { 'cf-access-jwt-assertion': jwtWeb, 'content-type': 'application/json', 'x-csrf-token': csrf, origin },
      body: JSON.stringify({ name: 'apply_item_change', arguments: contenders[0] }),
    }).then(response => response.json()),
    rpc(workerB, jwtA, 'apply_item_change', contenders[1]),
  ]);
  const winner = results.findIndex(result => result.revision === 1);
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].error.code, 'revision_conflict');
  assert.deepEqual(await rpc(workerB, jwtA, 'apply_item_change', contenders[winner]), results[winner]);
  assert.equal((await rpc(workerB, jwtB, 'list_items', {})).items.length, 1);
  const notified = await frame();
  assert.equal(notified.params._meta.revision, 1);
  assert.equal(notified.params._meta['io.modelcontextprotocol/subscriptionId'], 6);

  const web = await workerA.fetch(origin + '/api/session', { headers: { 'cf-access-jwt-assertion': jwtWeb } });
  assert.equal(web.status, 200);
  const { csrf_token } = await web.json();
  const items = await workerA.fetch(origin + '/api/items', { method: 'POST', headers: {
    'cf-access-jwt-assertion': jwtWeb, 'content-type': 'application/json', 'x-csrf-token': csrf_token, origin,
  }, body: JSON.stringify({ name: 'list_items', arguments: {} }) });
  assert.equal(items.status, 200, await items.clone().text());
  assert.deepEqual((await items.json()).items.map(row => row.notes), [contenders[winner].change.notes]);

  await assert.rejects(database.batch([
    database.prepare("UPDATE item_head SET revision=2 WHERE user_id='user-a'"),
    database.prepare("INSERT INTO item_outbox (user_id,revision,epoch) VALUES ('user-a',999,'epoch-a')"),
  ]));
  assert.equal((await database.prepare("SELECT revision FROM item_head WHERE user_id='user-a'").first()).revision, 1);
  assert.equal((await database.prepare("SELECT COUNT(*) AS total FROM operation_receipts WHERE user_id='user-a'").first()).total, 1);
  assert.equal((await database.prepare("SELECT COUNT(*) AS total FROM item_outbox WHERE user_id='user-a'").first()).total, 1);

  const fence = database.prepare('INSERT INTO migration_fences (user_id,epoch) VALUES (?,?)');
  await fence.bind('user-a', 'epoch-a').run();
  assert.equal((await rpc(workerA, jwtA, 'apply_item_change', {
    ...change('cccccccc-cccc-4ccc-8ccc-cccccccccccc', secondId, 1),
  })).error.code, 'cutover_blocked');
  await database.prepare("UPDATE item_credentials SET enabled=0, version=version+1 WHERE subject='mcp-a'").run();
  const stoppedAt = performance.now();
  assert.equal((await reader.read()).done, true);
  assert.ok(performance.now() - stoppedAt < 4_000, 'revocation closes the stream before its normal timeout');
  assert.equal((await workerA.fetch(botOrigin + '/mcp', { headers: { authorization: 'Bearer ' + jwtA } })).status, 403);
  assert.equal((await rpc(workerB, jwtB, 'list_items', {})).revision, 1);

  const bucket = await mf.getR2Bucket('BACKUPS', 'items-a');
  const artifact = await captureD1Backup(database);
  const { user_id, revision } = artifact.data.tables.item_head[0];
  const observedHead = { user_id, revision };
  const currentCredentials = artifact.data.tables.item_credentials.filter(row => row.subject === 'web-a');
  const credentialLedger = { owner_id: user_id, credentials: currentCredentials };

  const obsolete = { ...artifact, data: { ...artifact.data, version: 4 } };
  const archiveKeys = (await bucket.list()).objects.map(object => object.key);
  await assert.rejects(publishBackupObject(bucket, obsolete), /backup_manifest_mismatch/);
  assert.deepEqual((await bucket.list()).objects.map(object => object.key), archiveKeys);
  const expectedObject = await publishBackupObject(bucket, artifact);
  assert.equal(await publishBackupObject(bucket, artifact), expectedObject);
  assert.deepEqual(await readBackupObject(bucket, expectedObject), artifact);
  await assert.rejects(readBackupObject(bucket, 'a'.repeat(64)), /backup_object_incomplete/);
  const incomplete = createBackup({ ...artifact.data.tables, item_credentials: currentCredentials });
  let interruptedHash;
  await assert.rejects(publishBackupObject({
    put: (key, body, options) => {
      const [, hash, name] = key.split('/');
      interruptedHash = hash;
      if (name === 'complete.json') throw new Error('Synthetic interruption');
      return bucket.put(key, body, options);
    },
    get: key => bucket.get(key),
  }, incomplete), /Synthetic interruption/);
  await assert.rejects(readBackupObject(bucket, interruptedHash), /backup_object_incomplete/);
  assert.equal(await publishBackupObject(bucket, incomplete), interruptedHash);
  assert.deepEqual(await readBackupObject(bucket, interruptedHash), incomplete);

  const recovered = await readBackupObject(bucket, expectedObject);
  const restore = createBackup(restoreBackup(recovered, credentialLedger, 'new-epoch'));
  await restoredDatabase.batch(d1Statements(restoredDatabase, d1ImportSql(restore)));
  const readback = await captureD1Backup(restoredDatabase);
  const compared = compareRecovery({ backup: recovered, credential_ledger: credentialLedger, observed_head: observedHead }, readback);
  assert.deepEqual(compared.findings, []);
  const restoredWorker = await mf.getWorker('items-restored');
  const oldAuth = await restoredWorker.fetch(botOrigin + '/mcp', { headers: { authorization: 'Bearer ' + jwtA } });
  assert.equal(oldAuth.status, 403);
  const omittedBot = await restoredWorker.fetch(botOrigin + '/mcp', { headers: { authorization: 'Bearer ' + jwtB } });
  assert.equal(omittedBot.status, 403);
  const restoredWeb = await restoredWorker.fetch(origin + '/api/items', { method: 'POST', headers: {
    'cf-access-jwt-assertion': jwtWeb, 'content-type': 'application/json', origin,
  }, body: JSON.stringify({ name: 'list_items', arguments: {} }) });
  assert.equal((await restoredWeb.json()).revision, 1);

  const key = n => n.toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000';
  const actor = { id: 'capacity-actor', kind: 'user' };
  const makeItem = (id, parent_id = null, notes = '') => ({
    id, type: 'action', title: 'Synthetic', parent_id, project_id: null, status: 'active',
    due_at: null, defer_until: null, notes, metadata: '', description: '', order: 0, project_order: null, flagged: false,
    revision: 0, created_at: at, updated_at: at, provenance: { created_by: null, updated_by: null },
  });
  async function seed(name, rows) {
    const db = capacityDatabases[capacityFixtures.indexOf(name)];
    await db.batch([
      db.prepare("INSERT INTO item_head VALUES ('user-a',0,?)").bind(name),
      db.prepare("INSERT INTO item_credentials VALUES (?,?, 'mcp',?,'user',1,1,1)").bind(issuer, name, actor.id),
    ]);
    for (let offset = 0; offset < rows.length; offset += 10) {
      const slice = rows.slice(offset, offset + 10);
      await db.prepare('INSERT INTO items (user_id,id,type,parent_id,project_id,status,title_key,revision,body) VALUES '
        + slice.map(() => '(?,?,?,?,?,?,?,?,?)').join(','))
        .bind(...slice.flatMap(row => ['user-a', row.id, row.type, row.parent_id, row.project_id, row.status,
          JSON.stringify(row.title), row.revision, JSON.stringify(row)])).run();
    }
    const worker = await mf.getWorker(name);
    const jwt = await token(name, 'mcp');
    return [worker, jwt];
  }
  const root = n => ({ kind: 'put_item', id: key(n), status: 'completed' });
  const measure = async (samples, fn) => {
    const durations = [];
    let value;
    for (let sample = 0; sample < samples; sample += 1) {
      const started = performance.now();
      value = await fn(sample);
      durations.push(Number((performance.now() - started).toFixed(2)));
    }
    return { value, durations };
  };
  const put = (subject, operation_id, expected_revision, change) =>
    rpc(...subject, 'apply_item_change', { schemaVersion: 2, operation_id, expected_revision, change });

  const deepRows = Array.from({ length: 2_000 }, (_, i) => makeItem(key(i + 1), i ? key(i) : null));
  const byteCount = rows => rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0);
  const noteLength = Math.floor((3_998_000 - byteCount(deepRows)) / deepRows.length);
  for (const row of deepRows) row.notes = 'a'.repeat(noteLength);
  deepRows[0].notes += 'a'.repeat(3_998_000 - byteCount(deepRows));
  const deep = await seed('capacity', deepRows);
  const tooMany = await put(deep, key(3000), 0, { kind: 'put_item', id: key(2001), title: 'Too many' });
  assert.equal(tooMany.error.code, 'state_too_large');
  assert.equal((await put(deep, key(3001), 0, root(1968))).error.code, 'change_too_large');
  const cascade = await measure(1, () => put(deep, key(3002), 0, root(1969)));
  assert.equal(cascade.value.changes.length, 32);
  assert.equal((await put(deep, key(3003), 1, { kind: 'put_perspective', id: key(4000), name: 'All' })).revision, 2);
  const query = () => rpc(...deep, 'query_item_perspective', { id: key(4000), at });
  assert.equal((await query()).items.length, 2_000);
  const projection = await measure(5, query);
  assert.equal(projection.value.items.length, 2_000);
  assert.equal((await put(deep, key(3004), 2, { kind: 'put_item', id: key(2), notes: 'a'.repeat(65_536) })).error.code, 'state_too_large');
  assert.equal((await rpc(...deep, 'list_items', {})).revision, 2);

  const model = Array.from({ length: 16 }, (_, i) => makeItem(key(i + 1), i ? key(1) : null));
  const receiptBytes = (rows, title) => Buffer.byteLength(JSON.stringify({
    operation_id: key(5000), revision: 1, actor, committed_at: at, undo_of: null,
    changes: rows.map((row, index) => ({ table: 'items', before: row, after: { ...row,
      title: index === 0 ? title : row.title, status: 'completed', revision: 1,
      provenance: { ...row.provenance, updated_by: actor },
    } })),
  }));
  const extra = Math.floor((1_000_000 - receiptBytes(model, model[0].title)) / (2 * model.length));
  const ample = model.map(row => ({ ...row, notes: 'a'.repeat(extra) }));
  const byteGap = 1_000_000 - receiptBytes(ample, ample[0].title);
  const title = ample[0].title + 'a'.repeat(byteGap);
  assert.equal(receiptBytes(ample, title), 1_000_000);
  const receiptOK = await seed('receipt-ok', ample);
  const receiptFail = await seed('receipt-fail', ample);
  const atLimit = await measure(1, () => put(receiptOK, key(5000), 0, { ...root(1), title }));
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit.value)), 1_000_000);
  assert.equal((await put(receiptFail, key(5000), 0, { ...root(1), title: title + 'a' })).error.code, 'change_too_large');
  assert.equal((await rpc(...receiptFail, 'list_items', {})).revision, 0);
  const largeNote = '𝌆\n'.repeat(20_000) + '\0\ud800';
  const largeNoteJwt = await seed('large-note', []);
  const note = await put(largeNoteJwt, key(6000), 0, { kind: 'put_item', id: key(6001), title: 'Note', notes: largeNote });
  assert.equal(note.changes[0].after.notes, largeNote);
  const largeBackup = await captureD1Backup(capacityDatabases[capacityFixtures.indexOf('large-note')]);
  assert.throws(() => d1ImportSql(largeBackup), /sql_statement_budget_exceeded/);
  const imported = await applyD1Backup(boundDatabase, largeBackup);
  assert.deepEqual(imported.manifest, largeBackup.manifest);
  await assert.rejects(applyD1Backup(boundDatabase, largeBackup));
  assert.deepEqual((await captureD1Backup(boundDatabase)).manifest, largeBackup.manifest);
  const boundWorker = await mf.getWorker('items-bound');
  assert.equal((await rpc(boundWorker, largeNoteJwt[1], 'list_items', {})).items[0].notes, largeNote);

  t.diagnostic(JSON.stringify({ elapsed_ms: {
    cascade_32_at_2000: cascade.durations, warmed_query_2000: projection.durations, receipt_1000000: atLimit.durations,
  }, persisted_items: 2_000, initial_item_bytes: byteCount(deepRows), cascade: 32, receipt_bytes: 1_000_000 }));
});
