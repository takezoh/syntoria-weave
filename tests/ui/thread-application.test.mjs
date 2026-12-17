import test from 'node:test';
import assert from 'node:assert/strict';
import {createUiController} from '../../lib/ui/application/controller.ts';
import {createAutosaveModel} from '../../lib/ui/model/autosave.ts';
import {projectThreadPosts} from '../../lib/ui/model/thread.ts';
import {errorMessage} from '../../lib/ui/model/presentation.ts';
import * as drafts from '../../lib/ui/model/drafts.ts';
import * as operations from '../../lib/ui/model/operations.ts';
import {createTransientModel} from '../../lib/ui/model/transient-create.ts';
import {createItemToolClient} from '../../lib/ui/effects/item-client.ts';
import {createItemWidgetHost} from '../helpers/item-widget-host.mjs';

const FIXED_READ_TIME = '2026-10-03T00:00:00.000Z';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const comment = (id, itemId, text, created_at, extra = {}) => ({
  id, item_id: itemId, text, author: {id: 'owner', kind: 'user'}, created_at, revision: 1, ...extra,
});

async function fixture() {
  const host = await createItemWidgetHost({schemaVersion: 2, revision: 1, projects: [], tags: [], perspectives: [], actions: []});
  const wireCalls = [];
  const stubHost = {
    request: async (method, params) => {
      wireCalls.push({name: params.name, args: structuredClone(params.arguments)});
      return host.invoke(params.name, params.arguments);
    },
    notify() {}, registerRequestHandler: () => () => {}, subscribe: () => () => {}, subscribeContext: () => () => {}, dispose() {},
  };
  const real = createItemToolClient(stubHost, Promise.resolve(), errorMessage, () => FIXED_READ_TIME);
  const calls = [], messages = [];
  let lost = false, hook = null;
  const call = async (name, args) => {
    calls.push({name, args: structuredClone(args)});
    if (hook) { const result = await hook(name, args, real, host); if (result !== undefined) return result; }
    if (name === 'apply_change' && lost) {
      lost = false;
      await real(name, args);
      throw Object.assign(new Error('response lost'), {code: 'outcome_unknown'});
    }
    return real(name, args);
  };
  const controller = createUiController({
    instanceId: 'thread-test', call, ids: {next: () => crypto.randomUUID()},
    model: {...drafts, ...operations, autosave: createAutosaveModel(), transient: createTransientModel()},
    view: {render() {}, message: text => messages.push(text), review() { throw new Error('No review'); }, closeReview() {}},
  });
  controller.accept(await real('read_items'));
  const write = async (kind, payload) => {
    const current = await real('read_items');
    return real('apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: current.revision, kind, payload});
  };
  const actionId = (await write('add', {title: 'Thread action'})).result.resolved.actions[0].id;
  const projectId = (await write('project_get_or_create', {name: 'Thread project'})).result.resolved.project.id;
  const tagId = (await write('tag_get_or_create', {name: 'Thread tag'})).result.resolved.tag.id;
  controller.accept(await real('read_items'));
  return {
    controller, calls, wireCalls, messages, host, real, actionId, projectId, tagId,
    setLost(value) { lost = value; },
    setHook(value) { hook = value; },
    async seedComments(itemId, comments) {
      await host.commitRows(comments.map(row => ({table: 'comments', before: null, after: row})));
      controller.accept(await real('read_items'));
    },
  };
}

test('Comments read in chronological pages for saved Actions and Projects, while Tags and local rows have none', async () => {
  const f = await fixture();
  const comments = [];
  for (let n = 1; n <= 27; n++) {
    comments.push(comment(uuid(100 - n), f.actionId, 'Comment ' + n,
      `2026-10-03T00:${String(n).padStart(2, '0')}:00.000Z`, n === 2 ? {author: {id: 'bot', kind: 'bot'}} : {}));
  }
  comments.push(comment(uuid(1), f.projectId, 'Project comment', '2026-10-03T01:00:00.000Z'));
  await f.seedComments(f.actionId, comments);

  await f.controller.openThread('action', f.actionId);
  assert.equal(f.controller.state.thread.itemId, f.actionId);
  assert.equal(f.controller.state.thread.status, 'ready');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), Array.from({length: 25}, (_, index) => 'Comment ' + (index + 1)));
  assert.equal(f.controller.state.thread.nextId, uuid(75));
  assert.deepEqual(f.wireCalls.filter(call => call.name === 'list_item_comments').at(-1).args, {item_id: f.actionId});
  const rows = projectThreadPosts({posts: f.controller.state.thread.posts, formatTime: value => value});
  assert.equal(rows[0].id, uuid(99));
  assert.equal(rows[1].authorLabel, 'AI');
  assert.equal(Object.hasOwn(rows[0], 'depth'), false);

  await f.controller.loadMoreThread();
  assert.equal(f.controller.state.thread.posts.length, 27);
  assert.equal(f.controller.state.thread.nextId, null);
  assert.deepEqual(f.wireCalls.filter(call => call.name === 'list_item_comments').at(-1).args, {item_id: f.actionId, after_id: uuid(75)});
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), Array.from({length: 27}, (_, index) => 'Comment ' + (index + 1)));

  f.controller.editThreadDraft('  keep this draft  ');
  await f.controller.refresh();
  assert.equal(f.controller.state.thread.draft, '  keep this draft  ');
  assert.equal(f.controller.state.thread.posts.length, 25);
  assert.equal(f.wireCalls.filter(call => call.name === 'list_item_comments').at(-1).args.item_id, f.actionId);

  await f.controller.openThread('project', f.projectId);
  assert.equal(f.controller.state.thread.itemId, f.projectId);
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), ['Project comment']);
  assert.equal(f.controller.state.thread.draft, '');

  await f.controller.openThread('tag', f.tagId);
  assert.equal(f.controller.state.thread, null);
  await f.controller.openThread('action', 'local:action:1');
  assert.equal(f.controller.state.thread, null);
});

test('posting sends one exact post_comment change, clears the confirmed draft, and Undo reloads the Comments', async () => {
  const f = await fixture();
  await f.controller.openThread('action', f.actionId);
  f.controller.editThreadDraft('  first comment\nline 2  ');
  await f.controller.postThread();
  assert.equal(f.controller.state.unknown, null);
  assert.equal(f.controller.state.thread.draft, '');
  assert.equal(f.controller.state.thread.posts.length, 1);
  const first = f.controller.state.thread.posts[0];
  assert.equal(first.text, '  first comment\nline 2  ');
  assert.deepEqual(first.author, {id: 'owner', kind: 'user'});
  assert.equal(Object.hasOwn(first, 'reply_to'), false);
  const preview = f.calls.filter(call => call.name === 'preview_change').at(-1).args;
  assert.equal(preview.kind, 'post_thread');
  assert.deepEqual(preview.payload, {item_id: f.actionId, text: '  first comment\nline 2  '});
  const applied = f.calls.filter(call => call.name === 'apply_change').at(-1).args;
  assert.equal(applied.kind, 'post_thread');
  const wire = f.wireCalls.filter(call => call.name === 'apply_item_change').at(-1).args;
  assert.equal(wire.expected_revision, preview.expectedRevision);
  assert.equal(wire.change.kind, 'post_comment');
  assert.equal(wire.change.item_id, f.actionId);
  assert.equal(wire.change.text, '  first comment\nline 2  ');
  assert.equal(Object.hasOwn(wire.change, 'reply_to'), false);
  assert.match(wire.change.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual((await f.real('list_thread', {itemId: f.actionId})).posts.map(row => row.text), ['  first comment\nline 2  ']);
  assert.deepEqual(f.wireCalls.filter(call => call.name === 'list_item_comments').at(-1).args, {item_id: f.actionId});

  f.controller.editThreadDraft('  second comment  ');
  await f.controller.postThread();
  assert.equal(f.controller.state.thread.posts.length, 2);
  assert.equal(f.controller.state.thread.draft, '');
  assert.ok(f.controller.state.thread.posts.every(row => !Object.hasOwn(row, 'reply_to')));
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text).sort(), ['  first comment\nline 2  ', '  second comment  '].sort());
  assert.deepEqual(f.controller.state.operationNotice.target, {kind: 'action', id: f.actionId});

  f.controller.editThreadDraft('   \n ');
  const writesBefore = f.calls.filter(call => call.name === 'apply_change').length;
  await f.controller.postThread();
  assert.equal(f.calls.filter(call => call.name === 'apply_change').length, writesBefore);
  f.controller.editThreadDraft('x'.repeat(65537));
  await f.controller.postThread();
  assert.equal(f.calls.filter(call => call.name === 'apply_change').length, writesBefore);

  const secondOperation = f.controller.state.lastOperation;
  await f.controller.undoOperation(secondOperation);
  assert.equal(f.controller.state.thread.posts.length, 1);
  assert.equal(f.controller.state.thread.posts[0].text, '  first comment\nline 2  ');

  await f.controller.openThread('project', f.projectId);
  f.controller.editThreadDraft(' project discussion ');
  await f.controller.postThread();
  assert.equal(f.controller.state.thread.posts.length, 1);
  assert.deepEqual(f.controller.state.operationNotice.target, {kind: 'project', id: f.projectId});
  assert.deepEqual((await f.real('list_thread', {itemId: f.projectId})).posts.map(row => row.text), [' project discussion ']);
});

test('an unknown comment response retains the exact request, retries once and merges the confirmed comment', async () => {
  const f = await fixture();
  await f.controller.openThread('action', f.actionId);
  f.controller.editThreadDraft(' uncertain comment ');
  f.setLost(true);
  await f.controller.postThread();
  const retained = f.controller.state.unknown;
  assert.ok(retained);
  assert.equal(retained.args.kind, 'post_thread');
  assert.deepEqual(retained.args.payload, {item_id: f.actionId, text: ' uncertain comment '});
  assert.equal(f.controller.state.thread.draft, ' uncertain comment ');
  assert.equal(f.controller.state.thread.posts.length, 0);
  const first = f.calls.filter(call => call.name === 'apply_change').at(-1).args;
  await f.controller.retry();
  assert.equal(f.controller.state.unknown, null);
  assert.deepEqual(f.calls.filter(call => call.name === 'apply_change').map(call => call.args), [first, first]);
  assert.equal(f.controller.state.thread.draft, '');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), [' uncertain comment ']);
  assert.equal((await f.real('list_thread', {itemId: f.actionId})).posts.length, 1);
});

test('checking an unknown comment outcome confirms the receipt, merges the comment once and clears its draft', async () => {
  const f = await fixture();
  await f.controller.openThread('action', f.actionId);
  f.controller.editThreadDraft('checked comment');
  f.setLost(true);
  await f.controller.postThread();
  assert.ok(f.controller.state.unknown);
  const first = f.calls.filter(call => call.name === 'apply_change').at(-1).args;
  await f.controller.check();
  assert.equal(f.controller.state.unknown, null);
  assert.equal(f.calls.filter(call => call.name === 'apply_change').length, 1);
  assert.equal(f.calls.filter(call => call.name === 'apply_change')[0].args.operationId, first.operationId);
  assert.equal(f.controller.state.thread.draft, '');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), ['checked comment']);
  assert.equal((await f.real('list_thread', {itemId: f.actionId})).posts.length, 1);
});

test('a comment revision conflict refreshes the snapshot and Comments while retaining the draft for a retry', async () => {
  const f = await fixture();
  await f.controller.openThread('action', f.actionId);
  f.controller.editThreadDraft(' keep me ');
  let injected = false;
  f.setHook(async (name, args, real, host) => {
    if (name !== 'preview_change' || injected) return undefined;
    injected = true;
    const preview = await real(name, args);
    const current = await real('read_items');
    const external = await host.invoke('apply_item_change', {
      schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: current.revision,
      change: {kind: 'post_comment', id: crypto.randomUUID(), item_id: f.actionId, text: 'external comment'},
    });
    if (external.isError) throw new Error(JSON.stringify(external));
    return preview;
  });
  await f.controller.postThread();
  assert.equal(f.controller.state.unknown, null);
  assert.equal(f.controller.state.thread.draft, ' keep me ');
  assert.ok(f.controller.state.operationError);
  assert.match(f.controller.state.operationError.message, /changed|conflict/i);
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), ['external comment']);
  await f.controller.postThread();
  assert.equal(f.controller.state.thread.draft, '');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text).sort(), [' keep me ', 'external comment'].sort());
  assert.equal((await f.real('list_thread', {itemId: f.actionId})).posts.length, 2);
});
