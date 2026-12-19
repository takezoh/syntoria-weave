import type {
  ItemAccess, ItemCommit, ItemHead, StoredItemReceipt, ItemStore,
} from '../../application/item-ports';
import { itemDeltaKey } from '../../domain/item';
import type { Item, ItemComment, ItemDelta, ItemPerspective, ItemReceipt, ItemTagAssignment, Tag } from '../../data/types';
import { MAX_ITEM_COLLECTION_BYTES, MAX_ITEM_ROWS } from '../../domain/item-budget';
import { fail } from '../../domain/values';

type CredentialRow = {
  version: number;
  can_write: number;
  actor_id: string;
  actor_kind: ItemAccess['actor']['kind'];
};
type BodyRow = { body: string };
type ReceiptRow = {
  operation_id: string;
  revision: number;
  actor_id: string;
  actor_kind: ItemReceipt['actor']['kind'];
  committed_at: string;
  undo_of: string | null;
  delta: string;
  canonical_payload: string;
};

type CredentialKey = Readonly<{ issuer: string; subject: string; channel: 'web' | 'mcp'; kind: 'user' | 'bot' }>;
type ItemCredential = ItemAccess & CredentialKey & Readonly<{ version: number }>;

const credentialQuery = `SELECT version, can_write, actor_id, actor_kind FROM item_credentials
  WHERE issuer=? AND subject=? AND channel=? AND actor_kind=? AND enabled=1
  AND EXISTS (SELECT 1 FROM item_head WHERE user_id=?)`;

export async function readItemCredential(db: D1Database, owner: string, key: CredentialKey): Promise<ItemCredential | null> {
  const { issuer, subject, channel, kind } = key;
  const row = await db.withSession('first-primary').prepare(credentialQuery)
    .bind(issuer, subject, channel, kind, owner).first<CredentialRow>();
  if (!row) return null;
  return { ...key, version: row.version, canWrite: row.can_write === 1,
    actor: { id: row.actor_id, kind: row.actor_kind } };
}

function decodeReceipt(row: ReceiptRow): StoredItemReceipt {
  return {
    payload: row.canonical_payload,
    receipt: {
      operation_id: row.operation_id, revision: row.revision, actor: { id: row.actor_id, kind: row.actor_kind },
      committed_at: row.committed_at, undo_of: row.undo_of, changes: JSON.parse(row.delta),
    },
  };
}

function bodies<T>(rows: readonly unknown[]): T[] {
  return (rows as readonly BodyRow[]).map(row => JSON.parse(row.body) as T);
}

function snapshotBodies<T>(rows: readonly unknown[]): T[] {
  if (rows.length > MAX_ITEM_ROWS || (rows as readonly { body: string | null }[]).some(row => row.body === null))
    return fail('state_too_large', 'Stored Item rows exceed the supported graph budget.', 503);
  return bodies<T>(rows);
}

function boundedBodies(session: D1DatabaseSession, table: 'items' | 'comments' | 'tags',
  user: string, commentItems: readonly string[] = []) {
  const where = table === 'comments' ? 'user_id=? AND item_id IN (SELECT value FROM json_each(?))' : 'user_id=?';
  return session.prepare(`SELECT CASE WHEN SUM(length(CAST(body AS BLOB))) OVER () <= ? THEN body END AS body
    FROM (SELECT id,body FROM ${table} WHERE ${where} ORDER BY id LIMIT ?) ORDER BY id`)
    .bind(MAX_ITEM_COLLECTION_BYTES, user, ...(table === 'comments' ? [JSON.stringify(commentItems)] : []), MAX_ITEM_ROWS + 1);
}

function boundedPerspectiveRows(session: D1DatabaseSession, user: string) {
  return session.prepare(`SELECT CASE WHEN SUM(length(CAST(body AS BLOB))) OVER () <= ? THEN body END AS body, view
    FROM (SELECT id,body,view FROM perspectives WHERE user_id=? ORDER BY id LIMIT ?) ORDER BY id`)
    .bind(MAX_ITEM_COLLECTION_BYTES, user, MAX_ITEM_ROWS + 1);
}

function perspectiveBodies(rows: readonly unknown[]): ItemPerspective[] {
  if (rows.length > MAX_ITEM_ROWS || (rows as readonly { body: string | null }[]).some(row => row.body === null))
    return fail('state_too_large', 'Stored Item rows exceed the supported graph budget.', 503);
  return (rows as readonly { body: string; view: string | null }[]).map(row => {
    if (row.view !== null && row.view !== 'timeline') fail('invalid_state', 'Stored Perspective view is invalid.');
    const parsed = JSON.parse(row.body) as Record<string, unknown>;
    delete parsed.view;
    return (row.view === 'timeline' ? { ...parsed, view: 'timeline' } : parsed) as unknown as ItemPerspective;
  });
}

function itemStatement(db: D1DatabaseSession, user: string, change: ItemDelta): D1PreparedStatement {
  if (change.table === 'items') {
    const row = change.after;
    if (!row) return db.prepare('DELETE FROM items WHERE user_id=? AND id=?').bind(user, change.before!.id);
    return db.prepare(`INSERT INTO items (user_id,id,type,parent_id,project_id,status,title_key,revision,body)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,id) DO UPDATE SET type=excluded.type,
      parent_id=excluded.parent_id, project_id=excluded.project_id, status=excluded.status,
      title_key=excluded.title_key, revision=excluded.revision, body=excluded.body`)
      .bind(user, row.id, row.type, row.parent_id, row.project_id, row.status, JSON.stringify(row.title), row.revision, JSON.stringify(row));
  }
  if (change.table === 'comments') {
    const row = change.after;
    if (!row) return db.prepare('DELETE FROM comments WHERE user_id=? AND item_id=? AND id=?')
      .bind(user, change.before!.item_id, change.before!.id);
    return db.prepare(`INSERT INTO comments (user_id,item_id,id,created_at,revision,body) VALUES (?,?,?,?,?,?)
      ON CONFLICT(user_id,item_id,id) DO UPDATE SET created_at=excluded.created_at, revision=excluded.revision, body=excluded.body`)
      .bind(user, row.item_id, row.id, row.created_at, row.revision, JSON.stringify(row));
  }
  if (change.table === 'tags') {
    const row = change.after;
    if (!row) return db.prepare('DELETE FROM tags WHERE user_id=? AND id=?').bind(user, change.before!.id);
    return db.prepare(`INSERT INTO tags (user_id,id,parent_id,title_key,revision,body) VALUES (?,?,?,?,?,?)
      ON CONFLICT(user_id,id) DO UPDATE SET parent_id=excluded.parent_id, title_key=excluded.title_key,
      revision=excluded.revision, body=excluded.body`)
      .bind(user, row.id, row.parent_id, JSON.stringify(row.name), row.revision, JSON.stringify(row));
  }
  if (change.table === 'assignments') {
    const row = change.after;
    if (!row) return db.prepare('DELETE FROM tag_assignments WHERE user_id=? AND item_id=? AND tag_id=?')
      .bind(user, change.before!.item_id, change.before!.tag_id);
    return db.prepare(`INSERT INTO tag_assignments (user_id,item_id,tag_id,revision) VALUES (?,?,?,?)
      ON CONFLICT(user_id,item_id,tag_id) DO UPDATE SET revision=excluded.revision`)
      .bind(user, row.item_id, row.tag_id, row.revision);
  }
  const row = change.after;
  if (!row) return db.prepare('DELETE FROM perspectives WHERE user_id=? AND id=?').bind(user, change.before!.definition.id);
  const { view, ...body } = row as ItemPerspective & { view?: 'timeline' };
  return db.prepare(`INSERT INTO perspectives (user_id,id,revision,body,view) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id,id) DO UPDATE SET revision=excluded.revision, body=excluded.body, view=excluded.view`)
    .bind(user, row.definition.id, row.definition.revision, JSON.stringify(body), view ?? null);
}

export function bindItemStore(db: D1Database, user: string, credential: ItemCredential, expires: number): ItemStore {
  const { issuer, subject, channel, version, canWrite, actor } = credential;
  const primary = () => db.withSession('first-primary');
  const headStatement = (session: D1DatabaseSession) =>
    session.prepare(`SELECT h.revision, h.epoch,
      (f.epoch IS NOT NULL AND f.released_at IS NULL) AS write_fenced,
      COALESCE(f.generation,0) AS fence_generation
    FROM item_head h LEFT JOIN migration_fences f USING (user_id,epoch) WHERE h.user_id=?`).bind(user);
  const perspectiveStatement = (session: D1DatabaseSession) =>
    boundedPerspectiveRows(session, user);
  const assignmentStatement = (session: D1DatabaseSession) =>
    session.prepare('SELECT item_id, tag_id, revision FROM tag_assignments WHERE user_id=? ORDER BY item_id, tag_id LIMIT ?')
      .bind(user, MAX_ITEM_ROWS + 1);
  function checkedAssignments(rows: readonly unknown[]) {
    if (rows.length > MAX_ITEM_ROWS) fail('state_too_large', 'Too many tag assignments to validate the graph.', 503);
    return (rows as ItemTagAssignment[]).map(row => ({ ...row }));
  }

  async function scopedRead<T = Record<string, unknown>>(session: D1DatabaseSession, statements: D1PreparedStatement[]) {
    const gate = session.prepare(`SELECT 1 AS allowed FROM item_credentials
      WHERE issuer=? AND subject=? AND channel=? AND version=? AND actor_id=?
      AND actor_kind=? AND can_write=? AND enabled=1 AND unixepoch() < ?
      AND EXISTS (SELECT 1 FROM item_head WHERE user_id=?)`)
      .bind(issuer, subject, channel, version, actor.id, actor.kind, Number(canWrite), expires, user);
    const [allowed, ...results] = await session.batch<T>([gate, ...statements]);
    if (!allowed.results.length) fail('forbidden', 'The credential is no longer valid.', 403);
    return results.map(result => result.results);
  }

  function requiredHead(rows: readonly unknown[]) {
    const head = rows[0] as ItemHead | undefined;
    if (!head) fail('unavailable', 'Item state is unavailable.', 503);
    return head;
  }

  return {
    async head() {
      const session = primary();
      const [result] = await scopedRead(session, [headStatement(session)]);
      return requiredHead(result);
    },
    async page(after, limit, inbox) {
      const session = primary();
      const [head, rows] = await scopedRead(session, [
        headStatement(session),
        session.prepare(inbox
          ? `SELECT body FROM items WHERE user_id=? AND id>? AND type='action' AND project_id IS NULL
              AND status IN ('active','on-hold') ORDER BY id LIMIT ?`
          : 'SELECT body FROM items WHERE user_id=? AND id>? ORDER BY id LIMIT ?').bind(user, after, limit),
      ]);
      return { head: requiredHead(head), items: bodies<Item>(rows) };
    },
    async comments(item, afterId, limit) {
      const session = primary();
      const statements = [session.prepare('SELECT 1 FROM items WHERE user_id=? AND id=?').bind(user, item)];
      if (afterId) statements.push(session.prepare('SELECT 1 FROM comments WHERE user_id=? AND item_id=? AND id=?').bind(user, item, afterId));
      statements.push(afterId
        ? session.prepare(`SELECT body FROM comments WHERE user_id=? AND item_id=?
            AND (created_at > (SELECT created_at FROM comments WHERE user_id=? AND item_id=? AND id=?)
              OR (created_at = (SELECT created_at FROM comments WHERE user_id=? AND item_id=? AND id=?)
                AND (revision > (SELECT revision FROM comments WHERE user_id=? AND item_id=? AND id=?)
                  OR (revision = (SELECT revision FROM comments WHERE user_id=? AND item_id=? AND id=?) AND id > ?))))
            ORDER BY created_at, revision, id LIMIT ?`)
          .bind(user, item, user, item, afterId, user, item, afterId,
            user, item, afterId, user, item, afterId, afterId, limit)
        : session.prepare('SELECT body FROM comments WHERE user_id=? AND item_id=? ORDER BY created_at, revision, id LIMIT ?').bind(user, item, limit));
      const results = await scopedRead(session, statements);
      if (!results[0].length) fail('not_found', 'Item does not exist.', 404);
      if (afterId && results[1].length === 0) fail('not_found', 'Comment does not exist.', 404);
      return bodies<ItemComment>(results[afterId ? 2 : 1]);
    },
    async perspectives() {
      const session = primary();
      const [rows] = await scopedRead(session, [perspectiveStatement(session)]);
      return perspectiveBodies(rows);
    },
    async tags() {
      const session = primary();
      const [head, tags, links] = await scopedRead(session, [
        headStatement(session), boundedBodies(session, 'tags', user), assignmentStatement(session),
      ]);
      return { revision: requiredHead(head).revision, tags: snapshotBodies<Tag>(tags), assignments: checkedAssignments(links) };
    },
    async snapshot(commentItems, undoTarget) {
      const session = primary();
      const [head, items, comments, tags, assignments, perspectives, versions, undone] = await scopedRead(session, [
        headStatement(session),
        boundedBodies(session, 'items', user),
        boundedBodies(session, 'comments', user, commentItems),
        boundedBodies(session, 'tags', user),
        assignmentStatement(session),
        perspectiveStatement(session),
        session.prepare('SELECT entity, entity_key FROM item_versions WHERE user_id=? AND revision=?')
          .bind(user, undoTarget?.revision ?? 0),
        session.prepare('SELECT 1 FROM operation_receipts WHERE user_id=? AND undo_of=?')
          .bind(user, undoTarget?.operation_id ?? ''),
      ]);
      return {
        head: requiredHead(head),
        snapshot: {
          items: snapshotBodies<Item>(items),
          comments: snapshotBodies<ItemComment>(comments),
          tags: snapshotBodies<Tag>(tags),
          assignments: checkedAssignments(assignments),
          perspectives: perspectiveBodies(perspectives),
        },
        targetVersions: versions.map(row => row.entity + ':' + row.entity_key),
        alreadyUndone: undone.length > 0,
      };
    },
    async receipt(operation) {
      const session = primary();
      const [rows] = await scopedRead<ReceiptRow>(session, [
        session.prepare('SELECT * FROM operation_receipts WHERE user_id=? AND operation_id=?').bind(user, operation),
      ]);
      return rows.length ? decodeReceipt(rows[0]) : null;
    },
    async hasImportedOperation(operation) {
      const session = primary();
      const [rows] = await scopedRead(session, [
        session.prepare('SELECT 1 FROM imported_operation_ids WHERE user_id=? AND operation_id=?').bind(user, operation),
      ]);
      return rows.length !== 0;
    },
    async history(after, through, limit, cutoff) {
      const session = primary();
      const [head, oldest, rows, versions] = await scopedRead(session, [
        headStatement(session),
        session.prepare(`SELECT MIN(r.revision) AS revision FROM operation_receipts r
          JOIN item_head h ON h.user_id=r.user_id WHERE r.user_id=? AND r.revision>h.revision-5000
          AND (r.revision>h.revision-100 OR r.committed_at>=?)`).bind(user, cutoff),
        session.prepare(`SELECT * FROM operation_receipts WHERE user_id=? AND revision>? AND revision<=
          COALESCE(?, (SELECT revision FROM item_head WHERE user_id=?)) ORDER BY revision LIMIT ?`)
          .bind(user, after, through, user, limit),
        session.prepare(`SELECT revision, entity, entity_key FROM item_versions WHERE user_id=? AND revision IN (
          SELECT revision FROM operation_receipts WHERE user_id=? AND revision>? AND revision<=
            COALESCE(?, (SELECT revision FROM item_head WHERE user_id=?)) ORDER BY revision LIMIT ?
        ) ORDER BY revision, entity, entity_key`)
          .bind(user, user, after, through, user, limit),
      ]);
      const targetVersions = new Map<number, string[]>();
      for (const row of versions as { revision: number; entity: string; entity_key: string }[]) {
        const keys = targetVersions.get(row.revision) ?? [];
        keys.push(row.entity + ':' + row.entity_key);
        targetVersions.set(row.revision, keys);
      }
      return {
        head: requiredHead(head), oldest: oldest[0].revision as number | null,
        changes: (rows as ReceiptRow[]).map(row => decodeReceipt(row).receipt),
        targetVersions,
      };
    },
    async commit({ expected, stored }: ItemCommit) {
      const session = primary();
      const { receipt, payload } = stored;
      const revision = receipt.revision;
      const guard = session.prepare(`INSERT INTO operation_receipts
        (user_id,operation_id,revision,canonical_payload,actor_id,actor_kind,committed_at,undo_of,delta)
        VALUES (?,?,COALESCE((SELECT h.revision+1 FROM item_head h CROSS JOIN item_credentials a
          LEFT JOIN migration_fences f ON f.user_id=h.user_id AND f.epoch=h.epoch
          WHERE h.user_id=? AND h.revision=? AND h.epoch=? AND a.issuer=? AND a.subject=? AND a.channel=?
            AND a.version=? AND a.actor_id=? AND a.actor_kind=? AND a.enabled=1 AND a.can_write=1
            AND unixepoch() < ? AND (f.epoch IS NULL OR f.released_at IS NOT NULL)
            AND COALESCE(f.generation,0)=?), -1),?,?,?,?,?,?)`)
        .bind(user, receipt.operation_id, user, expected.revision, expected.epoch, issuer, subject, channel, version,
          actor.id, actor.kind, expires, expected.fence_generation,
          payload, actor.id, actor.kind, receipt.committed_at, receipt.undo_of, JSON.stringify(receipt.changes));
      const changes = receipt.changes;
      const writes = changes.map(change => itemStatement(session, user, change));
      if (changes.length) {
        const keys = changes.map(change => [change.table, itemDeltaKey(change)]);
        writes.push(session.prepare(`INSERT INTO item_versions (user_id,entity,entity_key,revision)
          SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),? FROM json_each(?) WHERE true
          ON CONFLICT(user_id,entity,entity_key) DO UPDATE SET revision=excluded.revision`)
          .bind(user, revision, JSON.stringify(keys)));
      }
      await session.batch([
        guard, ...writes,
        session.prepare('UPDATE item_head SET revision=? WHERE user_id=?').bind(revision, user),
        session.prepare('INSERT INTO item_outbox (user_id,revision,epoch) VALUES (?,?,?)').bind(user, revision, expected.epoch),
      ]);
    },
  };
}
