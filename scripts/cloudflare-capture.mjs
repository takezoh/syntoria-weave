import { writeFile } from 'node:fs/promises';
import { createPool } from '../lib/adapters/postgres/pool.ts';
import { captureLegacyMigrationSource } from './legacy-operational-inventory.mjs';

const [path] = process.argv.slice(2);
let pool;
try {
  if (!path || process.argv.length !== 3 || process.env.LOCAL_DATABASE !== 'true' || !process.env.ADMIN_DATABASE_URL)
    throw new Error('expected_local_administrative_export');
  const url = new URL(process.env.ADMIN_DATABASE_URL);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('expected_loopback_postgres');
  pool = createPool(url.href, { local: true });
  const source = await captureLegacyMigrationSource(pool);
  await writeFile(path, JSON.stringify(source), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ status: 'captured' }));
} catch {
  console.error(JSON.stringify({ code: 'local_capture_failed' }));
  process.exitCode = 1;
} finally { await pool?.end(); }
