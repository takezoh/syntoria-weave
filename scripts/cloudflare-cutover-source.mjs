import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { checkServerIdentity } from 'node:tls';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { readMigrationSource } from '../lib/adapters/postgres/migrations.ts';
import { transferColumns } from '../lib/adapters/postgres/transfer.ts';
import { captureLegacyMigrationSource, operationalSchema } from './legacy-operational-inventory.mjs';

const require = createRequire(import.meta.url);
const scramPlus = 'SCRAM-SHA-256-PLUS';
const migrationDir = fileURLToPath(new URL('../db/postgres/migrations/', import.meta.url));

export function cutoverConnection(plan, input) {
  try {
    const url = new URL(input);
    const host = url.hostname.replace(/^\[|\]$/gu, ''), port = Number(url.port || 5432);
    const database = decodeURIComponent(url.pathname.slice(1));
    const user = decodeURIComponent(url.username), password = decodeURIComponent(url.password);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hash || !/^\/[^/]+$/u.test(url.pathname)
      || !user || !password || [user, password, database].some(value => value.includes('\0'))
      || host !== plan.source.host || port !== plan.source.port || database !== plan.source.database
      || url.searchParams.get('channel_binding') !== 'require') throw new Error();
    const options = { channel_binding: ['require'], sslmode: ['require', 'verify-ca', 'verify-full'],
      sslnegotiation: ['postgres', 'direct'] };
    for (const [name, value] of url.searchParams) {
      if (!Object.hasOwn(options, name) || !options[name].includes(value) || url.searchParams.getAll(name).length !== 1)
        throw new Error();
    }
    return { host, port, database, user, password, ssl: { rejectUnauthorized: true,
      checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert) },
    sslnegotiation: url.searchParams.get('sslnegotiation') ?? 'postgres',
    enableChannelBinding: true, client_encoding: 'UTF8', application_name: 'item-cutover', connectionTimeoutMillis: 3000 };
  } catch { throw new Error('source_connection_mismatch'); }
}

// pg 8.23.1 verifies the server signature before clearing the SASL session.
// Require SCRAM-PLUS even when the server offers a password fallback.
export class RequiredBindingClient extends pg.Client {
  #verified = false;
  #rejected = false;

  #rejectBinding() {
    if (this.#rejected) return;
    this.#rejected = true;
    this.connection.stream.destroy(new Error('source_channel_binding_unavailable'));
  }

  _handleAuthCleartextPassword() { this.#rejectBinding(); }
  _handleAuthMD5Password() { this.#rejectBinding(); }

  _handleAuthSASL(message) {
    const stream = this.connection.stream;
    if (this.#rejected || !stream.encrypted || !stream.authorized || !message.mechanisms.includes(scramPlus))
      return this.#rejectBinding();
    return super._handleAuthSASL({ ...message, mechanisms: [scramPlus] });
  }

  _handleAuthSASLContinue(message) {
    if (this.#rejected || this.saslSession?.mechanism !== scramPlus) return this.#rejectBinding();
    return super._handleAuthSASLContinue(message);
  }

  _handleAuthSASLFinal(message) {
    if (this.#rejected || this.saslSession?.mechanism !== scramPlus) return this.#rejectBinding();
    super._handleAuthSASLFinal(message);
    this.#verified = this.saslSession === null;
  }

  _handleReadyForQuery(message) {
    if (this.#rejected || !this.#verified) return this.#rejectBinding();
    return super._handleReadyForQuery(message);
  }
}

async function expectedJournal() {
  const files = await readdir(migrationDir);
  const entries = await Promise.all(files.filter(name => /^\d+_[a-z_]+\.sql$/u.test(name)).map(async name => {
    const { hash } = await readMigrationSource(migrationDir, name, files);
    return [name, hash];
  }));
  return new Map(entries);
}

export async function captureCutoverSnapshot(pool, source) {
  const journal = await expectedJournal();
  return captureLegacyMigrationSource(pool, {
    async verify(client) {
      await client.query(`SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='750ms';
        SET LOCAL idle_in_transaction_session_timeout='8s'; SET LOCAL row_security=off; SET LOCAL search_path=pg_catalog,pg_temp`);
      const { rows: [context] } = await client.query(`SELECT current_database() AS database,
        current_setting('transaction_read_only')='on' AND current_setting('transaction_isolation')='repeatable read'
        AND current_setting('server_encoding')='UTF8' AS safe`);
      if (context.database !== source.database) throw new Error('source_connection_mismatch');
      if (!context.safe) throw new Error('source_snapshot_requirements');
      const wanted = { ...transferColumns, ...operationalSchema, 'public.schema_migrations': ['version', 'checksum', 'applied_at'] };
      const runtimeOnly = ['identity.sessions', 'identity.login_attempts'];
      const { rows } = await client.query(`SELECT n.nspname||'.'||c.relname AS name, c.relkind, c.relispartition,
        EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=c.oid OR inhparent=c.oid) AS inherited,
        has_schema_privilege(n.oid,'USAGE') AND has_table_privilege(c.oid,'SELECT') AS readable,
        row_security_active(c.oid) AS filtered,
        CASE WHEN n.nspname||'.'||c.relname=ANY($1::text[]) THEN pg_total_relation_size(c.oid) ELSE 0 END AS bytes,
        ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid=c.oid AND attnum>0 AND NOT attisdropped) AS columns
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE (n.nspname IN ('state','identity') AND c.relkind IN ('r','p','f','v','m'))
        OR (n.nspname='public' AND c.relname='schema_migrations')`, [Object.keys(wanted)]);
      if (rows.length !== Object.keys(wanted).length + runtimeOnly.length) throw new Error('source_schema_mismatch');
      const bytes = rows.reduce((sum, row) => sum + Number(row.bytes), 0);
      if (!Number.isSafeInteger(bytes) || bytes > 64 * 1024 * 1024) throw new Error('source_size_guard');
      for (const row of rows) {
        if (row.relkind !== 'r' || row.relispartition || row.inherited) throw new Error('source_schema_mismatch');
        if (runtimeOnly.includes(row.name)) continue;
        if (!Object.hasOwn(wanted, row.name) || [...row.columns].sort().join(',') !== [...wanted[row.name]].sort().join(','))
          throw new Error('source_schema_mismatch');
        if (!row.readable || row.filtered) throw new Error('source_visibility_unavailable');
      }
      const installed = await client.query('SELECT version,checksum FROM public.schema_migrations');
      for (const { version, checksum } of installed.rows) {
        if (journal.get(version) !== checksum) throw new Error('source_journal_mismatch');
        journal.delete(version);
      }
      journal.delete('0007_action_metadata_text.sql');
      if (journal.size) throw new Error('source_journal_mismatch');
    },
  });
}

export async function captureRemoteCutoverSource(plan, input) {
  if (require('pg/package.json').version !== '8.23.1') throw new Error('unverified_postgres_driver');
  const client = new RequiredBindingClient(cutoverConnection(plan, input));
  client.on('error', () => {});
  const timeout = setTimeout(() => client.connection.stream.destroy(new Error('source_snapshot_timeout')), 30_000);
  try {
    await client.connect();
    return await captureCutoverSnapshot({ connect: async () => ({ query: client.query.bind(client), release() {} }) }, plan.source);
  } finally {
    try { await client.end(); }
    finally { clearTimeout(timeout); }
  }
}
