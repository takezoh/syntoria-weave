import type {
  ItemAdmission, ItemCommit, ItemHead, StoredItemReceipt, UserItemStore,
} from '../../application/item-ports';
import { itemDeltaKey } from '../../data/model/item-history';
import type { Collaboration, Item, ItemDelta, ItemPerspective, ItemReceipt, ItemTagAssignment, ItemThreadPost, Tag } from '../../data/types';
import { MAX_ITEM_COLLECTION_BYTES, MAX_ITEM_ROWS } from '../../domain/item-budget';
import { fail } from '../../domain/core';

type AdmissionRow = {
  user_id: string;
  version: number;
  can_write: number;
  actor_id: string;
  actor_kind: ItemAdmission['actor']['kind'];
};
type BodyRow = { body: string };
type ReceiptRow = {
  operation_id: string;
  revision: number;
  actor_id: string;
  actor_kind: ItemReceipt['actor']['kind'];
  committed_at: string;
  undo_of: string | null;
  legacy_undo_of: string | null;
  delta: string;
  canonical_payload: string;
};

const admissionQuery = `SELECT user_id, version, can_write, actor_id, actor_kind FROM admissions
  WHERE issuer=? AND subject=? AND channel=? AND enabled=1`;

export async function readItemAdmission(
  db: D1Database, issuer: string, subject: string, channel: ItemAdmission['channel'],
): Promise<ItemAdmission | null> {
  const row = await db.withSession('first-primary').prepare(admissionQuery).bind(issuer, subject, channel).first<AdmissionRow>();
  if (!row) return null;
  return {
    issuer, subject, channel, user: row.user_id, version: row.version, canWrite: row.can_write === 1,
    actor: { id: row.actor_id, kind: row.actor_kind },
  };
}

function decodeReceipt(row: ReceiptRow): StoredItemReceipt {
  return {
    payload: row.canonical_payload,
    receipt: {
      operation_id: row.operation_id, revision: row.revision, actor: { id: row.actor_id, kind: row.actor_kind },
      committed_at: row.committed_at, undo_of: row.undo_of,
      ...(row.legacy_undo_of === null ? {} : { legacy_undo_of: row.legacy_undo_of }), changes: JSON.parse(row.delta),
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

function boundedBodies(session: D1DatabaseSession, table: 'items' | 'thread_posts' | 'tags' | 'perspectives',
  user: string, postItem?: string) {
  const where = table === 'thread_posts' ? 'user_id=? AND item_id=?' : 'user_id=?';
  return session.prepare(`SELECT CASE WHEN SUM(length(CAST(body AS BLOB))) OVER () <= ? THEN body END AS body
    FROM (SELECT id,body FROM ${table} WHERE ${where} ORDER BY id LIMIT ?) ORDER BY id`)
    .bind(MAX_ITEM_COLLECTION_BYTES, user, ...(table === 'thread_posts' ? [postItem ?? ''] : []), MAX_ITEM_ROWS + 1);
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
  if (change.table === 'posts') {
    const row = change.after;
    if (!row) return db.prepare('DELETE FROM thread_posts WHERE user_id=? AND item_id=? AND id=?')
      .bind(user, change.before!.item_id, change.before!.id);
    return db.prepare(`INSERT INTO thread_posts (user_id,item_id,id,reply_to,revision,body) VALUES (?,?,?,?,?,?)
      ON CONFLICT(user_id,item_id,id) DO UPDATE SET reply_to=excluded.reply_to, revision=excluded.revision, body=excluded.body`)
      .bind(user, row.item_id, row.id, row.reply_to, row.revision, JSON.stringify(row));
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
  return db.prepare(`INSERT INTO perspectives (user_id,id,revision,body) VALUES (?,?,?,?)
    ON CONFLICT(user_id,id) DO UPDATE SET revision=excluded.revision, body=excluded.body`)
    .bind(user, row.definition.id, row.definition.revision, JSON.stringify(row));
}

export function bindItemStore(db: D1Database, admission: ItemAdmission, expires: number): UserItemStore {
  const { issuer, subject, channel, user, version, canWrite, actor } = admission;
  const primary = () => db.withSession('first-primary');
  const headStatement = (session: D1DatabaseSession) =>
    session.prepare(`SELECT h.revision, h.epoch, EXISTS(
      SELECT 1 FROM migration_fences f WHERE f.user_id=h.user_id AND f.epoch=h.epoch AND f.released_at IS NULL
    ) AS write_fenced FROM user_heads h WHERE h.user_id=?`).bind(user);
  const perspectiveStatement = (session: D1DatabaseSession) =>
    boundedBodies(session, 'perspectives', user);

  async function scopedRead<T = Record<string, unknown>>(session: D1DatabaseSession, statements: D1PreparedStatement[]) {
    const gate = session.prepare(`SELECT 1 AS admitted FROM admissions
      WHERE issuer=? AND subject=? AND channel=? AND user_id=? AND version=? AND actor_id=?
      AND actor_kind=? AND can_write=? AND enabled=1 AND unixepoch() < ?`)
      .bind(issuer, subject, channel, user, version, actor.id, actor.kind, Number(canWrite), expires);
    const [admitted, ...results] = await session.batch<T>([gate, ...statements]);
    if (!admitted.results.length) fail('forbidden', 'Admission has changed.', 403);
    return results.map(result => result.results);
  }

  function requiredHead(rows: readonly unknown[]) {
    const head = rows[0] as ItemHead | undefined;
    if (!head) fail('unavailable', 'User state is unavailable.', 503);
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
    async thread(item, after, limit) {
      const session = primary();
      const [existing, rows, legacy] = await scopedRead(session, [
        session.prepare('SELECT 1 FROM items WHERE user_id=? AND id=?').bind(user, item),
        session.prepare('SELECT body FROM thread_posts WHERE user_id=? AND item_id=? AND id>? ORDER BY id LIMIT ?')
          .bind(user, item, after, limit),
        session.prepare(`SELECT r.body FROM legacy_collaboration_links l JOIN legacy_records r
          ON r.user_id=l.user_id AND r.source_table='state.collaborations' AND r.source_key=l.collaboration_id
          WHERE l.user_id=? AND l.legacy_item_id=? ORDER BY l.collaboration_id LIMIT 4`).bind(user, item),
      ]);
      if (!existing.length) fail('not_found', 'Item does not exist.', 404);
      return {
        posts: bodies<ItemThreadPost>(rows),
        legacy_collaborations: bodies<{ body: string }>(legacy).map(row => JSON.parse(row.body) as Collaboration),
      };
    },
    async perspectives() {
      const session = primary();
      const [rows] = await scopedRead(session, [perspectiveStatement(session)]);
      return snapshotBodies<ItemPerspective>(rows);
    },
    async snapshot(postItem, undoTarget, legacyUndoOf) {
      const session = primary();
      const [head, items, posts, tags, assignments, perspectives, versions, undone] = await scopedRead(session, [
        headStatement(session),
        boundedBodies(session, 'items', user),
        boundedBodies(session, 'thread_posts', user, postItem),
        boundedBodies(session, 'tags', user),
        session.prepare('SELECT item_id, tag_id, revision FROM tag_assignments WHERE user_id=? ORDER BY item_id, tag_id LIMIT ?').bind(user, MAX_ITEM_ROWS + 1),
        perspectiveStatement(session),
        session.prepare('SELECT entity, entity_key FROM item_versions WHERE user_id=? AND revision=?')
          .bind(user, undoTarget?.revision ?? 0),
        session.prepare('SELECT 1 FROM operation_receipts WHERE user_id=? AND (undo_of=? OR legacy_undo_of=?)')
          .bind(user, undoTarget?.operation_id ?? '', legacyUndoOf ?? ''),
      ]);
      if (assignments.length > MAX_ITEM_ROWS) fail('state_too_large', 'Too many tag assignments to validate the graph.', 503);
      return {
        head: requiredHead(head),
        snapshot: {
          items: snapshotBodies<Item>(items),
          posts: snapshotBodies<ItemThreadPost>(posts),
          tags: snapshotBodies<Tag>(tags),
          assignments: assignments as ItemTagAssignment[],
          perspectives: snapshotBodies<ItemPerspective>(perspectives),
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
    async legacyUndo(operation) {
      const session = primary();
      const [rows] = await scopedRead<{ disposition: string; body: string | null }>(session, [
        session.prepare('SELECT disposition, body FROM legacy_undo_candidates WHERE user_id=? AND operation_id=?').bind(user, operation),
      ]);
      return rows.length ? { disposition: rows[0].disposition, plan: rows[0].body === null ? null : JSON.parse(rows[0].body) } : null;
    },
    async legacyCollaboration(id, beforeRevision, limit) {
      const session = primary();
      const [record, history] = await scopedRead(session, [
        session.prepare(`SELECT body FROM legacy_records WHERE user_id=? AND source_table='state.collaborations' AND source_key=?`)
          .bind(user, id),
        session.prepare(`SELECT body FROM legacy_records WHERE user_id=? AND source_table='state.collaboration_history'
          AND json_extract(body, '$.collaboration_id')=? AND CAST(json_extract(body, '$.revision') AS INTEGER) < ?
          ORDER BY CAST(json_extract(body, '$.revision') AS INTEGER) DESC LIMIT ?`)
          .bind(user, id, beforeRevision ?? Number.MAX_SAFE_INTEGER, limit),
      ]);
      if (!record.length) return null;
      return {
        record: JSON.parse(bodies<{ body: string }>(record)[0].body) as Collaboration,
        history: bodies<{ operation_id: string; revision: string; command: string; actor: string; body: string }>(history).map(row => ({
          operation_id: row.operation_id, revision: Number(row.revision), command: row.command,
          actor: JSON.parse(row.actor), record: JSON.parse(row.body),
        })),
      };
    },
    async legacyLink(item, blockingOnly) {
      const session = primary();
      const [rows] = await scopedRead(session, [
        session.prepare(`SELECT 1 FROM legacy_collaboration_links WHERE user_id=? AND legacy_item_id=?
          AND (?=0 OR blocks_conversion=1) LIMIT 1`).bind(user, item, Number(blockingOnly)),
      ]);
      return rows.length > 0;
    },
    async legacyReceipt(operation) {
      const session = primary();
      const [rows] = await scopedRead<BodyRow>(session, [
        session.prepare(`SELECT body FROM legacy_records WHERE user_id=? AND source_key=?
          AND source_table IN ('state.operations','state.collaboration_history') ORDER BY source_table DESC LIMIT 1`).bind(user, operation),
      ]);
      if (!rows.length) return null;
      const row = JSON.parse(rows[0].body);
      return { payload: row.canonical_payload, result: JSON.parse(row.result) };
    },
    async history(after, through, limit, cutoff) {
      const session = primary();
      const [head, oldest, rows] = await scopedRead(session, [
        headStatement(session),
        session.prepare(`SELECT MIN(r.revision) AS revision FROM operation_receipts r
          JOIN user_heads h ON h.user_id=r.user_id WHERE r.user_id=? AND r.revision>h.revision-5000
          AND (r.revision>h.revision-100 OR r.committed_at>=?)`).bind(user, cutoff),
        session.prepare(`SELECT * FROM operation_receipts WHERE user_id=? AND revision>? AND revision<=
          COALESCE(?, (SELECT revision FROM user_heads WHERE user_id=?)) ORDER BY revision LIMIT ?`)
          .bind(user, after, through, user, limit),
      ]);
      return {
        head: requiredHead(head), oldest: oldest[0].revision as number | null,
        changes: (rows as ReceiptRow[]).map(row => decodeReceipt(row).receipt),
      };
    },
    async commit({ expected, stored }: ItemCommit) {
      const session = primary();
      const { receipt, payload } = stored;
      const revision = receipt.revision;
      const guard = session.prepare(`INSERT INTO operation_receipts
        (user_id,operation_id,revision,canonical_payload,actor_id,actor_kind,committed_at,undo_of,delta,legacy_undo_of)
        VALUES (?,?,COALESCE((SELECT h.revision+1 FROM user_heads h JOIN admissions a ON a.user_id=h.user_id
          WHERE h.user_id=? AND h.revision=? AND h.epoch=? AND a.issuer=? AND a.subject=? AND a.channel=?
            AND a.version=? AND a.actor_id=? AND a.actor_kind=? AND a.enabled=1 AND a.can_write=1
            AND unixepoch() < ? AND NOT EXISTS(
              SELECT 1 FROM migration_fences f WHERE f.user_id=h.user_id AND f.epoch=h.epoch AND f.released_at IS NULL
            )), -1),?,?,?,?,?,?,?)`)
        .bind(user, receipt.operation_id, user, expected.revision, expected.epoch, issuer, subject, channel, version,
          actor.id, actor.kind, expires, payload, actor.id, actor.kind, receipt.committed_at, receipt.undo_of, JSON.stringify(receipt.changes), receipt.legacy_undo_of ?? null);
      const changes = receipt.changes;
      const writes = changes.map(change => itemStatement(session, user, change));
      if (changes.length) {
        const placeholders = changes.map(() => '(?,?,?,?)').join(',');
        writes.push(session.prepare(`INSERT INTO item_versions (user_id,entity,entity_key,revision) VALUES ${placeholders}
          ON CONFLICT(user_id,entity,entity_key) DO UPDATE SET revision=excluded.revision`)
          .bind(...changes.flatMap(change => [user, change.table, itemDeltaKey(change), revision])));
      }
      await session.batch([
        guard, ...writes,
        session.prepare('UPDATE user_heads SET revision=? WHERE user_id=?').bind(revision, user),
        session.prepare('INSERT INTO item_outbox (user_id,revision,epoch) VALUES (?,?,?)').bind(user, revision, expected.epoch),
      ]);
    },
  };
}
