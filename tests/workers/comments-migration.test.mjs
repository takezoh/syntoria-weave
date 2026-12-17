import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const require = createRequire(import.meta.url);
const wrangler = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare');

const owner = 'owner-a';
const item = '11111111-1111-4111-8111-111111111111';
const comments = [
  { id: '00000000-0000-4000-8000-000000000003', created_at: '2026-01-01T09:00:00.000Z', text: 'Earliest child', reply_to: '00000000-0000-4000-8000-000000000001' },
  { id: '00000000-0000-4000-8000-000000000001', created_at: '2026-01-02T09:00:00.000Z', text: 'Middle parent', reply_to: null },
  { id: '00000000-0000-4000-8000-000000000002', created_at: '2026-01-03T09:00:00.000Z', text: 'Latest root', reply_to: null },
];

async function applyMigration(db, name) {
  const sql = await readFile(new URL('../../db/d1/migrations/' + name, import.meta.url), 'utf8');
  const statements = sql.trim().split(/;\s*\n/u).map(line => line.trim()).filter(Boolean);
  await db.batch(statements.map(line => db.prepare(line)));
}

test('D1 migration 0008 preserves replied Thread posts as flat chronological Comments', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'comments-migration',
      modules: [{ type: 'ESModule', path: 'fixture.mjs', contents: 'export default { fetch() { return new Response("ok"); } };' }],
      modulesRoot: '/',
      d1Databases: { DATA: 'synthetic-comments-migration' },
      compatibilityDate: '2026-12-03',
    }],
    host: '127.0.0.1',
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DATA');
  for (const name of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql', '0007_cutover_fence_generation.sql'])
    await applyMigration(db, name);
  await db.batch([
    db.prepare("INSERT INTO item_head VALUES (?, 2, 'epoch-a')").bind(owner),
    db.prepare("INSERT INTO items VALUES (?, ?, 'action', NULL, NULL, 'active', ?, 1, '{}')").bind(owner, item, JSON.stringify('Synthetic item')),
  ]);
  for (const comment of [...comments].sort((left, right) => Number(left.reply_to !== null) - Number(right.reply_to !== null))) {
    const body = { id: comment.id, item_id: item, text: comment.text, author: { id: 'owner', kind: 'user' }, created_at: comment.created_at, revision: 1, reply_to: comment.reply_to };
    await db.prepare('INSERT INTO thread_posts VALUES (?, ?, ?, ?, 1, ?)').bind(owner, item, comment.id, comment.reply_to, JSON.stringify(body)).run();
  }
  await db.batch([
    db.prepare("INSERT INTO item_versions VALUES (?, 'posts', ?, 1)").bind(owner, item + ':' + comments[0].id),
    db.prepare("INSERT INTO operation_receipts VALUES (?, 'op-old', 1, '{}', 'owner', 'user', '2026-01-01T09:00:00.000Z', NULL, ?)").bind(owner, JSON.stringify([
      { table: 'items', before: null, after: { id: item, reply_to: undefined } },
      { table: 'posts', before: null, after: { id: comments[0].id, item_id: item, reply_to: comments[0].reply_to, text: comments[0].text, created_at: comments[0].created_at } },
    ])),
  ]);
  await applyMigration(db, '0008_comments.sql');

  const oldTable = await db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='thread_posts'").first();
  assert.equal(oldTable.n, 0);
  const rows = (await db.prepare('SELECT user_id, item_id, id, created_at, revision, body FROM comments ORDER BY created_at, id').all()).results;
  assert.deepEqual(rows.map(row => [row.item_id, row.id, row.created_at, row.revision]), comments
    .map(comment => [item, comment.id, comment.created_at, 1]));
  for (const [index, row] of rows.entries()) {
    const body = JSON.parse(row.body);
    const expected = comments.find(comment => comment.id === row.id);
    assert.deepEqual(body, {
      id: expected.id, item_id: item, text: expected.text, author: { id: 'owner', kind: 'user' },
      created_at: expected.created_at, revision: 1,
    });
    assert.equal(Object.hasOwn(body, 'reply_to'), false);
    assert.equal(row.user_id, owner);
    assert.equal(index, rows.findIndex(other => other.id === expected.id));
  }
  const versions = (await db.prepare('SELECT entity, entity_key, revision FROM item_versions').all()).results;
  assert.deepEqual(versions, [{ entity: 'comments', entity_key: item + ':' + comments[0].id, revision: 1 }]);
  const receipt = await db.prepare("SELECT delta FROM operation_receipts WHERE operation_id='op-old'").first();
  assert.deepEqual(JSON.parse(receipt.delta), [
    { table: 'items', before: null, after: { id: item } },
    { table: 'comments', before: null, after: { id: comments[0].id, item_id: item, text: comments[0].text, created_at: comments[0].created_at } },
  ]);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});
