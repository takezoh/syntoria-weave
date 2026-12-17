import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acknowledgeThreadPost, mergeThreadPosts, orderThreadPosts, projectThreadPosts, projectThreadView,
  validThreadPage, validateThreadPostText,
} from '../../lib/ui/model/thread.ts';
import {planItemWrite} from '../../lib/ui/model/item-changes.ts';
import {receiptResult} from '../../lib/ui/model/item-receipts.ts';

const comment = (id, text, created_at, extra = {}) => ({
  id, item_id: 'item-1', text, author: {id: 'owner', kind: 'user'},
  created_at, revision: 1, ...extra,
});
const format = value => 'at ' + value.slice(11, 16);

test('comments order chronologically with an ID tie break and inputs are not mutated', () => {
  const input = Object.freeze([
    Object.freeze(comment('b', 'Second', '2026-10-01T12:00:00.000Z')),
    Object.freeze(comment('a', 'First', '2026-10-01T09:00:00.000Z')),
    Object.freeze(comment('d', 'Tie later', '2026-10-01T12:00:00.000Z')),
    Object.freeze(comment('c', 'Tie earlier', '2026-10-01T12:00:00.000Z')),
  ]);
  assert.deepEqual(orderThreadPosts(input).map(row => row.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(input.map(row => row.id), ['b', 'a', 'd', 'c']);
});

test('projected comments are a flat chronological list with author labels and formatted time', () => {
  const rows = projectThreadPosts({
    posts: [
      comment('third', 'Latest', '2026-10-01T11:00:00.000Z', {author: {id: 'bot', kind: 'bot'}}),
      comment('first', 'Earliest', '2026-10-01T09:00:00.000Z', {reply_to: 'ignored'}),
      comment('second', 'Middle', '2026-10-01T10:00:00.000Z'),
    ],
    formatTime: format,
  });
  assert.deepEqual(rows.map(row => [row.id, row.authorLabel, row.authorKind, row.time, row.createdAt, row.text]), [
    ['first', 'You', 'user', 'at 09:00', '2026-10-01T09:00:00.000Z', 'Earliest'],
    ['second', 'You', 'user', 'at 10:00', '2026-10-01T10:00:00.000Z', 'Middle'],
    ['third', 'AI', 'bot', 'at 11:00', '2026-10-01T11:00:00.000Z', 'Latest'],
  ]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['authorKind', 'authorLabel', 'createdAt', 'id', 'text', 'time']);
});

test('comment validation accepts exact whitespace-bearing text and rejects empty or oversized content', () => {
  assert.equal(validateThreadPostText(' exact\n text '), null);
  assert.equal(validateThreadPostText('x'.repeat(65536)), null);
  assert.match(validateThreadPostText(''), /Write a comment/);
  assert.match(validateThreadPostText('   \n'), /Write a comment/);
  assert.match(validateThreadPostText('x'.repeat(65537)), /65536 characters/);
});

test('merging pages deduplicates by ID, keeps only the requested Item and preserves chronological order', () => {
  const current = [comment('b', 'B', '2026-10-01T10:00:00.000Z'), comment('a', 'A', '2026-10-01T09:00:00.000Z')];
  const incoming = [
    comment('c', 'C', '2026-10-01T11:00:00.000Z'),
    comment('b', 'B updated', '2026-10-01T10:00:00.000Z'),
    comment('other', 'Other item', '2026-10-01T12:00:00.000Z', {item_id: 'item-2'}),
  ];
  const merged = mergeThreadPosts(current, incoming, 'item-1');
  assert.deepEqual(merged.map(row => [row.id, row.text]), [['a', 'A'], ['b', 'B updated'], ['c', 'C']]);
  assert.deepEqual(current.map(row => row.id), ['b', 'a']);
});

test('comment page validation rejects malformed responses before they reach the UI state', () => {
  assert.equal(validThreadPage({posts: [], next_id: null}), true);
  assert.equal(validThreadPage({posts: [comment('a', 'A', '2026-10-01T09:00:00.000Z')], next_id: 'a'}), true);
  for (const value of [null, {}, {posts: 'bad', next_id: null}, {posts: [], next_id: 3},
    {posts: [{...comment('a', 'A', '2026-10-01T09:00:00.000Z'), author: {id: 'x', kind: 'other'}}], next_id: null},
    {posts: [{...comment('a', 'A', '2026-10-01T09:00:00.000Z'), reply_to: null}], next_id: null}]) {
    assert.equal(validThreadPage(value), false, JSON.stringify(value));
  }
});

test('acknowledging a comment clears only the matching draft and leaves another Item untouched', () => {
  const confirmed = comment('new', 'Hello', '2026-10-01T10:00:00.000Z');
  const thread = {
    itemId: 'item-1', status: 'loading', posts: [comment('old', 'Old', '2026-10-01T09:00:00.000Z')],
    nextId: 'old', loadingMore: false, error: 'old error', draft: 'Hello',
  };
  const acknowledged = acknowledgeThreadPost(thread, 'item-1', [confirmed], 'Hello');
  assert.equal(acknowledged.status, 'ready');
  assert.deepEqual(acknowledged.posts.map(row => row.id), ['old', 'new']);
  assert.equal(acknowledged.draft, '');
  assert.equal(acknowledged.error, null);
  assert.equal(thread.draft, 'Hello');
  assert.deepEqual(acknowledgeThreadPost(acknowledged, 'item-1', [confirmed], 'different'), acknowledged);
  const newer = {...acknowledged, draft: 'newer'};
  const kept = acknowledgeThreadPost(newer, 'item-1', [confirmed], 'Hello');
  assert.equal(kept.draft, 'newer');
  assert.equal(acknowledgeThreadPost(thread, 'item-2', [confirmed], 'Hello'), thread);
});

test('comment view projection exposes validation, loading, empty and blocked states without mutating state', () => {
  const base = {
    itemId: 'item-1', status: 'ready', posts: [comment('a', 'Hello', '2026-10-01T09:00:00.000Z')],
    nextId: 'a', loadingMore: false, error: null, draft: 'Reply',
  };
  const ready = projectThreadView(base, format, false);
  assert.equal(ready.canPost, true);
  assert.equal(ready.validation, null);
  assert.equal(ready.empty, false);
  assert.equal(ready.rows[0].text, 'Hello');
  assert.equal(projectThreadView(base, format, true).canPost, false);
  assert.equal(projectThreadView(base, format, false, true).canPost, false);
  assert.equal(projectThreadView(base, format, false, true).disabled, true);
  assert.match(projectThreadView({...base, draft: '  '}, format, false).validation, /Write a comment/);
  assert.equal(projectThreadView({...base, draft: ''}, format, false).validation, null);
  assert.equal(projectThreadView({...base, status: 'loading'}, format, false).canPost, false);
  assert.equal(projectThreadView({...base, posts: [], nextId: null}, format, false).empty, true);
  assert.equal(projectThreadView({...base, status: 'error', error: 'offline'}, format, false).error, 'offline');
  const hidden = projectThreadView(null, format, false);
  assert.equal(hidden.status, 'hidden');
  assert.equal(hidden.canPost, false);
});

test('posting a comment plans one post_comment change with the derived ID and refuses empty text or a reply target', () => {
  const snapshot = {revision: 1, actions: [], projects: [], tags: [], assignments: [], perspectives: [], list_scopes: {}, retrieved_at: ''};
  const plan = planItemWrite('post_thread', {item_id: 'item-1', text: ' exact\nbody '}, snapshot, 'created-id');
  assert.deepEqual(plan.changes, [{kind: 'post_comment', id: 'created-id', item_id: 'item-1', text: ' exact\nbody '}]);
  assert.throws(() => planItemWrite('post_thread', {item_id: 'item-1', text: '  '}, snapshot, 'created-id'), {code: 'invalid_input'});
  assert.deepEqual(planItemWrite('post_thread', {item_id: 'item-1', text: 'top', reply_to: 'ignored'}, snapshot, 'created-id').changes,
    [{kind: 'post_comment', id: 'created-id', item_id: 'item-1', text: 'top'}]);
});

test('receipt results carry confirmed comments and skip them for other write kinds', () => {
  const saved = comment('post-1', 'Saved', '2026-10-01T09:00:00.000Z');
  const receipt = {
    operation_id: 'op-1', revision: 2, actor: {id: 'owner', kind: 'user'}, committed_at: '2026-10-01T09:00:00.000Z',
    undo_of: null, changes: [{table: 'comments', before: null, after: saved}],
  };
  assert.deepEqual(receiptResult(receipt), {operationId: 'op-1', changedIds: [], resolved: {}, posts: [saved]});
  const undoReceipt = {...receipt, operation_id: 'op-2', changes: [{table: 'comments', before: saved, after: null}]};
  assert.deepEqual(receiptResult(undoReceipt), {operationId: 'op-2', changedIds: [], resolved: {}});
});
