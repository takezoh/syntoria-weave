import test from 'node:test';
import assert from 'node:assert/strict';
import {createUiController} from '../../lib/ui/application/controller.ts';
import {createAutosaveModel} from '../../lib/ui/model/autosave.ts';
import {projectThreadPosts} from '../../lib/ui/model/thread.ts';
import * as drafts from '../../lib/ui/model/drafts.ts';
import * as operations from '../../lib/ui/model/operations.ts';
import {createTransientModel} from '../../lib/ui/model/transient-create.ts';
import {errorMessage} from '../../lib/ui/model/presentation.ts';
import {createItemToolClient} from '../../lib/ui/effects/item-client.ts';
import {createItemWidgetHost} from '../helpers/item-widget-host.mjs';

const FIXED_READ_TIME = '2026-10-03T00:00:00.000Z';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = id => ({id, item_id: id, reply_to: null, text: 'post', author: {id: 'owner', kind: 'user'}, created_at: '2026-10-03T00:00:00.000Z', revision: 1});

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
  const activeCall = call;
  const controller = createUiController({
    instanceId: 'thread-test', call: activeCall, ids: {next: () => crypto.randomUUID()},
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
    async seedPosts(itemId, posts) {
      await host.commitRows(posts.map(post => ({table: 'posts', before: null, after: post})));
      controller.accept(await real('read_items'));
    },
  };
}

test('Thread reads load chronological pages for saved Actions and Projects, while Tags and local rows have none', async () => {
  const f = await fixture();
  const posts = [];
  for (let n = 1; n <= 27; n++) {
    posts.push({
      id: uuid(n), item_id: f.actionId, reply_to: n === 1 ? uuid(26) : null, text: n === 26 ? 'Parent on page two' : n === 1 ? 'Reply to page two' : 'Post ' + n,
      author: {id: 'owner', kind: 'user'}, created_at: `2026-10-03T00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`, revision: 1,
    });
  }
  posts.push({...item(f.projectId), id: uuid(100), text: 'Project post', created_at: '2026-10-03T01:00:00.000Z'});
  await f.seedPosts(f.actionId, posts);

  await f.controller.openThread('action', f.actionId);
  assert.equal(f.controller.state.thread.itemId, f.actionId);
  assert.equal(f.controller.state.thread.status, 'ready');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.id), Array.from({length: 25}, (_, index) => uuid(index + 1)));
  assert.equal(f.controller.state.thread.nextId, uuid(25));
  assert.deepEqual(f.calls.filter(call => call.name === 'list_thread').at(-1).args, {itemId: f.actionId});
  const orphan = projectThreadPosts({posts: f.controller.state.thread.posts, replyTo: null, formatTime: value => value});
  const first = orphan.find(row => row.id === uuid(1));
  assert.equal(first.replyContext, 'Replying to an earlier post');
  assert.equal(first.depth, 0);

  await f.controller.loadMoreThread();
  assert.equal(f.controller.state.thread.posts.length, 27);
  assert.equal(f.controller.state.thread.nextId, null);
  assert.deepEqual(f.calls.filter(call => call.name === 'list_thread').at(-1).args, {itemId: f.actionId, after: uuid(25)});
  const nested = projectThreadPosts({posts: f.controller.state.thread.posts, replyTo: uuid(1), formatTime: value => value});
  const reply = nested.find(row => row.id === uuid(1)), parent = nested.find(row => row.id === uuid(26));
  assert.equal(reply.depth, 1);
  assert.equal(reply.parentLoaded, true);
  assert.equal(reply.replying, true);
  assert.equal(reply.replyContext, null);
  assert.equal(parent.depth, 0);

  f.controller.editThreadDraft('  keep this draft  ');
  f.controller.setThreadReply(uuid(1));
  assert.deepEqual(f.controller.state.thread.reply, {id: uuid(1), label: 'You: Reply to page two'});
  await f.controller.refresh();
  assert.equal(f.controller.state.thread.draft, '  keep this draft  ');
  assert.deepEqual(f.controller.state.thread.reply, {id: uuid(1), label: 'You: Reply to page two'});
  assert.equal(f.controller.state.thread.posts.length, 25);
  assert.equal(f.calls.filter(call => call.name === 'list_thread').at(-1).args.itemId, f.actionId);

  await f.controller.openThread('project', f.projectId);
  assert.equal(f.controller.state.thread.itemId, f.projectId);
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), ['Project post']);
  assert.equal(f.controller.state.thread.draft, '');
  assert.equal(f.controller.state.thread.reply, null);

  await f.controller.openThread('tag', f.tagId);
  assert.equal(f.controller.state.thread, null);
  await f.controller.openThread('action', 'local:action:1');
  assert.equal(f.controller.state.thread, null);
});

test('posting sends one exact post_thread change, clears only the confirmed draft and reply, and Undo reloads the Thread', async () => {
  const f = await fixture();
  await f.controller.openThread('action', f.actionId);
  f.controller.editThreadDraft('  first post\nline 2  ');
  await f.controller.postThread();
  assert.equal(f.controller.state.unknown, null);
  assert.equal(f.controller.state.thread.draft, '');
  assert.equal(f.controller.state.thread.posts.length, 1);
  const first = f.controller.state.thread.posts[0];
  assert.equal(first.text, '  first post\nline 2  ');
  assert.deepEqual(first.author, {id: 'owner', kind: 'user'});
  assert.equal(first.reply_to, null);
  const preview = f.calls.filter(call => call.name === 'preview_change').at(-1).args;
  assert.equal(preview.kind, 'post_thread');
  assert.deepEqual(preview.payload, {item_id: f.actionId, text: '  first post\nline 2  ', reply_to: null});
  const applied = f.calls.filter(call => call.name === 'apply_change').at(-1).args;
  assert.equal(applied.kind, 'post_thread');
  assert.match(applied.payload.item_id, /^[0-9a-f-]{36}$/);
  const wire = f.wireCalls.filter(call => call.name === 'apply_item_change').at(-1).args;
  assert.equal(wire.expected_revision, preview.expectedRevision);
  assert.equal(wire.change.kind, 'post_thread');
  assert.equal(wire.change.item_id, f.actionId);
  assert.equal(wire.change.text, '  first post\nline 2  ');
  assert.equal(wire.change.reply_to, null);
  assert.match(wire.change.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual((await f.real('list_thread', {itemId: f.actionId})).posts.map(row => row.text), ['  first post\nline 2  ']);

  f.controller.setThreadReply(first.id);
  assert.equal(f.controller.state.thread.reply.label, 'You: first post line 2');
  f.controller.editThreadDraft('  reply body  ');
  await f.controller.postThread();
  assert.equal(f.controller.state.thread.reply, null);
  assert.equal(f.controller.state.thread.posts.length, 2);
  const reply = f.controller.state.thread.posts.find(row => row.text === '  reply body  ');
  assert.equal(reply.reply_to, first.id);
  assert.equal(f.wireCalls.filter(call => call.name === 'apply_item_change').at(-1).args.change.reply_to, first.id);
  const rows = projectThreadPosts({posts: f.controller.state.thread.posts, replyTo: null, formatTime: value => value});
  assert.equal(rows.find(row => row.id === reply.id).depth, 1);
  assert.deepEqual(f.controller.state.operationNotice.target, {kind: 'action', id: f.actionId});

  f.controller.editThreadDraft('   \n ');
  const writesBefore = f.calls.filter(call => call.name === 'apply_change').length;
  await f.controller.postThread();
  assert.equal(f.calls.filter(call => call.name === 'apply_change').length, writesBefore);
  f.controller.editThreadDraft('x'.repeat(65537));
  await f.controller.postThread();
  assert.equal(f.calls.filter(call => call.name === 'apply_change').length, writesBefore);

  const replyOperation = f.controller.state.lastOperation;
  await f.controller.undoOperation(replyOperation);
  assert.equal(f.controller.state.thread.posts.length, 1);
  assert.equal(f.controller.state.thread.posts[0].text, '  first post\nline 2  ');

  await f.controller.openThread('project', f.projectId);
  f.controller.editThreadDraft(' project discussion ');
  await f.controller.postThread();
  assert.equal(f.controller.state.thread.posts.length, 1);
  assert.deepEqual(f.controller.state.operationNotice.target, {kind: 'project', id: f.projectId});
  assert.deepEqual((await f.real('list_thread', {itemId: f.projectId})).posts.map(row => row.text), [' project discussion ']);
});

test('an unknown post response retains the exact request, retries once and merges the confirmed post', async () => {
  const f = await fixture();
  await f.controller.openThread('action', f.actionId);
  f.controller.editThreadDraft(' uncertain post ');
  f.setLost(true);
  await f.controller.postThread();
  const retained = f.controller.state.unknown;
  assert.ok(retained);
  assert.equal(retained.args.kind, 'post_thread');
  assert.deepEqual(retained.args.payload, {item_id: f.actionId, text: ' uncertain post ', reply_to: null});
  assert.equal(f.controller.state.thread.draft, ' uncertain post ');
  assert.equal(f.controller.state.thread.posts.length, 0);
  const first = f.calls.filter(call => call.name === 'apply_change').at(-1).args;
  await f.controller.retry();
  assert.equal(f.controller.state.unknown, null);
  assert.deepEqual(f.calls.filter(call => call.name === 'apply_change').map(call => call.args), [first, first]);
  assert.equal(f.controller.state.thread.draft, '');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), [' uncertain post ']);
  assert.equal((await f.real('list_thread', {itemId: f.actionId})).posts.length, 1);
});

test('checking an unknown post outcome confirms the receipt, merges the post once and clears its draft', async () => {
  const f = await fixture();
  await f.controller.openThread('action', f.actionId);
  f.controller.editThreadDraft('checked post');
  f.setLost(true);
  await f.controller.postThread();
  assert.ok(f.controller.state.unknown);
  const first = f.calls.filter(call => call.name === 'apply_change').at(-1).args;
  await f.controller.check();
  assert.equal(f.controller.state.unknown, null);
  assert.equal(f.calls.filter(call => call.name === 'apply_change').length, 1);
  assert.equal(f.calls.filter(call => call.name === 'apply_change')[0].args.operationId, first.operationId);
  assert.equal(f.controller.state.thread.draft, '');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), ['checked post']);
  assert.equal((await f.real('list_thread', {itemId: f.actionId})).posts.length, 1);
});

test('a post revision conflict refreshes the snapshot and Thread while retaining the draft for a retry', async () => {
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
      change: {kind: 'post_thread', id: crypto.randomUUID(), item_id: f.actionId, text: 'external post'},
    });
    if (external.isError) throw new Error(JSON.stringify(external));
    return preview;
  });
  await f.controller.postThread();
  assert.equal(f.controller.state.unknown, null);
  assert.equal(f.controller.state.thread.draft, ' keep me ');
  assert.ok(f.controller.state.operationError);
  assert.match(f.controller.state.operationError.message, /changed|conflict/i);
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text), ['external post']);
  await f.controller.postThread();
  assert.equal(f.controller.state.thread.draft, '');
  assert.deepEqual(f.controller.state.thread.posts.map(row => row.text).sort(), [' keep me ', 'external post'].sort());
  assert.equal((await f.real('list_thread', {itemId: f.actionId})).posts.length, 2);
});
