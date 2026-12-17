import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acknowledgeThreadPost, mergeThreadPosts, orderThreadPosts, projectThreadPosts, projectThreadView,
  replyRelations, threadReplyLabel, validThreadPage, validateThreadPostText,
} from '../../lib/ui/model/thread.ts';
import {planItemWrite} from '../../lib/ui/model/item-changes.ts';
import {receiptResult} from '../../lib/ui/model/item-receipts.ts';

const post = (id, text, created_at, extra = {}) => ({
  id, item_id: 'item-1', reply_to: null, text, author: {id: 'owner', kind: 'user'},
  created_at, revision: 1, ...extra,
});
const format = value => 'at ' + value.slice(11, 16);

test('posts order chronologically with an ID tie break and inputs are not mutated', () => {
  const input = Object.freeze([
    Object.freeze(post('b', 'Second', '2026-10-01T12:00:00.000Z')),
    Object.freeze(post('a', 'First', '2026-10-01T09:00:00.000Z')),
    Object.freeze(post('d', 'Tie later', '2026-10-01T12:00:00.000Z')),
    Object.freeze(post('c', 'Tie earlier', '2026-10-01T12:00:00.000Z')),
  ]);
  assert.deepEqual(orderThreadPosts(input).map(row => row.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(input.map(row => row.id), ['b', 'a', 'd', 'c']);
});

test('reply relations nest under loaded parents, keep orphan replies visible at the root and bound depth', () => {
  const rows = [
    post('root', 'Root', '2026-10-01T09:00:00.000Z'),
    post('reply', 'Reply', '2026-10-01T10:00:00.000Z', {reply_to: 'root', author: {id: 'bot', kind: 'bot'}}),
    post('nested', 'Nested', '2026-10-01T11:00:00.000Z', {reply_to: 'reply'}),
    post('orphan', 'Orphan', '2026-10-01T12:00:00.000Z', {reply_to: 'missing'}),
    post('self', 'Self', '2026-10-01T13:00:00.000Z', {reply_to: 'self'}),
  ];
  assert.deepEqual(replyRelations(rows).map(row => [row.id, row.parentId, row.parentLoaded, row.depth]), [
    ['root', null, false, 0],
    ['reply', 'root', true, 1],
    ['nested', 'reply', true, 2],
    ['orphan', 'missing', false, 0],
    ['self', 'self', false, 0],
  ]);
  const deep = [post('d0', '0', '2026-10-01T09:00:00.000Z')];
  for (let index = 1; index <= 6; index++) deep.push(post('d' + index, String(index), `2026-10-01T09:0${index}:00.000Z`, {reply_to: 'd' + (index - 1)}));
  assert.equal(replyRelations(deep).at(-1).depth, 4);
  const cycle = [
    post('x', 'X', '2026-10-01T09:00:00.000Z', {reply_to: 'y'}),
    post('y', 'Y', '2026-10-01T10:00:00.000Z', {reply_to: 'x'}),
  ];
  assert.deepEqual(replyRelations(cycle).map(row => row.id).sort(), ['x', 'y'], 'a stored cycle cannot hide posts');
});

test('projected thread rows carry author labels, formatted time, reply context and the chosen reply target', () => {
  const rows = projectThreadPosts({
    posts: [
      post('root', 'Root', '2026-10-01T09:00:00.000Z'),
      post('bot', 'AI reply', '2026-10-01T10:00:00.000Z', {reply_to: 'root', author: {id: 'bot', kind: 'bot'}}),
      post('orphan', 'Loose reply', '2026-10-01T11:00:00.000Z', {reply_to: 'missing'}),
    ],
    replyTo: 'bot',
    formatTime: format,
  });
  assert.deepEqual(rows.map(row => [row.id, row.authorLabel, row.authorKind, row.time, row.depth, row.replyContext, row.replying]), [
    ['root', 'You', 'user', 'at 09:00', 0, null, false],
    ['bot', 'AI', 'bot', 'at 10:00', 1, null, true],
    ['orphan', 'You', 'user', 'at 11:00', 0, 'Replying to an earlier post', false],
  ]);
  assert.equal(rows[0].createdAt, '2026-10-01T09:00:00.000Z');
  assert.equal(rows[0].text, 'Root');
});

test('reply label folds whitespace and shortens long text only for display', () => {
  assert.equal(threadReplyLabel(post('a', '  one\n two  ', '2026-10-01T09:00:00.000Z')), 'You: one two');
  const long = threadReplyLabel(post('a', 'x'.repeat(80), '2026-10-01T09:00:00.000Z', {author: {id: 'bot', kind: 'bot'}}));
  assert.equal(long, 'AI: ' + 'x'.repeat(71) + '…');
});

test('post validation accepts exact whitespace-bearing text and rejects empty or oversized content', () => {
  assert.equal(validateThreadPostText(' exact\n text '), null);
  assert.equal(validateThreadPostText('x'.repeat(65536)), null);
  assert.match(validateThreadPostText(''), /Write a post/);
  assert.match(validateThreadPostText('   \n'), /Write a post/);
  assert.match(validateThreadPostText('x'.repeat(65537)), /65536 characters/);
});

test('merging pages deduplicates by ID, keeps only the requested Item and preserves chronological order', () => {
  const current = [post('b', 'B', '2026-10-01T10:00:00.000Z'), post('a', 'A', '2026-10-01T09:00:00.000Z')];
  const incoming = [
    post('c', 'C', '2026-10-01T11:00:00.000Z'),
    post('b', 'B updated', '2026-10-01T10:00:00.000Z'),
    post('other', 'Other item', '2026-10-01T12:00:00.000Z', {item_id: 'item-2'}),
  ];
  const merged = mergeThreadPosts(current, incoming, 'item-1');
  assert.deepEqual(merged.map(row => [row.id, row.text]), [['a', 'A'], ['b', 'B updated'], ['c', 'C']]);
  assert.deepEqual(current.map(row => row.id), ['b', 'a']);
});

test('thread page validation rejects malformed responses before they reach the UI state', () => {
  assert.equal(validThreadPage({posts: [], next_id: null}), true);
  assert.equal(validThreadPage({posts: [post('a', 'A', '2026-10-01T09:00:00.000Z')], next_id: 'a'}), true);
  for (const value of [null, {}, {posts: 'bad', next_id: null}, {posts: [], next_id: 3},
    {posts: [{...post('a', 'A', '2026-10-01T09:00:00.000Z'), author: {id: 'x', kind: 'other'}}], next_id: null},
    {posts: [{...post('a', 'A', '2026-10-01T09:00:00.000Z'), reply_to: 5}], next_id: null}]) {
    assert.equal(validThreadPage(value), false, JSON.stringify(value));
  }
});

test('acknowledging a post clears only the matching draft and reply and leaves another Item untouched', () => {
  const confirmed = post('new', 'Hello', '2026-10-01T10:00:00.000Z');
  const thread = {
    itemId: 'item-1', status: 'loading', posts: [post('old', 'Old', '2026-10-01T09:00:00.000Z')],
    nextId: 'old', loadingMore: false, error: 'old error', draft: 'Hello', reply: {id: 'old', label: 'You: Old'},
  };
  const acknowledged = acknowledgeThreadPost(thread, 'item-1', [confirmed], 'Hello', 'old');
  assert.equal(acknowledged.status, 'ready');
  assert.deepEqual(acknowledged.posts.map(row => row.id), ['old', 'new']);
  assert.equal(acknowledged.draft, '');
  assert.equal(acknowledged.reply, null);
  assert.equal(acknowledged.error, null);
  assert.equal(thread.draft, 'Hello');
  assert.deepEqual(acknowledgeThreadPost(acknowledged, 'item-1', [confirmed], 'different', null), acknowledged);
  const newer = {...acknowledged, draft: 'newer', reply: {id: 'new', label: 'You: Hello'}};
  const kept = acknowledgeThreadPost(newer, 'item-1', [confirmed], 'Hello', 'old');
  assert.equal(kept.draft, 'newer');
  assert.deepEqual(kept.reply, {id: 'new', label: 'You: Hello'});
  assert.equal(acknowledgeThreadPost(thread, 'item-2', [confirmed], 'Hello', 'old'), thread);
});

test('thread view projection exposes validation, loading, empty and blocked states without mutating state', () => {
  const base = {
    itemId: 'item-1', status: 'ready', posts: [post('a', 'Hello', '2026-10-01T09:00:00.000Z')],
    nextId: 'a', loadingMore: false, error: null, draft: 'Reply', reply: {id: 'a', label: 'You: Hello'},
  };
  const ready = projectThreadView(base, format, false);
  assert.equal(ready.canPost, true);
  assert.equal(ready.validation, null);
  assert.equal(ready.empty, false);
  assert.equal(ready.rows[0].replying, true);
  assert.equal(projectThreadView(base, format, true).canPost, false);
  assert.match(projectThreadView({...base, draft: '  '}, format, false).validation, /Write a post/);
  assert.equal(projectThreadView({...base, draft: ''}, format, false).validation, null);
  assert.equal(projectThreadView({...base, status: 'loading'}, format, false).canPost, false);
  assert.equal(projectThreadView({...base, posts: [], nextId: null}, format, false).empty, true);
  assert.equal(projectThreadView({...base, status: 'error', error: 'offline'}, format, false).error, 'offline');
  const hidden = projectThreadView(null, format, false);
  assert.equal(hidden.status, 'hidden');
  assert.equal(hidden.canPost, false);
});

test('post_thread plans one Item change with the derived post ID and refuses empty text', () => {
  const snapshot = {revision: 1, actions: [], projects: [], tags: [], assignments: [], perspectives: [], list_scopes: {}, retrieved_at: ''};
  const plan = planItemWrite('post_thread', {item_id: 'item-1', text: ' exact\nbody ', reply_to: 'parent-1'}, snapshot, 'created-id');
  assert.deepEqual(plan.changes, [{kind: 'post_thread', id: 'created-id', item_id: 'item-1', text: ' exact\nbody ', reply_to: 'parent-1'}]);
  assert.deepEqual(planItemWrite('post_thread', {item_id: 'item-1', text: 'top'}, snapshot, 'created-id').changes,
    [{kind: 'post_thread', id: 'created-id', item_id: 'item-1', text: 'top', reply_to: null}]);
  assert.throws(() => planItemWrite('post_thread', {item_id: 'item-1', text: '  '}, snapshot, 'created-id'), {code: 'invalid_input'});
});

test('receipt results carry confirmed posts and skip them for other write kinds', () => {
  const threadPost = post('post-1', 'Saved', '2026-10-01T09:00:00.000Z');
  const receipt = {
    operation_id: 'op-1', revision: 2, actor: {id: 'owner', kind: 'user'}, committed_at: '2026-10-01T09:00:00.000Z',
    undo_of: null, changes: [{table: 'posts', before: null, after: threadPost}],
  };
  assert.deepEqual(receiptResult(receipt), {operationId: 'op-1', changedIds: [], resolved: {}, posts: [threadPost]});
  const undoReceipt = {...receipt, operation_id: 'op-2', changes: [{table: 'posts', before: threadPost, after: null}]};
  assert.deepEqual(receiptResult(undoReceipt), {operationId: 'op-2', changedIds: [], resolved: {}});
});
