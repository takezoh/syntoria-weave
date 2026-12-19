import test from 'node:test';
import assert from 'node:assert/strict';
import {createItemToolClient} from '../../lib/ui/effects/item-client.ts';
import {decodeChangeCursor} from '../../lib/domain/cursor-token.ts';
import {createItemWidgetHost, itemRow} from '../helpers/item-widget-host.mjs';

const NOW = '2026-10-03T00:00:00.000Z';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const baseActions = Array.from({length: 3}, (_, index) => ({
  id: uuid(index + 1), title: 'Item ' + index, order: index, status: 'active', parent_id: null, project_id: null,
}));

async function fixture(state, {intercept = null} = {}) {
  const host = await createItemWidgetHost(state);
  const calls = [];
  const stub = {
    request: async (_method, params) => {
      const call = {name: params.name, arguments: structuredClone(params.arguments)};
      calls.push(call);
      const next = () => host.invoke(call.name, call.arguments);
      if (intercept) {
        const replaced = await intercept(call, next);
        if (replaced) return replaced;
      }
      return next();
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
