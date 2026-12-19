import test from 'node:test';
import assert from 'node:assert/strict';
import {createItemToolClient} from '../../lib/ui/effects/item-client.ts';
import {decodeChangeCursor, encodeChangeCursor} from '../../lib/domain/cursor-token.ts';
import {createItemWidgetHost, itemRow} from '../helpers/item-widget-host.mjs';

const NOW = '2026-10-03T00:00:00.000Z';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const baseActions = Array.from({length: 3}, (_, index) => ({
  id: uuid(index + 1), title: 'Item ' + index, order: index, status: 'active', parent_id: null, project_id: null,
}));

async function fixture(state, {intercept = null, creationTimestamp = undefined} = {}) {
  const host = await createItemWidgetHost(state, {creationTimestamp});
  const calls = [];
  const stub = {
    request: async (_method, params) => {
      const call = {name: params.name, arguments: structuredClone(params.arguments), failure: null};
      calls.push(call);
      const next = () => host.invoke(call.name, call.arguments);
      let result = intercept ? await intercept(call, next) : null;
      if (!result) result = await next();
      call.failure = result?.isError ? result.structuredContent.error : null;
      return result;
    },
    notify() {}, registerRequestHandler: () => () => {}, subscribe: () => () => {}, subscribeContext: () => () => {}, dispose() {},
  };
  return {host, calls, call: createItemToolClient(stub, Promise.resolve(), undefined, () => NOW)};
}

test('the change history starts at the server-reported retained revision and reuses it after a save', async () => {
  // A production-shaped store: head 2687, retained receipts 2619 through 2687, nothing older.
  const {host, calls, call} = await fixture({revision: 2619, actions: baseActions});
  for (let revision = 2620; revision <= 2687; revision++)
    await host.commitRows([{table: 'items', before: null, after: itemRow({...baseActions[revision % 3], title: 'Edit ' + revision, revision})}]);
  await call('read_items');
  calls.length = 0;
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
  assert.deepEqual(revisions, Array.from({length: 69}, (_, index) => 2687 - index));
  const initial = calls.filter(entry => entry.name === 'get_changes');
  assert.deepEqual(initial.map(entry => decodeChangeCursor(entry.arguments.cursor).position),
    [2687, 2618, 2638, 2658, 2678], 'one head-position start report and four receipt pages');

  await host.commitRows([{table: 'items', before: null,
    after: itemRow({...baseActions[0], title: 'Edit 2688', revision: 2688})}]);
  await call('read_items');
  calls.length = 0;
  const afterSave = await call('list_recent_changes', {limit: 20});
  assert.equal(afterSave.head_revision, 2688);
  const pages = calls.filter(entry => entry.name === 'get_changes');
  assert.deepEqual(pages.map(entry => decodeChangeCursor(entry.arguments.cursor).position),
    [2618, 2638, 2658, 2678], 'a later head reuses the known start without a probe');
});

test('an empty retained window reports no changes and a first write is read again', async () => {
  const {host, calls, call} = await fixture({schemaVersion: 2, revision: 1, projects: [], tags: [], perspectives: [], actions: []});
  await call('read_items');
  calls.length = 0;
  const empty = await call('list_recent_changes', {limit: 20});
  assert.deepEqual(empty, {head_revision: 0, oldest_revision: null, next_before_revision: null, changes: []});
  let requests = calls.filter(entry => entry.name === 'get_changes');
  assert.equal(requests.length, 1);
  assert.equal(decodeChangeCursor(requests[0].arguments.cursor).position, 0);

  await host.commitRows([{table: 'items', before: null,
    after: itemRow({id: uuid(1), title: 'First', order: 0, status: 'active', parent_id: null, project_id: null})}]);
  await call('read_items');
  calls.length = 0;
  const first = await call('list_recent_changes', {limit: 20});
  assert.equal(first.head_revision, 1);
  assert.equal(first.oldest_revision, 1);
  assert.deepEqual(first.changes.map(change => change.revision_after), [1]);
  requests = calls.filter(entry => entry.name === 'get_changes');
  assert.equal(requests.length, 2, 'an empty start is not cached as an answer for a later revision');
});

test('a sliding count window retries from the reset error start without rereading the head', async () => {
  const {host, calls, call} = await fixture({revision: 1, actions: [{...baseActions[0]}]},
    {creationTimestamp: '2027-01-01T00:00:00.000Z'});
  for (let revision = 2; revision <= 150; revision++)
    await host.commitRows([{table: 'items', before: null,
      after: itemRow({...baseActions[0], title: 'Edit ' + revision, revision})}]);
  await call('read_items');
  await call('list_recent_changes', {limit: 20});

  for (const revision of [151, 152]) {
    await host.commitRows([{table: 'items', before: null,
      after: itemRow({...baseActions[0], title: 'Edit ' + revision, revision})}]);
    await call('read_items');
    calls.length = 0;
    const page = await call('list_recent_changes', {limit: 20});
    assert.equal(page.head_revision, revision);
    assert.equal(page.oldest_revision, revision - 99);
    assert.equal(calls.every(entry => entry.name === 'get_changes'), true, 'no head reread is needed when the reset error carries the start');
    assert.equal(calls[0].failure?.code, 'cursor_reset_required');
    assert.equal(calls[0].failure?.oldest_revision, revision - 99);
    assert.deepEqual(calls.map(entry => decodeChangeCursor(entry.arguments.cursor).position),
      [revision - 101, revision - 100, revision - 80, revision - 60, revision - 40, revision - 20]);
    const revisions = page.changes.map(change => change.revision_after);
    let before = page.next_before_revision;
    while (before !== null) {
      const more = await call('list_recent_changes', {limit: 20, before_revision: before});
      revisions.push(...more.changes.map(change => change.revision_after));
      before = more.next_before_revision;
    }
    assert.equal(revisions.length, 100);
    assert.equal(revisions[0], revision);
    assert.equal(revisions.at(-1), revision - 99);
  }
});

test('two cursor resets in one history read relearn the start and finish without an error', async () => {
  let resetIndex = 0;
  const {host, calls, call} = await fixture({revision: 1, actions: [{...baseActions[0]}]}, {
    intercept: async call => {
      if (call.name !== 'get_changes') return null;
      const cursor = decodeChangeCursor(call.arguments.cursor);
      if (cursor.through_revision !== null && resetIndex < 2 && cursor.position === resetIndex) {
        resetIndex++;
        return {isError: true, structuredContent: {error: {
          code: 'cursor_reset_required', message: 'The retained window moved.', oldest_revision: resetIndex + 1,
        }}};
      }
      return null;
    },
  });
  for (let revision = 2; revision <= 5; revision++)
    await host.commitRows([{table: 'items', before: null,
      after: itemRow({...baseActions[0], title: 'Edit ' + revision, revision})}]);
  await call('read_items');
  calls.length = 0;
  const page = await call('list_recent_changes', {limit: 20});
  assert.equal(page.head_revision, 5);
  assert.deepEqual(page.changes.map(change => change.revision_after), [5, 4, 3]);
  assert.deepEqual(calls.map(entry => entry.name), ['get_changes', 'get_changes', 'get_changes', 'get_changes']);
  assert.deepEqual(calls.map(entry => decodeChangeCursor(entry.arguments.cursor).position), [5, 0, 1, 2]);
  assert.deepEqual(calls.filter(entry => entry.failure).map(entry => entry.failure.oldest_revision), [2, 3]);
});

test('history reports an explicit error after the cursor reset retry limit instead of returning empty', async () => {
  const {calls, call} = await fixture({revision: 1, actions: [{...baseActions[0]}]}, {
    intercept: async call => {
      if (call.name !== 'get_changes') return null;
      const cursor = decodeChangeCursor(call.arguments.cursor);
      if (cursor.through_revision === null) return null;
      return {isError: true, structuredContent: {error: {
        code: 'cursor_reset_required', message: 'The retained window keeps moving.', oldest_revision: 1,
      }}};
    },
  });
  await call('read_items');
  await assert.rejects(call('list_recent_changes', {limit: 20}), error => error.code === 'cursor_reset_required');
  assert.ok(calls.filter(entry => entry.name === 'get_changes').length <= 10, 'retries are bounded');
});

test('each history page updates the retained start used by the next head', async () => {
  const {host, calls, call} = await fixture({revision: 1, actions: [{...baseActions[0]}]}, {
    intercept: async (call, next) => {
      if (call.name !== 'get_changes' || decodeChangeCursor(call.arguments.cursor).position !== 0) return null;
      const result = await next();
      if (result.isError) return result;
      return {...result, structuredContent: {...result.structuredContent, oldest_revision: 2}};
    },
  });
  await call('read_items');
  assert.equal((await call('list_recent_changes', {limit: 20})).changes.length, 1);
  await host.commitRows([{table: 'items', before: null,
    after: itemRow({...baseActions[0], title: 'Edit 2', revision: 2})}]);
  await call('read_items');
  calls.length = 0;
  await call('list_recent_changes', {limit: 20});
  assert.equal(decodeChangeCursor(calls.find(entry => entry.name === 'get_changes').arguments.cursor).position, 1);
});

test('the history cache is invalidated when the store epoch scope changes at the same revision', async () => {
  let scope = 'a'.repeat(43);
  const {calls, call} = await fixture({revision: 1, actions: [{...baseActions[0]}]}, {
    intercept: async (call, next) => {
      if (call.name === 'list_items') {
        const result = await next();
        if (result.isError) return result;
        return {...result, structuredContent: {...result.structuredContent,
          change_cursor: encodeChangeCursor(scope, result.structuredContent.revision)}};
      }
      if (call.name === 'get_changes' && decodeChangeCursor(call.arguments.cursor).scope === scope && scope !== 'a'.repeat(43)) {
        return {structuredContent: {changes: [], oldest_revision: null, has_more: false,
          through_revision: 1, next_cursor: encodeChangeCursor(scope, 1)}};
      }
      return null;
    },
  });
  await call('read_items');
  assert.equal((await call('list_recent_changes', {limit: 20})).changes.length, 1);
  scope = 'b'.repeat(43);
  await call('read_items');
  calls.length = 0;
  const page = await call('list_recent_changes', {limit: 20});
  assert.deepEqual(page.changes, []);
  assert.equal(calls.some(entry => entry.name === 'get_changes'
    && decodeChangeCursor(entry.arguments.cursor).scope === scope), true, 'the same revision is reread under the new scope');
});

test('the client rejects a history response missing oldest_revision instead of showing empty history', async () => {
  let drop = 'probe';
  const {call} = await fixture({revision: 1, actions: [{...baseActions[0]}]}, {
    intercept: async (call, next) => {
      if (call.name !== 'get_changes') return null;
      const position = decodeChangeCursor(call.arguments.cursor).position;
      if ((drop === 'probe' && position === 1) || (drop === 'page' && position === 0)) {
        const result = await next();
        if (result.isError) return result;
        const content = {...result.structuredContent};
        delete content.oldest_revision;
        return {...result, structuredContent: content};
      }
      return null;
    },
  });
  await call('read_items');
  await assert.rejects(call('list_recent_changes', {limit: 20}), error => error.code === 'unavailable');
  drop = 'page';
  await assert.rejects(call('list_recent_changes', {limit: 20}), error => error.code === 'unavailable');
});

test('an old lastHead with a newer known retained start refreshes the head before encoding a cursor', async () => {
  const {host, calls, call} = await fixture({revision: 1, actions: [{...baseActions[0]}]},
    {creationTimestamp: '2027-01-01T00:00:00.000Z'});
  await call('read_items');
  for (let revision = 2; revision <= 200; revision++)
    await host.commitRows([{table: 'items', before: null,
      after: itemRow({...baseActions[0], title: 'Edit ' + revision, revision})}]);
  const first = await call('list_recent_changes', {limit: 20});
  assert.equal(first.head_revision, 200);
  calls.length = 0;
  const second = await call('list_recent_changes', {limit: 20});
  assert.equal(second.head_revision, 200);
  assert.equal(second.oldest_revision, 101);
  assert.deepEqual(calls.map(entry => entry.name), ['list_items'], 'the cached history is returned after the fresh head read');
});

test('a cursor reset rereads the head and retained start before retrying history', async () => {
  let failNext = false;
  const {host, calls, call} = await fixture({revision: 1, actions: [{...baseActions[0]}]}, {
    intercept: async call => {
      if (failNext && call.name === 'get_changes' && decodeChangeCursor(call.arguments.cursor).position === 0) {
        failNext = false;
        return {isError: true, structuredContent: {error: {code: 'cursor_reset_required', message: 'Read a new snapshot.'}}};
      }
      return null;
    },
  });
  await call('read_items');
  assert.deepEqual((await call('list_recent_changes', {limit: 20})).changes.map(change => change.revision_after), [1]);
  await host.commitRows([{table: 'items', before: null,
    after: itemRow({...baseActions[0], title: 'Edited', revision: 2})}]);
  await call('read_items');
  calls.length = 0;
  failNext = true;
  const refreshed = await call('list_recent_changes', {limit: 20});
  assert.equal(refreshed.head_revision, 2);
  assert.deepEqual(refreshed.changes.map(change => change.revision_after), [2, 1]);
  assert.deepEqual(calls.map(entry => entry.name), ['get_changes', 'list_items', 'get_changes', 'get_changes']);
  assert.deepEqual(calls[1].arguments, {limit: 1});
  assert.deepEqual(calls.filter(entry => entry.name === 'get_changes')
    .map(entry => decodeChangeCursor(entry.arguments.cursor).position), [0, 2, 0]);
});
