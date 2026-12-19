import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requestRedrive } from '../../scripts/cloudflare-redrive.mjs';
import { createItemBotStore, createMcpItemReader, syncItemBot } from '../../scripts/item-bot.mjs';
import { sqliteBinding } from '../helpers/item-sqlite.mjs';
import { matchesOwnerPolicy } from '../../lib/server/worker/access.ts';
import { createItemWorker, privateAssetCsp } from '../../lib/server/worker/entry.ts';

const ownerEmail = 'alice@example.test';
const botClient = 'fedcba9876543210fedcba9876543210.access';
const origin = 'https://items.example.test';
const issuer = 'https://team.example.test';
const item = '11111111-1111-4111-8111-111111111111';
const operation = '22222222-2222-4222-8222-222222222222';


async function fixture(t, options = {}) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql', '0007_cutover_fence_generation.sql', '0008_comments.sql', '0009_perspective_view.sql'])
    sqlite.exec(readFileSync(new URL('../../db/d1/migrations/' + migration, import.meta.url), 'utf8'));
  sqlite.exec(`
    INSERT INTO item_head VALUES ('owner-a', 0, 'epoch-a');
    INSERT INTO item_credentials VALUES
      ('https://team.example.test', 'alice', 'web', 'person-a', 'user', 1, 1, 1),
      ('https://team.example.test', 'alice-mcp', 'mcp', 'client-a', 'user', 1, 1, 1),
      ('https://team.example.test', 'access-service:${botClient}', 'mcp', 'bot-b', 'bot', 1, 1, 0);
  `);
  const pair = await generateKeyPair('RS256');
  const keys = createLocalJWKSet({ keys: [await exportJWK(pair.publicKey)] });
  const worker = createItemWorker({ keys, now: () => new Date().toISOString(), ...options });
  const env = {
    DATA: sqliteBinding(sqlite),
    ASSETS: { fetch: async () => new Response('synthetic asset') },
    APP_ORIGIN: origin,
    ACCESS_ISSUER: issuer,
    WEB_AUDIENCE: 'web',
    MCP_AUDIENCE: 'mcp',
    OWNER_ID: 'owner-a',
    OWNER_EMAIL: ownerEmail,
  };
  const token = async (subject, audience, expires = '5m', claims = { email: ownerEmail }) => new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer).setSubject(subject)
    .setAudience(audience).setIssuedAt().setExpirationTime(expires).sign(pair.privateKey);
  const browser = await token('alice', 'web');
  const mcp = await token('alice-mcp', 'mcp');
  const bot = await token('', 'mcp', '5m', { type: 'app', common_name: botClient });
  const request = (path, { headers = {}, body, host = origin, context } = {}) =>
    worker.fetch(new Request(host + path, {
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    }), env, context);
  const rpc = (name, args, jwt = mcp) => request('/mcp', {
    headers: { authorization: 'Bearer ' + jwt },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  return { sqlite, token, request, rpc, browser, mcp, bot, worker, env };
}

test('owner policy distinguishes the signed human from a service credential', () => {
  assert.equal(matchesOwnerPolicy({ kind: 'user', email: ownerEmail.toUpperCase() }, 'web', ownerEmail), true);
  assert.equal(matchesOwnerPolicy({ kind: 'user', email: 'other@example.test' }, 'mcp', ownerEmail), false);
  assert.equal(matchesOwnerPolicy({ kind: 'user', email: undefined }, 'mcp', ownerEmail), false);
  assert.equal(matchesOwnerPolicy({ kind: 'bot', email: ownerEmail }, 'web', ownerEmail), false);
  assert.equal(matchesOwnerPolicy({ kind: 'bot', email: undefined }, 'mcp', ownerEmail), true);
});

test('private asset CSP permits same-origin framing only for the widget document', () => {
  assert.equal(privateAssetCsp('/workspace.html'), "frame-ancestors 'self'");
  assert.equal(privateAssetCsp('/workspace'), "frame-ancestors 'self'");
  const strict = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
  for (const pathname of ['/', '/index.html', '/auth-return.html', '/auth-return', '/workspace/', '/assets/index.js']) {
    assert.equal(privateAssetCsp(pathname), strict);
  }
});

test('response headers allow only the same-origin shell to frame the workspace document', async t => {
  const { request, browser } = await fixture(t);
  const headers = { 'cf-access-jwt-assertion': browser };
  for (const path of ['/workspace.html', '/workspace']) {
    const response = await request(path, { headers });
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'self'");
  }
  for (const path of ['/', '/index.html', '/auth-return.html', '/auth-return', '/workspace/', '/assets/index.js']) {
    const response = await request(path, { headers });
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  }
});

test('the Worker binds Access subjects to a channel and blocks browser writes without same-origin CSRF', async t => {
  const { token, request, browser, mcp } = await fixture(t);
  const headers = { 'cf-access-jwt-assertion': browser };
  assert.equal((await request('/api/session', { headers: { 'x-user-id': 'owner-a' } })).status, 401);
  assert.equal((await request('/api/session', { headers: { 'cf-access-jwt-assertion': mcp } })).status, 401);
  assert.equal((await request('/mcp', { headers })).status, 401);
  assert.equal((await request('/mcp', { headers: { authorization: 'Bearer ' + browser } })).status, 401);
  assert.equal((await request('/mcp', { headers: { authorization: 'Bearer ' + await token('bob', ['web', 'mcp']) } })).status, 401);
  assert.equal((await request('/mcp', { headers: { authorization: 'Bearer ' + await token('bob', 'mcp', '-1s') } })).status, 401);
  assert.equal((await request('/api/session', { headers, host: 'https://direct.example.test' })).status, 404);
  assert.equal((await request('/', { headers })).status, 200);
  const session = await request('/api/session', { headers });
  assert.equal(session.status, 200);
  const { csrf_token } = await session.json();
  const body = { name: 'apply_item_change', arguments: { schemaVersion: 2, operation_id: operation, expected_revision: 0, change: { kind: 'put_item', id: item, type: 'action', title: 'Synthetic item' } } };
  assert.equal((await request('/api/items', { headers, body })).status, 403);
  assert.equal((await request('/api/items', { headers: { ...headers, origin: 'https://attacker.example.test', 'x-csrf-token': csrf_token }, body })).status, 403);
  assert.equal((await request('/api/items', { headers: { ...headers, origin, 'x-csrf-token': csrf_token }, body })).status, 200);
  // The browser relay forwards this body's error.code to the workspace, which branches on it (for example a stale change cursor).
  const failed = await request('/api/items', { headers: { ...headers, origin, 'x-csrf-token': csrf_token }, body: { name: 'get_changes', arguments: { cursor: 'not-a-cursor' } } });
  assert.equal(failed.status >= 400 && failed.status < 500, true);
  const failure = (await failed.json()).error;
  assert.equal(typeof failure.code, 'string');
  assert.equal(typeof failure.message, 'string');
  // A stale write over /api/items answers 409 with the same structured body; the workspace refreshes on this code.
  const stale = await request('/api/items', { headers: { ...headers, origin, 'x-csrf-token': csrf_token }, body: { ...body, arguments: { ...body.arguments, operation_id: '99999999-9999-4999-8999-999999999999' } } });
  assert.equal(stale.status, 409);
  const conflict = (await stale.json()).error;
  assert.equal(conflict.code, 'revision_conflict');
  assert.equal(typeof conflict.message, 'string');
});

test('the Worker shares Item writes across web and MCP with replay, stale rejection and one authorized Bot', async t => {
  const { sqlite, rpc, bot } = await fixture(t);
  const args = { schemaVersion: 2, operation_id: operation, expected_revision: 0, change: { kind: 'put_item', id: item, type: 'project', title: 'Synthetic project' } };
  const result = async (...input) => (await (await rpc(...input)).json()).result.structuredContent;
  const first = await result('apply_item_change', args);
  assert.equal(first.revision, 1);
  assert.deepEqual(await result('apply_item_change', args), first);
  const different = { ...args, change: { ...args.change, title: 'Other' } };
  assert.equal((await result('apply_item_change', different)).error.code, 'operation_id_reused');
  assert.equal((await result('apply_item_change', { ...different, operation_id: '33333333-3333-4333-8333-333333333333' })).error.code, 'revision_conflict');
  assert.deepEqual((await result('list_items', {}, bot)).items.map(row => row.id), [item]);
  assert.equal((await result('apply_item_change', args, bot)).error.code, 'insufficient_scope');
  sqlite.exec("UPDATE item_credentials SET enabled=0, version=2 WHERE subject='alice-mcp'");
  assert.equal((await rpc('list_items', {})).status, 403);
  assert.equal((await rpc('list_items', {}, bot)).status, 200);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM operation_receipts').get().count, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM item_outbox').get().count, 1);
});

test('Item preview requires write capability and neither HTTP nor MCP preview recovers a pending outbox', async t => {
  const { sqlite, env, rpc, request, browser, mcp, bot } = await fixture(t);
  const sent = [];
  const background = [];
  env.ITEM_QUEUE = { async send(message) { sent.push(message.revision); } };
  const context = { waitUntil(promise) { background.push(promise); } };
  const args = { schemaVersion: 2, expected_revision: 1, change: { kind: 'put_item', id: item, status: 'completed' } };
  await rpc('apply_item_change', { ...args, expected_revision: 0, operation_id: operation,
    change: { kind: 'put_item', id: item, title: 'Pending event' },
  });
  const web = await request('/api/items', { context, headers: { 'cf-access-jwt-assertion': browser },
    body: { name: 'preview_item_change', arguments: args },
  });
  function call(jwt, method, params) {
    return request('/mcp', { context, headers: { authorization: 'Bearer ' + jwt }, body: { jsonrpc: '2.0', method, id: 1, params } });
  }
  const reply = await call(mcp, 'tools/call', { name: 'preview_item_change', arguments: args });
  assert.equal(web.status, 200);
  assert.deepEqual((await reply.json()).result.structuredContent.changes.map(row => row.after.status), ['completed']);
  assert.equal((await web.json()).changes[0].after.status, 'completed');
  const denied = await call(bot, 'tools/call', { name: 'preview_item_change', arguments: args });
  assert.equal((await denied.json()).result.structuredContent.error.code, 'insufficient_scope');
  assert.deepEqual(background, []);
  assert.equal(sqlite.prepare('SELECT revision FROM item_head').get().revision, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM operation_receipts').get().count, 1);
  assert.equal(sqlite.prepare('SELECT enqueued_at FROM item_outbox').get().enqueued_at, null);
  const botTools = await call(bot, 'tools/list', {});
  assert.ok(!(await botTools.json()).result.tools.some(tool => tool.name === 'preview_item_change'));
  await Promise.all(background);
  assert.deepEqual(sent, [1]);
});

test('Undo refuses removing an Item with a Comment and reverses a Comment on its own', async t => {
  const { sqlite, rpc } = await fixture(t);
  const comment = '33333333-3333-4333-8333-333333333333';
  const commentOp = '55555555-5555-4555-8555-555555555555';
  const undoOp = '77777777-7777-4777-8777-777777777777';
  const result = async (...input) => (await (await rpc(...input)).json()).result.structuredContent;
  const apply = (operation_id, expected_revision, change) => result('apply_item_change', {
    schemaVersion: 2, operation_id, expected_revision, change,
  });
  const undo = (undo_of, expected_revision = 2) => result('undo_item_change', {
    schemaVersion: 2, operation_id: undoOp, expected_revision, undo_of,
  });
  assert.equal((await apply(operation, 0, { kind: 'put_item', id: item, title: 'Item' })).revision, 1);
  assert.equal((await apply(commentOp, 1, { kind: 'post_comment', id: comment, item_id: item, text: 'Comment' })).revision, 2);
  assert.equal((await undo(operation)).error.code, 'undo_conflict');
  assert.equal(sqlite.prepare("SELECT revision FROM item_head WHERE user_id='owner-a'").get().revision, 2);
  assert.equal((await result('list_item_comments', { item_id: item })).comments.length, 1);
  assert.equal((await undo(commentOp)).revision, 3);
  assert.equal((await result('list_item_comments', { item_id: item })).comments.length, 0);
});

test('type changes preserve tags, placement and Comments, and the change feed fixes its page fence', async t => {
  const { sqlite, rpc, bot, request, browser } = await fixture(t);
  const key = n => n.toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000';
  const invoke = async (...input) => (await (await rpc(...input)).json()).result.structuredContent;
  const apply = (expected_revision, change) => invoke('apply_item_change', {
    schemaVersion: 2, expected_revision, operation_id: key(expected_revision + 30), change,
  });
  const first = await invoke('list_items', {}, undefined);
  assert.equal(first.revision, 0);
  assert.equal((await apply(0, { kind: 'put_item', id: key(1), type: 'project', title: 'Parent', project_order: 7 })).revision, 1);
  assert.equal((await apply(1, { kind: 'put_item', id: key(2), type: 'project', title: 'Member', project_id: key(1) })).revision, 2);
  const page = await invoke('get_changes', { cursor: first.change_cursor, limit: 1 });
  assert.equal(page.through_revision, 2);
  assert.deepEqual(page.changes.map(row => row.revision), [1]);
  assert.equal(page.has_more, true);
  assert.equal((await apply(2, { kind: 'post_comment', id: key(3), item_id: key(1), text: 'Parent comment' })).revision, 3);
  assert.equal((await apply(3, { kind: 'put_tag', id: key(4), name: 'Context' })).revision, 4);
  assert.equal((await apply(4, { kind: 'set_item_tag', item_id: key(1), tag_id: key(4), assigned: true })).revision, 5);
  assert.equal((await apply(5, { kind: 'put_item', id: key(1), type: 'action' })).revision, 6);
  assert.equal((await apply(6, { kind: 'put_item', id: key(1), type: 'project' })).revision, 7);
  const cycle = await apply(7, { kind: 'put_item', id: key(1), parent_id: key(2) });
  assert.equal(cycle.error.code, 'cycle');
  const comments = await invoke('list_item_comments', { item_id: key(1) });
  assert.deepEqual(comments.comments.map(row => [row.text, row.author.id]), [['Parent comment', 'client-a']]);
  const items = (await invoke('list_items', {})).items;
  assert.equal(items.find(row => row.id === key(1)).project_order, 7);
  assert.equal(items.find(row => row.id === key(2)).project_id, key(1));
  const second = await invoke('get_changes', { cursor: page.next_cursor, limit: 1 });
  assert.equal(second.has_more, false);
  assert.deepEqual(second.changes.map(row => row.revision), [2]);
  assert.deepEqual((await invoke('get_changes', { cursor: second.next_cursor }, bot)).changes.map(row => row.revision), [3, 4, 5, 6, 7]);
  assert.equal((await apply(7, {
    kind: 'put_perspective', id: key(5), name: 'Tagged', query: { where: { field: 'tag_id', op: 'eq', value: key(4) } },
  })).revision, 8);
  assert.deepEqual((await invoke('query_item_perspective', { id: key(5), at: '2026-01-01T00:00:00Z' }))
    .items.map(row => row.id), [key(1)]);
  sqlite.exec("UPDATE item_head SET epoch='restored' WHERE user_id='owner-a'");
  const reset = await invoke('get_changes', { cursor: second.next_cursor });
  assert.equal(reset.error.code, 'cursor_reset_required');
  assert.equal(reset.error.oldest_revision, 1);
  const webReset = await request('/api/items', { headers: { 'cf-access-jwt-assertion': browser },
    body: { name: 'get_changes', arguments: { cursor: second.next_cursor } } });
  assert.equal(webReset.status, 409);
  const webError = (await webReset.json()).error;
  assert.equal(webError.code, 'cursor_reset_required');
  assert.equal(webError.oldest_revision, 1);
});

test('a lost D1 batch response is resolved by its receipt without a duplicate Item or event', async t => {
  const { sqlite, rpc, env } = await fixture(t);
  const original = env.DATA.batch.bind(env.DATA);
  let lost = false;
  env.DATA.batch = async statements => {
    const result = await original(statements);
    if (sqlite.prepare('SELECT COUNT(*) AS total FROM operation_receipts').get().total && !lost) {
      lost = true;
      throw new Error('Synthetic lost batch response');
    }
    return result;
  };
  const args = { schemaVersion: 2, operation_id: operation, expected_revision: 0, change: { kind: 'put_item', id: item, title: 'Item' } };
  const result = (await (await rpc('apply_item_change', args)).json()).result.structuredContent;
  assert.equal(lost, true);
  assert.equal(result.revision, 1);
  assert.equal((await (await rpc('get_item_operation', { operation_id: operation })).json()).result.structuredContent.status, 'committed');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM item_outbox').get().total, 1);
});

test('the outbox retries enqueue, and Queue redelivery uses a stable signed event and respects revocation', async t => {
  const sent = [];
  const { sqlite, request, mcp, worker, env } = await fixture(t, {
    sendWebhook: async (url, request) => {
      sent.push({ url: url.href, ...request });
      return new Response(null, { status: sent.length === 1 ? 503 : 204 });
    },
  });
  sqlite.exec("INSERT INTO item_subscriptions VALUES ('owner-a','subscription',1,1,0,'receiver')");
  env.WEBHOOK_DESTINATIONS = JSON.stringify({
    receiver: { url: 'https://receiver.example.test/notification', secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64') },
  });
  let failedEnqueue = false;
  const queue = [];
  env.ITEM_QUEUE = { async send(message) {
    if (!failedEnqueue) {
      failedEnqueue = true;
      throw new Error('Synthetic Queue failure');
    }
    queue.push(message);
  } };
  const waits = [];
  const context = { waitUntil: value => waits.push(value) };
  const invoke = async (name, args) => {
    const response = await request('/mcp', {
      headers: { authorization: 'Bearer ' + mcp }, context,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    await Promise.all(waits.splice(0));
    return (await response.json()).result.structuredContent;
  };
  await invoke('apply_item_change', { schemaVersion: 2, expected_revision: 0, operation_id: operation,
    change: { kind: 'put_item', id: item, title: 'Synthetic', notes: 'Not sent in an event' } });
  assert.equal(queue.length, 0);
  assert.equal(sqlite.prepare('SELECT enqueued_at FROM item_outbox').get().enqueued_at, null);
  await invoke('list_items', {});
  assert.equal(queue.length, 1);
  const outcomes = [];
  const consume = body => worker.queue({ messages: [{
    body, attempts: 1, ack: () => outcomes.push('ack'), retry: () => outcomes.push('retry'),
  }] }, env);
  await consume(queue[0]);
  await consume(queue[0]);
  await consume(queue[0]);
  assert.deepEqual(outcomes, ['retry', 'ack', 'ack']);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].headers['webhook-id'], sent[1].headers['webhook-id']);
  assert.match(sent[1].headers['webhook-signature'], /^v1,[A-Za-z0-9+/]+=*$/u);
  assert.deepEqual(JSON.parse(sent[1].body), { type: 'items.changed', revision: 1 });
  await invoke('apply_item_change', { schemaVersion: 2, expected_revision: 1,
    operation_id: '99999999-9999-4999-8999-999999999999', change: { kind: 'put_item', id: item, title: 'Second' } });
  sqlite.exec("UPDATE item_subscriptions SET enabled=0, generation=2 WHERE id='subscription'");
  await consume(queue[1]);
  assert.equal(sent.length, 2);
});

test('without a Queue, the read-only Bot syncs its snapshot and feed and resnapshots after restoration', async t => {
  const { sqlite, mcp, bot, rpc, worker, env } = await fixture(t);
  assert.equal(env.ITEM_QUEUE, undefined);
  const send = async (url, options) => worker.fetch(new Request(url, options), env);
  const write = createMcpItemReader(origin + '/mcp', mcp, send);
  const read = createMcpItemReader(origin + '/mcp', bot, send);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const endpoint = origin + '/mcp';
  assert.equal(await syncItemBot(createItemBotStore(db), read, endpoint), 0);
  await write('apply_item_change', { schemaVersion: 2, operation_id: operation, expected_revision: 0,
    change: { kind: 'put_item', id: item, title: 'Observed' } });
  assert.equal(await syncItemBot(createItemBotStore(db), read, endpoint), 1);
  assert.equal(JSON.parse(db.prepare('SELECT body FROM observed_items').get().body).title, 'Observed');
  const conversion = await write('apply_item_change', {
    schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 1,
    change: { kind: 'put_item', id: item, type: 'project', project_order: 5 },
  });
  assert.equal(await syncItemBot(createItemBotStore(db), read, endpoint), 2);
  const observed = () => db.prepare('SELECT id, body FROM observed_items').all();
  assert.deepEqual(observed().map(row => [row.id, JSON.parse(row.body).type]), [[item, 'project']]);
  await write('undo_item_change', { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 2,
    undo_of: conversion.operation_id });
  assert.equal(await syncItemBot(createItemBotStore(db), read, endpoint), 3);
  assert.deepEqual(observed().map(row => [row.id, JSON.parse(row.body).type]), [[item, 'action']]);
  const before = createItemBotStore(db).checkpoint();
  sqlite.exec("UPDATE item_head SET epoch='restored' WHERE user_id='owner-a'");
  assert.equal(await syncItemBot(createItemBotStore(db), read, endpoint), 3);
  assert.notEqual(createItemBotStore(db).checkpoint().cursor, before.cursor);
  assert.equal((await (await rpc('apply_item_change', {}, bot)).json()).result.structuredContent.error.code, 'insufficient_scope');
});

test('DLQ ingestion, operator redrive, and redelivered messages preserve one logical event', async t => {
  const seen = [];
  const redirectModes = [];
  const { sqlite, request, mcp, worker, env } = await fixture(t, {
    sendWebhook: async (_url, init) => {
      seen.push(init.headers['webhook-id']);
      redirectModes.push(init.redirect);
      return seen.length === 1
        ? new Response(null, { status: 302, headers: { location: 'https://unapproved.example.test/' } })
        : new Response(null, { status: 204 });
    },
  });
  sqlite.exec("INSERT INTO item_subscriptions VALUES ('owner-a','subscription',1,1,0,'receiver')");
  env.ITEM_DLQ_NAME = 'dead';
  env.WEBHOOK_DESTINATIONS = JSON.stringify({
    receiver: { url: 'https://receiver.example.test/notification', secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64') },
  });
  const queue = [];
  let loseEnqueueResponse = false;
  env.ITEM_QUEUE = { async send(body) {
    queue.push(body);
    if (loseEnqueueResponse) throw new Error('Synthetic lost Queue ACK');
  } };
  const waits = [];
  const context = { waitUntil: promise => waits.push(promise) };
  const invoke = async (name, args) => {
    const result = await request('/mcp', { headers: { authorization: 'Bearer ' + mcp }, context,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    await Promise.all(waits.splice(0));
    return (await result.json()).result.structuredContent;
  };
  const consume = async (queueName, body) => {
    const outcomes = [];
    await worker.queue({ queue: queueName, messages: [{ body, attempts: 3,
      ack: () => outcomes.push('ack'), retry: () => outcomes.push('retry') }] }, env);
    return outcomes;
  };
  assert.equal((await invoke('apply_item_change', { schemaVersion: 2, expected_revision: 0, operation_id: operation,
    change: { kind: 'put_item', id: item, title: 'Item' } })).revision, 1);
  const original = queue[0];
  assert.deepEqual(await consume('items', original), ['retry']);
  assert.deepEqual(await consume('dead', original), ['ack']);
  assert.deepEqual(await consume('dead', original), ['ack']);
  const subject = { epoch: 'epoch-a', revision: 1, attempt: 0 };
  const first = requestRedrive(sqlite, subject, '2026-12-16T00:00:00Z');
  assert.deepEqual(requestRedrive(sqlite, subject, '2026-12-17T00:00:00Z'), first);
  loseEnqueueResponse = true;
  await invoke('list_items', {});
  loseEnqueueResponse = false;
  await invoke('list_items', {});
  await invoke('list_items', {});
  assert.deepEqual(queue.map(row => row.attempt), [0, 1, 1]);
  assert.deepEqual(await consume('items', queue[1]), ['ack']);
  assert.deepEqual(await consume('items', queue[2]), ['ack']);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  assert.deepEqual(redirectModes, ['manual', 'manual']);
  assert.deepEqual(requestRedrive(sqlite, subject, '2026-12-18T00:00:00Z').requested_at, first.requested_at);
  sqlite.exec("UPDATE item_head SET epoch='restored' WHERE user_id='owner-a'");
  assert.throws(() => requestRedrive(sqlite, subject, '2026-12-19T00:00:00Z'), /redrive_ineligible/);
  assert.deepEqual(await consume('items', queue[1]), ['ack']);
  assert.equal(seen.length, 2);
});

test('Managed OAuth works when Access forwards the signed assertion without the opaque token', async t => {
  const { request, browser, mcp, env } = await fixture(t);
  const mcpOrigin = 'https://mcp.example.test';
  Object.assign(env, { MCP_ORIGIN: mcpOrigin, MCP_AUTHORIZATION_SERVER: issuer });
  const call = headers => request('/mcp', {
    host: mcpOrigin, headers,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_items', arguments: {} } },
  });
  const challenge = await call({});
  assert.equal(challenge.status, 401);
  assert.equal(challenge.headers.get('www-authenticate'),
    `Bearer resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource/mcp"`);
  const metadata = await request('/.well-known/oauth-protected-resource/mcp', { host: mcpOrigin });
  assert.deepEqual(await metadata.json(), {
    resource: mcpOrigin + '/mcp', authorization_servers: [issuer], bearer_methods_supported: ['header'],
  });
  const authorization = 'Bearer oauth:synthetic-owner';
  assert.equal((await call({ authorization })).status, 401);
  assert.equal((await call({ cookie: 'CF_Authorization=' + mcp })).status, 401);
  assert.equal((await call({ 'cf-access-jwt-assertion': browser })).status, 401);
  assert.equal((await call({ 'cf-access-jwt-assertion': mcp, origin: 'https://other.example.test' })).status, 403);
  const throughAccess = headers => call(headers.authorization === authorization
    ? { 'cf-access-jwt-assertion': mcp } : {});
  const authenticated = await throughAccess({ authorization });
  assert.equal(authenticated.status, 200);
  assert.equal((await authenticated.json()).result.structuredContent.can_write, true);
});

test('Access service assertions require their own Bot credential and keep JWT and channel verification', async t => {
  const { sqlite, request, worker, env } = await fixture(t);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const server = createItemWorker({ keys: createLocalJWKSet({ keys: [await exportJWK(publicKey)] }) });
  const name = '0123456789abcdef0123456789abcdef.access';
  assert.throws(() => sqlite.exec(`INSERT INTO item_credentials VALUES
    ('https://team.example.test', 'access-service:${name}', 'web', 'service-web', 'user', 1, 1, 0)`));
  sqlite.exec(`INSERT INTO item_credentials VALUES
    ('https://team.example.test', 'access-service:${name}', 'mcp', 'service-bot', 'bot', 1, 1, 0)`);
  const signed = (claims, sub, aud, expires = '5m') => new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer).setSubject(sub)
    .setAudience(aud).setIssuedAt().setExpirationTime(expires).sign(privateKey);
  const service = { type: 'app', common_name: name };
  const web = (token, target = server) => target.fetch(new Request(origin + '/api/session', {
    headers: { 'cf-access-jwt-assertion': token },
  }), env);
  const mcp = (token, authorization) => server.fetch(new Request(origin + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': token, ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_items', arguments: {} } }),
  }), env);
  assert.equal((await request('/api/session')).status, 401);
  const webJwt = await signed(service, '', 'web');
  const mcpJwt = await signed(service, '', 'mcp');
  const status = await web(webJwt);
  assert.equal(status.status, 403);
  const bot = await mcp(mcpJwt);
  assert.equal(bot.status, 200);
  assert.equal((await web(mcpJwt)).status, 401);
  assert.equal((await mcp(webJwt)).status, 401);
  assert.equal((await web(await signed(service, '', ['web', 'mcp']))).status, 401);
  assert.equal((await web(await signed(service, '', 'web', '-1s'))).status, 401);
  assert.equal((await web(webJwt, worker)).status, 401);
  assert.equal((await web(await signed({ ...service, type: 'org' }, '', 'web'))).status, 401);
  assert.equal((await web(await signed({ ...service, common_name: 'invalid' }, '', 'web'))).status, 401);
  assert.equal((await web(await signed({ ...service, common_name: 'f'.repeat(32) + '.access' }, '', 'web'))).status, 403);
  assert.equal((await web(await signed({}, 'access-service:' + name, 'web'))).status, 401);
  const human = await signed({ email: ownerEmail.toUpperCase() }, 'alice-mcp', 'mcp');
  const otherHuman = await signed({ email: 'other@example.test' }, 'alice-mcp', 'mcp');
  const unlistedSubject = await signed({ email: ownerEmail }, 'other-mcp', 'mcp');
  const unknownBot = await signed({ ...service, common_name: 'f'.repeat(32) + '.access' }, '', 'mcp');
  assert.equal((await mcp(unknownBot)).status, 403);
  assert.equal((await mcp(otherHuman, 'Bearer managed-oauth-opaque')).status, 403);
  assert.equal((await mcp(unlistedSubject, 'Bearer managed-oauth-opaque')).status, 403);
  assert.equal((await mcp(await signed({}, 'alice-mcp', 'mcp'), 'Bearer managed-oauth-opaque')).status, 403);
  assert.equal((await mcp(otherHuman)).status, 403);
  assert.equal((await mcp(unlistedSubject)).status, 403);
  assert.equal((await mcp(human, 'Bearer managed-oauth-opaque')).status, 200);
  assert.equal((await mcp(webJwt, 'Bearer ' + human)).status, 200);
});

test('the Bot uses Cloudflare service credentials without synthesizing a Bearer token', async () => {
  const headers = {};
  const clientId = '0123456789abcdef0123456789abcdef.access';
  const clientSecret = 'synthetic-only';
  const invoke = createMcpItemReader(origin + '/mcp', { clientId, clientSecret }, async (_url, options) => {
    const requestHeaders = new Headers(options.headers);
    for (const name of ['authorization', 'cf-access-client-id', 'cf-access-client-secret']) headers[name] = requestHeaders.get(name);
    return Response.json({ id: 1, result: { structuredContent: { revision: 0 } } });
  });
  assert.deepEqual(await invoke('list_items', {}), { revision: 0 });
  assert.deepEqual(headers, { authorization: null, 'cf-access-client-id': clientId, 'cf-access-client-secret': clientSecret });
  assert.throws(() => createMcpItemReader(origin + '/mcp', { clientId, clientSecret: '' }), /credential/);
});

test('Remote MCP opens the Item app and links its resource without a write', async t => {
  const html = '<!doctype html><title>Items</title>';
  const { request, mcp, sqlite } = await fixture(t, { itemAppHtml: html });
  const call = async (method, params = {}) => {
    const response = await request('/mcp', { headers: { authorization: 'Bearer ' + mcp },
      body: { jsonrpc: '2.0', id: 1, method, params } });
    return (await response.json()).result;
  };
  assert.deepEqual((await call('initialize')).capabilities.resources, {});
  const list = await call('tools/list');
  const open = list.tools.find(tool => tool.name === 'open_items');
  const uri = open._meta.ui.resourceUri;
  assert.equal(open.annotations.readOnlyHint, true);
  assert.ok((await call('resources/list')).resources.some(resource => resource.uri === uri));
  const resource = (await call('resources/read', { uri })).contents[0];
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  assert.equal(resource.text, html);
  assert.deepEqual(resource._meta.ui.csp.connectDomains, []);
  const view = await call('tools/call', { name: 'open_items', arguments: {} });
  assert.equal(view.structuredContent.revision, 0);
  const wrongScope = await call('tools/call', { name: 'apply_item_change', arguments: {
    schemaVersion: 2, operation_id: operation, expected_revision: 0, store_scope: 'other-store',
    change: { kind: 'put_item', id: item, title: 'Must not write' },
  } });
  assert.equal(wrongScope.structuredContent.error.code, 'store_changed');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM operation_receipts').get().count, 0);
});

test('modern SSE announces only authenticated Item state and stops only the revoked credential', async t => {
  const { request, mcp, bot, sqlite, rpc } = await fixture(t, { itemStreamInterval: 5 });
  const method = 'subscriptions/listen';
  const listen = token => request('/mcp', {
    headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28', 'mcp-method': method },
    body: { jsonrpc: '2.0', id: 12, method, params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      notifications: { resourceSubscriptions: ['item-state://current', 'action-state://assigned'] },
    } },
  });
  const response = await listen(mcp);
  const botReader = (await listen(bot)).body.getReader();
  t.after(() => botReader.cancel());
  assert.equal((await botReader.read()).done, false);
  assert.equal((await botReader.read()).done, false);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = response.body.getReader();
  t.after(() => reader.cancel());
  const decoder = new TextDecoder();
  const read = async () => {
    const frame = decoder.decode((await reader.read()).value);
    assert.doesNotMatch(frame, /^id:/m);
    return JSON.parse(frame.split('\n').find(line => line.startsWith('data: ')).slice(6));
  };
  const ack = await read();
  assert.equal(ack.method, 'notifications/subscriptions/acknowledged');
  assert.deepEqual(ack.params.notifications, { resourceSubscriptions: ['item-state://current'] });
  assert.equal((await read()).params._meta.revision, 0);
  await rpc('apply_item_change', { schemaVersion: 2, operation_id: operation, expected_revision: 0,
    change: { kind: 'put_item', id: item, title: 'Synthetic update' } });
  const hint = await read();
  assert.equal(hint.params.uri, 'item-state://current');
  assert.equal(hint.params._meta.revision, 1);
  assert.equal(hint.params._meta['io.modelcontextprotocol/subscriptionId'], 12);
  sqlite.exec("UPDATE item_credentials SET enabled=0, version=2 WHERE subject='alice-mcp'");
  assert.equal((await reader.read()).done, true);
  assert.equal((await listen(mcp)).status, 403);
  assert.equal((await botReader.read()).done, false);
});
