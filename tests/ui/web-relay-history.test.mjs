import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';
import {JSDOM} from 'jsdom';
import {createItemToolClient} from '../../lib/ui/effects/item-client.ts';
import {decodeChangeCursor} from '../../lib/domain/cursor-token.ts';
import {createItemWidgetHost, itemRow} from '../helpers/item-widget-host.mjs';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const operation = n => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const NOW = '2026-10-03T00:00:00.000Z';

/**
 * The widget's item client talking to the real Item service through the real browser relay (web/client.ts):
 * the relay's fetch is answered the way the Worker answers /api/items, `{error:{code,message}}` on failure.
 * Only this relay turns a failed call's body into the error code the client branches on.
 */
async function relayedClient(state, {intercept = null} = {}) {
  const host = await createItemWidgetHost(state);
  const dom = new JSDOM('<header id="access"><span id="message"></span><button id="login"></button><button id="retry"></button><button id="logout"></button></header><iframe id="workspace"></iframe>', {url: 'https://app.example.com', runScripts: 'outside-only'});
  const {window} = dom;
  const calls = [];
  window.BroadcastChannel = class { set onmessage(_fn) {} };
  window.fetch = async (path, options = {}) => {
    const url = String(path);
    if (url === '/runtime-config.json') return {ok: true, json: async () => ({apiOrigin: 'https://app.example.com', authProvider: 'access'})};
    if (url === 'https://app.example.com/api/session') return {ok: true, status: 200, json: async () => ({store_scope: 'same-owner', csrf_token: 'access-csrf'})};
    if (url === 'https://app.example.com/api/items') {
      const body = JSON.parse(options.body);
      const next = () => host.invoke(body.name, body.arguments);
      let result = intercept ? await intercept({name: body.name, arguments: body.arguments}, next) : null;
      if (!result) result = await next();
      calls.push({name: body.name, arguments: body.arguments, failure: result.isError ? result.structuredContent.error : null});
      return result.isError
        ? {ok: false, status: 409, json: async () => ({error: result.structuredContent.error})}
        : {ok: true, status: 200, json: async () => result.structuredContent};
    }
    throw new Error('Unexpected request.');
  };
  window.eval(ts.transpileModule(await readFile('web/client.ts', 'utf8'), {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None}}).outputText);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const mounted = window.document.querySelector('iframe').contentWindow;
  const replies = new Map();
  mounted.postMessage = data => { replies.get(data.id)?.(data); };
  let id = 0;
  const port = {
    request: method => Promise.reject(new Error('unused ' + method)),
    notify() {}, registerRequestHandler: () => () => {}, subscribe: () => () => {}, subscribeContext: () => () => {}, dispose() {},
  };
  port.request = (method, params) => new Promise(resolve => {
    const requestId = ++id;
    replies.set(requestId, reply => resolve(reply.result));
    window.dispatchEvent(new window.MessageEvent('message', {source: mounted, origin: window.location.origin, data: {jsonrpc: '2.0', id: requestId, method, params}}));
  });
  return {call: createItemToolClient(port, Promise.resolve(), undefined, () => NOW), host, calls, close: () => window.close()};
}

test('the change history is read through the relay when retained history does not start at revision 0', async () => {
  // A production-shaped store: head 2687, retained receipts 2619 through 2687, nothing older.
  const base = Array.from({length: 3}, (_, index) => ({id: uuid(index + 1), title: 'Item ' + index, order: index, status: 'active', parent_id: null, project_id: null}));
  const {call, host, calls, close} = await relayedClient({revision: 2619, actions: base});
  try {
    for (let revision = 2620; revision <= 2687; revision++) {
      const row = itemRow({...base[revision % 3], title: 'Edit ' + revision, revision});
      await host.commitRows([{table: 'items', before: null, after: row}]);
    }
    const revisions = [];
    let before = null;
    let head = null;
    do {
      const page = await call('list_recent_changes', before === null ? {limit: 20} : {limit: 20, before_revision: before});
      head ??= page.head_revision;
      revisions.push(...page.changes.map(change => change.revision_after));
      before = page.next_before_revision;
    } while (before !== null);
    assert.equal(head, 2687);
    assert.deepEqual(revisions, Array.from({length: 69}, (_, index) => 2687 - index), 'every retained receipt is listed, newest first');
    assert.equal(calls.some(entry => entry.name === 'get_changes' && entry.failure !== null), false,
      'history starts from the reported retained revision without failed probes');
    assert.deepEqual(calls.filter(entry => entry.name === 'get_changes')
      .map(entry => decodeChangeCursor(entry.arguments.cursor).position), [2687, 2618, 2638, 2658, 2678]);
  } finally { close(); }
});

test('a cursor reset carries the retained start through the relay and retries once without rereading the head', async () => {
  let failNext = false;
  const actions = [{id: uuid(1), title: 'Item', order: 0, status: 'active', parent_id: null, project_id: null}];
  const {call, host, calls, close} = await relayedClient({revision: 1, actions}, {
    intercept: async request => {
      if (failNext && request.name === 'get_changes' && decodeChangeCursor(request.arguments.cursor).position === 0) {
        failNext = false;
        return {isError: true, structuredContent: {error: {
          code: 'cursor_reset_required', message: 'Read a new snapshot.', oldest_revision: 2,
        }}};
      }
      return null;
    },
  });
  try {
    await call('read_items');
    assert.deepEqual((await call('list_recent_changes', {limit: 20})).changes.map(change => change.revision_after), [1]);
    await host.commitRows([{table: 'items', before: null, after: itemRow({id: uuid(2), title: 'Later', order: 1, status: 'active', parent_id: null, project_id: null, revision: 2})}]);
    await call('read_items');
    calls.length = 0;
    failNext = true;
    const page = await call('list_recent_changes', {limit: 20});
    assert.equal(page.head_revision, 2);
    assert.deepEqual(page.changes.map(change => change.revision_after), [2]);
    assert.deepEqual(calls.map(entry => entry.name), ['get_changes', 'get_changes']);
    assert.equal(calls[0].failure?.code, 'cursor_reset_required');
    assert.equal(calls[0].failure?.oldest_revision, 2);
    assert.equal(decodeChangeCursor(calls[1].arguments.cursor).position, 1);
  } finally { close(); }
});

test('a stale write reaches the workspace as revision_conflict with the Worker\'s message', async () => {
  const actions = [{id: uuid(1), title: 'Item', order: 0, status: 'active', parent_id: null, project_id: null}];
  const {call, host, calls, close} = await relayedClient({revision: 1, actions});
  try {
    const snapshot = await call('read_items');
    await host.commitRows([{table: 'items', before: null, after: itemRow({id: uuid(2), title: 'Other', order: 1, revision: snapshot.revision + 1})}]);
    await assert.rejects(
      call('apply_change', {schemaVersion: 2, operationId: operation(1), expectedRevision: snapshot.revision, kind: 'edit', payload: {id: uuid(1), title: 'Renamed'}}),
      error => error.code === 'revision_conflict' && typeof error.message === 'string' && error.message.length > 0,
    );
    assert.equal(calls.some(entry => entry.failure?.code === 'revision_conflict'), true);
  } finally { close(); }
});
