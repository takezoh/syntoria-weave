import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const redriveSql = `UPDATE item_dead_letters SET requested_at=COALESCE(requested_at,?)
  WHERE epoch=? AND revision=? AND attempt=?
    AND EXISTS (SELECT 1 FROM item_head h WHERE h.user_id=item_dead_letters.user_id AND h.epoch=item_dead_letters.epoch)
    AND NOT EXISTS (SELECT 1 FROM migration_fences f WHERE f.user_id=item_dead_letters.user_id AND f.epoch=item_dead_letters.epoch AND f.released_at IS NULL)
  RETURNING requested_at, enqueued_at`;

export function requestRedrive(db, { epoch, revision, attempt }, now) {
  if (!epoch || !Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(attempt) || attempt < 0
      || attempt >= Number.MAX_SAFE_INTEGER) throw new Error('invalid_redrive_identity');
  const result = db.prepare(redriveSql).get(now, epoch, revision, attempt);
  if (!result) throw new Error('redrive_ineligible');
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [path, epoch, revision, attempt, ...extra] = process.argv.slice(2);
    if (!path || !epoch || !/^\d+$/u.test(revision) || !/^\d+$/u.test(attempt) || extra.length)
      throw new Error('expected_sqlite_path_epoch_revision_attempt');
    if (!statSync(path).isFile()) throw new Error('expected_existing_sqlite_file');
    const db = new DatabaseSync(path, { open: false });
    try {
      db.open();
      requestRedrive(db, { epoch, revision: Number(revision), attempt: Number(attempt) }, new Date().toISOString());
    } finally { if (db.isOpen) db.close(); }
    console.log(JSON.stringify({ status: 'redrive_requested' }));
  } catch {
    console.error(JSON.stringify({ code: 'redrive_request_failed' }));
    process.exitCode = 1;
  }
}
