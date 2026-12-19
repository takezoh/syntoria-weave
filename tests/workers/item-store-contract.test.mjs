import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { bindItemStore } from '../../lib/adapters/d1/item-store.ts';
import { createItemService } from '../../lib/application/item-service.ts';
import { itemUndoConflicts } from '../../lib/domain/item.ts';
import { createFakeItemStore } from '../helpers/fake-item-store.mjs';
import { sqliteBinding } from '../helpers/item-sqlite.mjs';

const now = '2026-01-01T00:00:00.000Z';
const actor = { id: 'editor', kind: 'user' };
const credential = { issuer: 'https://access.example.test', subject: 'test-user', actor, channel: 'web', version: 1, canWrite: true };
const key = number => number.toString().padStart(8, '0') + '-0000-4000-8000-000000000000';

function d1Fixture(t, bindDb = sqliteBinding) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const dir = new URL('../../db/d1/migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter(name => name.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, dir), 'utf8'));
  sqlite.exec("INSERT INTO item_head VALUES ('owner', 0, 'test-epoch')");
  sqlite.prepare('INSERT INTO item_credentials VALUES (?, ?, ?, ?, ?, 1, 1, 1)')
    .run(credential.issuer, credential.subject, credential.channel, actor.id, actor.kind);
  const db = bindDb(sqlite);
  const store = bindItemStore(db, 'owner', credential, Number.MAX_SAFE_INTEGER);
  const commit = store.commit;
  let lost = false;
  return {
    sqlite,
    store: { ...store, async commit(input) {
      try { await commit(input); }
      finally { sqlite.exec('DROP TRIGGER IF EXISTS synthetic_rollback'); }
      if (lost) {
        lost = false;
        throw new Error('Synthetic lost commit response.');
      }
    } },
    reserveImportedOperation(operation) {
      sqlite.prepare('INSERT INTO imported_operation_ids VALUES (?, ?)').run('owner', operation);
    },
    rollbackNext() {
      sqlite.exec(`CREATE TRIGGER synthetic_rollback BEFORE INSERT ON item_outbox
        BEGIN SELECT RAISE(ABORT, 'synthetic failure while inserting outbox'); END`);
    },
    loseNextResponse() { lost = true; },
    events() { return sqlite.prepare('SELECT revision FROM item_outbox ORDER BY revision').all().map(row => row.revision); },
  };
}

function fixture(t, create, clock = () => now) {
  const result = create(t);
  const invoke = createItemService({
    store: result.store, access: credential, now: clock,
    changeScope: async epoch => createHash('sha256').update(epoch).digest('base64url'), storeScope: async () => 'owner',
  });
  const apply = (op, revision, change) => ({
    schemaVersion: 2, operation_id: key(op), expected_revision: revision, change,
  });
  const write = (op, revision, change) => invoke('apply_item_change', apply(op, revision, change));
  const undo = (op, revision, target) => invoke('undo_item_change', {
    schemaVersion: 2, operation_id: key(op), expected_revision: revision, undo_of: key(target),
  });
  return { ...result, invoke, write, undo };
}

for (const [adapter, create] of [['Fake Item store', createFakeItemStore], ['D1 Item adapter on SQLite', d1Fixture]]) {
  test(adapter + ' reserves old operations and only undoes changes committed after import', async t => {
    const { invoke, write, undo, events, reserveImportedOperation } = fixture(t, create);
    reserveImportedOperation(key(10));
    const change = { kind: 'put_item', id: key(1), title: 'Modern change' };
    assert.deepEqual(await invoke('get_item_operation', { operation_id: key(10) }), { status: 'imported' });
    await assert.rejects(write(10, 0, change), { code: 'legacy_operation_id' });
    await assert.rejects(undo(11, 0, 10), { code: 'not_undoable' });
    assert.deepEqual(await invoke('get_item_operation', { operation_id: key(11) }), { status: 'unknown' });
    assert.deepEqual(events(), []);
    await write(12, 0, change);
    const reverted = await undo(13, 1, 12);
    assert.deepEqual(await undo(13, 1, 12), reverted);
    assert.deepEqual((await invoke('list_items', {})).items, []);
    assert.deepEqual(events(), [1, 2]);
  });

  test(adapter + ' shares one identity across conversion, Comments, tags, Undo and feed', async t => {
    const { invoke, write, undo, events } = fixture(t, create);
    const initial = await invoke('list_items', {});
    await write(10, 0, { kind: 'put_item', id: key(1), title: 'Scope', type: 'project', project_order: 7 });
    await write(11, 1, { kind: 'put_item', id: key(2), title: 'Member', project_id: key(1), parent_id: key(1) });
    await write(12, 2, { kind: 'post_comment', id: key(3), item_id: key(1), text: 'Decision' });
    await write(13, 3, { kind: 'put_tag', id: key(4), name: 'Context' });
    await write(14, 4, { kind: 'set_item_tag', item_id: key(1), tag_id: key(4), assigned: true });
    const change = { kind: 'put_item', id: key(1), type: 'action' };
    const converted = await write(15, 5, change);
    await undo(16, 6, 15);
    assert.deepEqual(await write(15, 5, change), converted);
    const final = await invoke('list_items', {});
    assert.deepEqual(final.items.map(row => [row.id, row.type, row.parent_id, row.project_id]), [
      [key(1), 'project', null, null], [key(2), 'action', key(1), key(1)],
    ]);
    assert.equal(final.items[0].project_order, 7);
    assert.deepEqual((await invoke('list_item_comments', { item_id: key(1) })).comments.map(post => post.text), ['Decision']);
    assert.deepEqual((await invoke('get_changes', { cursor: initial.change_cursor })).changes.map(row => row.revision), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(events(), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual((await invoke('list_items', { inbox: true })).items, []);
  });

  test(adapter + ' pages by ID within one revision independently of containment and rank', async t => {
    const { invoke, write } = fixture(t, create);
    await write(10, 0, { kind: 'put_item', id: key(3), title: 'Parent', order: 4 });
    await write(11, 1, { kind: 'put_item', id: key(1), title: 'Child', parent_id: key(3), order: 8 });
    await write(12, 2, { kind: 'put_item', id: key(2), title: 'Other root', order: 1 });
    const first = await invoke('list_items', { limit: 1 });
    assert.deepEqual(first.items.map(row => row.id), [key(1)]);
    const second = await invoke('list_items', { limit: 1, after_id: first.next_id, snapshot_cursor: first.change_cursor });
    assert.deepEqual(second.items.map(row => row.id), [key(2)]);
    const third = await invoke('list_items', { limit: 1, after_id: second.next_id, snapshot_cursor: second.change_cursor });
    assert.deepEqual(third.items.map(row => row.id), [key(3)]);
    assert.equal(third.next_id, null);
    await write(13, 3, { kind: 'put_item', id: key(2), order: 9 });
    await assert.rejects(invoke('list_items', { limit: 1, after_id: first.next_id, snapshot_cursor: first.change_cursor }),
      { code: 'revision_conflict' });
  });

  test(adapter + ' previews, applies and undoes one atomic completion of a parent and 16 children', async t => {
    const { invoke, write, undo, events } = fixture(t, create);
    await write(100, 0, { kind: 'put_item', id: key(1), title: 'Parent' });
    for (let child = 2; child <= 17; child++) {
      await write(100 + child, child - 1, { kind: 'put_item', id: key(child), title: 'Child', parent_id: key(1) });
    }
    const operation = { kind: 'put_item', id: key(1), status: 'completed' };
    const before = await invoke('list_items', {});
    const preview = await invoke('preview_item_change', { schemaVersion: 2, expected_revision: before.revision, change: operation });
    assert.equal(preview.revision, 17);
    assert.equal(preview.changes.length, 17);
    assert.ok(preview.changes.every(row => row.after.status === 'completed'));
    assert.deepEqual(await invoke('list_items', {}), before);
    assert.equal(events().length, 17);
    const result = await write(200, before.revision, operation);
    assert.deepEqual(result.changes, preview.changes);
    assert.equal(events().length, 18);
    await undo(201, result.revision, 200);
    assert.ok((await invoke('list_items', {})).items.every(row => row.status === 'active'));
  });

  test(adapter + ' previews an ordered batch and reads tags and an ad hoc View at the committed revision', async t => {
    const { invoke, events, undo } = fixture(t, create);
    const view = { where: { field: 'tag_id', op: 'eq', value: key(3) } };
    const changes = [
      { kind: 'put_item', id: key(1), type: 'project', title: 'Area' },
      { kind: 'put_item', id: key(2), title: 'Child', parent_id: key(1), project_id: key(1) },
      { kind: 'put_tag', id: key(3), name: 'Context' },
      { kind: 'set_item_tag', item_id: key(2), tag_id: key(3), assigned: true },
      { kind: 'put_perspective', id: key(4), name: 'Tagged', query: view },
      { kind: 'post_comment', id: key(5), item_id: key(2), text: 'First post' },
      { kind: 'post_comment', id: key(6), item_id: key(1), text: 'A separate Comment' },
    ];
    const args = { schemaVersion: 2, expected_revision: 0, changes };
    const preview = await invoke('preview_item_change', args);
    assert.deepEqual(events(), []);
    assert.equal((await invoke('list_items', {})).revision, 0);
    assert.deepEqual(await invoke('get_item_operation', { operation_id: key(200) }), { status: 'unknown' });
    await assert.rejects(invoke('apply_item_change', { ...args, operation_id: key(200),
      changes: [...changes, { kind: 'post_comment', id: key(7), item_id: key(9), text: 'Missing item' }],
    }), { code: 'not_found' });
    assert.deepEqual(events(), []);
    assert.deepEqual((await invoke('list_items', {})).items, []);
    const committed = await invoke('apply_item_change', { ...args, operation_id: key(200) });
    assert.deepEqual(committed.changes, preview.changes);
    assert.deepEqual(await invoke('apply_item_change', { ...args, operation_id: key(200) }), committed);
    await assert.rejects(invoke('preview_item_change', args), { code: 'revision_conflict' });
    const catalog = await invoke('list_item_tags', {});
    assert.equal(catalog.revision, 1);
    assert.deepEqual(catalog.tags.map(tag => tag.id), [key(3)]);
    assert.deepEqual(catalog.assignments, [{ item_id: key(2), tag_id: key(3), revision: 1 }]);
    const matches = await invoke('query_item_perspective', { type: 'action', query: view });
    assert.deepEqual(matches.items.map(row => row.id), [key(2)]);
    const saved = await invoke('query_item_perspective', { id: key(4) });
    assert.deepEqual([matches.items, matches.revision, matches.evaluated_at], [saved.items, saved.revision, saved.evaluated_at]);
    assert.equal(saved.perspective.definition.id, key(4));
    assert.deepEqual((await invoke('query_item_perspective', { query: {
      where: { not: view.where }, order_by: [{ field: 'title', direction: 'desc' }],
    } })).items.map(row => row.id), [key(1)]);
    assert.deepEqual((await invoke('list_item_comments', { item_id: key(2) })).comments.map(row => row.id), [key(5)]);
    assert.deepEqual((await invoke('list_item_comments', { item_id: key(1) })).comments.map(row => row.id), [key(6)]);
    await undo(201, 1, 200);
    assert.deepEqual((await invoke('list_items', {})).items, []);
    assert.deepEqual((await invoke('list_item_tags', {})).tags, []);
    assert.deepEqual(events(), [1, 2]);
  });

  test(adapter + ' refuses to remove referenced tags and undoes a deletion and name reuse together', async t => {
    const { invoke, write, undo, events } = fixture(t, create);
    const old = key(5);
    const replacement = key(7);
    const view = key(6);
    await write(100, 0, { kind: 'put_tag', id: old, name: 'Context' });
    await write(101, 1, { kind: 'put_perspective', id: view, name: 'Tagged',
      query: { where: { field: 'tag_id', op: 'eq', value: old } },
    });
    const args = { schemaVersion: 2, expected_revision: 2, operation_id: key(102) };
    const remove = { kind: 'remove_tag', id: old };
    await assert.rejects(write(102, 2, remove), { code: 'tag_in_use' });
    await assert.rejects(invoke('apply_item_change', { ...args, changes: [
      { kind: 'put_tag', id: old, description: 'First edit' },
      { kind: 'put_tag', id: old, description: 'Second edit' },
    ] }), { code: 'invalid_input' });
    assert.deepEqual(events(), [1, 2]);
    await invoke('apply_item_change', { ...args, changes: [
      { kind: 'remove_perspective', id: view }, remove, { kind: 'put_tag', id: replacement, name: 'Context' },
    ] });
    assert.deepEqual((await invoke('list_item_tags', {})).tags.map(row => row.id), [replacement]);
    assert.deepEqual((await invoke('list_item_perspectives', {})).perspectives, []);
    await undo(103, 3, 102);
    assert.deepEqual((await invoke('list_item_tags', {})).tags.map(row => row.id), [old]);
    assert.deepEqual((await invoke('list_item_perspectives', {})).perspectives.map(row => row.definition.id), [view]);
    assert.deepEqual(events(), [1, 2, 3, 4]);
  });

  test(adapter + ' rejects invalid input and stale revision without writes, and picks one concurrent winner', async t => {
    const { invoke, write, events } = fixture(t, create);
    const change = { kind: 'put_item', id: key(1), title: 'Candidate' };
    await assert.rejects(write(10, 0, { ...change, project_id: key(1) }), { code: 'cycle' });
    await assert.rejects(write(10, 1, change), { code: 'revision_conflict' });
    assert.deepEqual(await invoke('get_item_operation', { operation_id: key(10) }), { status: 'unknown' });
    assert.deepEqual(events(), []);
    const results = await Promise.allSettled([write(10, 0, change), write(11, 0, { ...change, title: 'Other' })]);
    assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal(results.find(row => row.status === 'rejected').reason.code, 'revision_conflict');
    assert.equal((await invoke('list_items', {})).items.length, 1);
    assert.deepEqual(events(), [1]);
  });

  test(adapter + ' rolls back and retries an exact request, and resolves a lost committed response', async t => {
    const { invoke, write, rollbackNext, loseNextResponse, events } = fixture(t, create);
    const change = { kind: 'put_item', id: key(1), title: 'Candidate' };
    rollbackNext();
    await assert.rejects(write(10, 0, change), { code: 'outcome_unknown' });
    assert.equal((await invoke('list_items', {})).revision, 0);
    assert.deepEqual(await invoke('get_item_operation', { operation_id: key(10) }), { status: 'unknown' });
    assert.deepEqual(events(), []);
    loseNextResponse();
    const first = await write(10, 0, change);
    assert.deepEqual(await write(10, 0, change), first);
    await assert.rejects(write(10, 0, { ...change, title: 'Changed input' }), { code: 'operation_id_reused' });
    assert.deepEqual(events(), [1]);
  });
}

for (const [adapter, create] of [['Fake Item store', createFakeItemStore], ['D1 Item adapter on SQLite', d1Fixture]]) {
  test(adapter + ' stores flat Comments per Item in chronological order and pages by comment', async t => {
    let clock = now;
    const { invoke, write } = fixture(t, create, () => clock);
    const writeAt = (at, op, revision, change) => { clock = at; return write(op, revision, change); };
    await writeAt('2025-12-31T00:00:00.000Z', 10, 0, { kind: 'put_item', id: key(1), title: 'First' });
    await writeAt('2025-12-31T00:00:00.000Z', 11, 1, { kind: 'put_item', id: key(2), title: 'Second' });
    await writeAt('2026-01-03T00:00:00.000Z', 12, 2, { kind: 'post_comment', id: key(9), item_id: key(1), text: 'Latest' });
    await writeAt('2026-01-01T00:00:00.000Z', 13, 3, { kind: 'post_comment', id: key(2), item_id: key(1), text: 'Earliest' });
    await writeAt('2026-01-02T00:00:00.000Z', 14, 4, { kind: 'post_comment', id: key(5), item_id: key(1), text: 'Middle' });
    await writeAt('2026-01-02T00:00:00.000Z', 15, 5, { kind: 'post_comment', id: key(4), item_id: key(2), text: 'Other Item' });
    const all = await invoke('list_item_comments', { item_id: key(1) });
    assert.deepEqual(all.comments.map(row => [row.id, row.text, row.created_at]), [
      [key(2), 'Earliest', '2026-01-01T00:00:00.000Z'],
      [key(5), 'Middle', '2026-01-02T00:00:00.000Z'],
      [key(9), 'Latest', '2026-01-03T00:00:00.000Z'],
    ]);
    assert.equal(all.comments.every(row => Object.keys(row).sort().join(',') === 'author,created_at,id,item_id,revision,text'), true);
    assert.equal(all.next_id, null);
    const first = await invoke('list_item_comments', { item_id: key(1), limit: 1 });
    assert.deepEqual(first.comments.map(row => row.id), [key(2)]);
    assert.equal(first.next_id, key(2));
    const second = await invoke('list_item_comments', { item_id: key(1), after_id: first.next_id, limit: 1 });
    assert.deepEqual(second.comments.map(row => row.id), [key(5)]);
    assert.equal(second.next_id, key(5));
    const third = await invoke('list_item_comments', { item_id: key(1), after_id: second.next_id, limit: 2 });
    assert.deepEqual(third.comments.map(row => row.id), [key(9)]);
    assert.equal(third.next_id, null);
    assert.deepEqual((await invoke('list_item_comments', { item_id: key(2) })).comments.map(row => row.text), ['Other Item']);
    await assert.rejects(invoke('list_item_comments', { item_id: key(1), after_id: key(8) }), { code: 'not_found' });
    await assert.rejects(invoke('list_item_comments', { item_id: key(8) }), { code: 'not_found' });
    await assert.rejects(writeAt('2026-01-04T00:00:00.000Z', 16, 6,
      { kind: 'post_comment', id: key(3), item_id: key(1), text: 'Reply', reply_to: key(2) }), { code: 'invalid_input' });
  });
}

function instrumentedBinding(sqlite, stats) {
  const prepare = sql => {
    const statement = values => ({
      first: async () => sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
      run: async () => sqlite.prepare(sql).run(...values),
      runInBatch() {
        stats.statements.push(sql);
        const compiled = sqlite.prepare(sql);
        if (/^\s*SELECT\b/i.test(sql)) {
          const results = compiled.all(...values);
          stats.rows += results.length;
          return { success: true, results };
        }
        compiled.run(...values);
        return { success: true, results: [] };
      },
    });
    return { ...statement([]), bind: (...values) => statement(values) };
  };
  return {
    prepare,
    withSession() { return this; },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(statement => statement.runInBatch());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

for (const [adapter, create] of [['Fake Item store', createFakeItemStore], ['D1 Item adapter on SQLite', d1Fixture]]) {
  test(adapter + ' derives feed Undo conflicts from target versions across edits, batches and comments', async t => {
    const { invoke, store, write, undo } = fixture(t, create);
    const empty = await invoke('list_items', {});
    assert.equal(empty.revision, 0);
    const emptyFeed = await invoke('get_changes', { cursor: empty.change_cursor });
    assert.equal(emptyFeed.oldest_revision, null);
    assert.deepEqual(emptyFeed.changes, []);
    await write(10, 0, { kind: 'put_item', id: key(1), title: 'A' });
    await write(11, 1, { kind: 'put_item', id: key(1), title: 'A later' });
    await write(12, 2, { kind: 'put_item', id: key(2), title: 'B' });
    await invoke('apply_item_change', { schemaVersion: 2, operation_id: key(13), expected_revision: 3, changes: [
      { kind: 'put_item', id: key(3), title: 'C' }, { kind: 'put_item', id: key(4), title: 'D' },
    ] });
    await write(14, 4, { kind: 'put_item', id: key(3), title: 'C later' });
    await invoke('apply_item_change', { schemaVersion: 2, operation_id: key(15), expected_revision: 5, changes: [
      { kind: 'put_item', id: key(5), title: 'E' }, { kind: 'put_item', id: key(6), title: 'F' },
    ] });
    await write(16, 6, { kind: 'post_comment', id: key(7), item_id: key(2), text: 'Comment' });
    await write(17, 7, { kind: 'put_item', id: key(2), title: 'B later' });
    await write(18, 8, { kind: 'put_tag', id: key(8), name: 'Tag' });
    await write(19, 9, { kind: 'remove_tag', id: key(8) });
    await write(20, 10, { kind: 'put_item', id: key(9), title: 'To delete' });
    await undo(21, 11, 20);
    await write(22, 12, { kind: 'post_comment', id: key(10), item_id: key(5), text: 'To undo' });
    await undo(23, 13, 22);
    await write(24, 14, { kind: 'post_comment', id: key(11), item_id: key(2), text: 'Another' });
    const feed = await invoke('get_changes', { cursor: empty.change_cursor, limit: 20 });
    assert.equal(feed.oldest_revision, 1);
    assert.equal(feed.changes.length, 15);
    assert.deepEqual(feed.changes.map(row => row.undo_conflict), [
      true, false, true, true, false, false, false, false, true, false, true, false, true, false, false,
    ]);
    const { snapshot } = await store.snapshot([1, 2, 3, 4, 5, 6, 9].map(key));
    for (const row of feed.changes)
      assert.equal(row.undo_conflict, itemUndoConflicts(snapshot, row.changes), 'revision ' + row.revision);
  });

  test(adapter + ' treats repeated deletions as later versions for feed Undo status like Undo writes', async t => {
    const { invoke, store, write, undo } = fixture(t, create);
    const baseline = await invoke('list_items', {});
    await write(10, 0, { kind: 'put_tag', id: key(1), name: 'Tag' });
    await write(11, 1, { kind: 'remove_tag', id: key(1) });
    await write(12, 2, { kind: 'put_tag', id: key(1), name: 'Tag' });
    await write(13, 3, { kind: 'remove_tag', id: key(1) });
    await write(14, 4, { kind: 'put_item', id: key(2), title: 'Item' });
    await write(15, 5, { kind: 'put_tag', id: key(3), name: 'Assigned' });
    await write(16, 6, { kind: 'set_item_tag', item_id: key(2), tag_id: key(3), assigned: true });
    await write(17, 7, { kind: 'set_item_tag', item_id: key(2), tag_id: key(3), assigned: false });
    await write(18, 8, { kind: 'set_item_tag', item_id: key(2), tag_id: key(3), assigned: true });
    await write(19, 9, { kind: 'set_item_tag', item_id: key(2), tag_id: key(3), assigned: false });
    await write(20, 10, { kind: 'put_perspective', id: key(4), name: 'View', query: {} });
    await write(21, 11, { kind: 'remove_perspective', id: key(4) });
    await write(22, 12, { kind: 'put_perspective', id: key(4), name: 'View', query: {} });
    await write(23, 13, { kind: 'remove_perspective', id: key(4) });
    const feed = await invoke('get_changes', { cursor: baseline.change_cursor, limit: 20 });
    const conflicts = Object.fromEntries(feed.changes.map(row => [row.revision, row.undo_conflict]));
    assert.deepEqual([conflicts[2], conflicts[8], conflicts[12]], [true, true, true], 'earlier deletions are superseded by later record versions');
    assert.deepEqual([conflicts[4], conflicts[10], conflicts[14]], [false, false, false], 'final deletions still match their latest version');
    const { snapshot } = await store.snapshot([key(2)]);
    for (const revision of [2, 8, 12])
      assert.equal(itemUndoConflicts(snapshot, feed.changes.find(row => row.revision === revision).changes), false,
        'snapshot comparison alone would miss the repeated deletion at revision ' + revision);
    for (const [operation, target] of [[30, 11], [31, 17], [32, 21]])
      await assert.rejects(undo(operation, 14, target), { code: 'undo_conflict' });
    const restored = await undo(33, 14, 13);
    assert.equal(restored.revision, 15);
    assert.equal((await invoke('list_item_tags', {})).tags.some(tag => tag.id === key(1)), true);
  });
}

test('D1 get_changes reads only receipts and item_versions, never the full Item snapshot', async t => {
  const stats = { statements: [], rows: 0 };
  const { invoke, write } = fixture(t, t => d1Fixture(t, sqlite => instrumentedBinding(sqlite, stats)));
  const changes = Array.from({ length: 30 }, (_, index) => ({ kind: 'put_item', id: key(1000 + index), title: 'Item ' + index }));
  await invoke('apply_item_change', { schemaVersion: 2, operation_id: key(100), expected_revision: 0, changes });
  await write(101, 1, { kind: 'put_tag', id: key(2000), name: 'Tag' });
  await write(102, 2, { kind: 'set_item_tag', item_id: key(1000), tag_id: key(2000), assigned: true });
  await write(103, 3, { kind: 'post_comment', id: key(3000), item_id: key(1000), text: 'Comment' });
  const before = await invoke('list_items', { limit: 1 });
  assert.equal(before.revision, 4);
  await write(104, 4, { kind: 'put_item', id: key(1001), title: 'Edited' });
  stats.statements.length = 0;
  stats.rows = 0;
  const page = await invoke('get_changes', { cursor: before.change_cursor, limit: 1 });
  assert.deepEqual(page.changes.map(row => row.revision), [5]);
  assert.equal(page.oldest_revision, 1);
  assert.equal(stats.statements.length, 5);
  assert.equal(stats.rows, 5);
  assert.equal(stats.statements.some(statement =>
    /\b(FROM|JOIN)\s+(items|comments|tags|tag_assignments|perspectives)\b/i.test(statement)), false,
  'get_changes must not query the full snapshot tables');
  assert.equal(stats.statements.some(statement => /FROM item_versions\b/i.test(statement)), true);
});

test('D1 get_changes bounds the item_versions query to the returned receipt window', async t => {
  const stats = { statements: [], rows: 0 };
  const { invoke, write } = fixture(t, t => d1Fixture(t, sqlite => instrumentedBinding(sqlite, stats)));
  const initial = await invoke('list_items', { limit: 1 });
  await write(10, 0, { kind: 'put_item', id: key(1), title: 'One' });
  await write(11, 1, { kind: 'put_item', id: key(2), title: 'Two' });
  await write(12, 2, { kind: 'put_tag', id: key(3), name: 'Tag' });
  const bulk = Array.from({ length: 30 }, (_, index) => ({ kind: 'put_item', id: key(1000 + index), title: 'Bulk ' + index }));
  await invoke('apply_item_change', { schemaVersion: 2, operation_id: key(13), expected_revision: 3, changes: bulk });
  stats.statements.length = 0;
  stats.rows = 0;
  const page = await invoke('get_changes', { cursor: initial.change_cursor, limit: 1 });
  assert.deepEqual(page.changes.map(row => row.revision), [1]);
  assert.equal(page.oldest_revision, 1);
  assert.equal(stats.statements.length, 5);
  assert.equal(stats.rows, 7, 'the version query follows the same receipt LIMIT as the page query');
});

test('D1 rejects an in-flight write when its credential is revoked just before the atomic batch', async t => {
  const { sqlite, store, invoke, write, events } = fixture(t, d1Fixture);
  const commit = store.commit;
  store.commit = input => {
    sqlite.prepare("UPDATE item_credentials SET enabled=0, version=2 WHERE subject=?").run(credential.subject);
    return commit(input);
  };
  await assert.rejects(write(10, 0, { kind: 'put_item', id: key(1), title: 'Revoked' }), { code: 'forbidden' });
  await assert.rejects(invoke('list_items', {}), { code: 'forbidden' });
  assert.equal(sqlite.prepare('SELECT revision FROM item_head').get().revision, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM operation_receipts').get().total, 0);
  assert.deepEqual(events(), []);
});
