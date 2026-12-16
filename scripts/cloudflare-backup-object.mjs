import { createHash } from 'node:crypto';
import { verifyBackup } from './cloudflare-transfer.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const digest = /^[0-9a-f]{64}$/u;

async function putOnce(bucket, key, text) {
  if (await bucket.put(key, text, { onlyIf: { etagDoesNotMatch: '*' } })) return;
  const prior = await bucket.get(key);
  if (!prior || await prior.text() !== text) throw new Error('backup_object_conflict');
}

export async function publishBackupObject(bucket, backup) {
  verifyBackup(backup);
  const payload = JSON.stringify(backup);
  const hash = sha256(payload);
  const prefix = 'logical/' + hash;
  await putOnce(bucket, prefix + '/backup.json', payload);
  await putOnce(bucket, prefix + '/complete.json', JSON.stringify({ version: 1, sha256: hash, bytes: Buffer.byteLength(payload) }));
  return hash;
}

export async function readBackupObject(bucket, hash) {
  if (!digest.test(hash)) throw new Error('invalid_backup_object_id');
  const prefix = 'logical/' + hash;
  const marker = await bucket.get(prefix + '/complete.json');
  if (!marker) throw new Error('backup_object_incomplete');
  const manifest = await marker.json();
  const object = await bucket.get(prefix + '/backup.json');
  if (!object || manifest.version !== 1 || manifest.sha256 !== hash || manifest.bytes !== object.size)
    throw new Error('backup_object_manifest_mismatch');
  const payload = await object.text();
  if (sha256(payload) !== hash) throw new Error('backup_object_digest_mismatch');
  const backup = JSON.parse(payload);
  verifyBackup(backup);
  return backup;
}
