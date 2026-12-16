import { createHash } from 'node:crypto';
import { canonical } from '../lib/domain/core.ts';
import { readExportSnapshot, transferDigest } from '../lib/adapters/postgres/transfer.ts';

export const operationalColumns = {
  'state.mcp_subscriptions': ['user_id', 'connection_id', 'expires_at', 'resource'],
  'state.webhook_subscriptions': ['user_id', 'id', 'state', 'generation', 'expires_at', 'connection_id', 'event_name'],
  'state.webhook_batches': ['user_id', 'id', 'operation_id', 'revision', 'size', 'cursor', 'enqueue_state'],
  'state.webhook_deliveries': ['user_id', 'id', 'batch_id', 'position', 'subscription_id', 'subscription_generation', 'state', 'attempts'],
};

export const operationalSchema = {
  'state.mcp_subscriptions': operationalColumns['state.mcp_subscriptions'],
  'state.webhook_subscriptions': [...operationalColumns['state.webhook_subscriptions'], 'issuer', 'subject', 'client_id',
    'canonical_arguments', 'url', 'secret_key_id', 'secret_ciphertext', 'secret_digest', 'previous_key_id',
    'previous_ciphertext', 'previous_until', 'proof_expires_at', 'created_at', 'updated_at'],
  'state.webhook_batches': [...operationalColumns['state.webhook_batches'], 'created_at'],
  'state.webhook_deliveries': [...operationalColumns['state.webhook_deliveries'], 'body', 'last_error', 'created_at', 'updated_at'],
};

export function operationalInventorySeal(tables) {
  return Object.fromEntries(Object.entries(tables).map(([table, entries]) =>
    [table, { count: entries.length, sha256: createHash('sha256').update(canonical(entries.map(canonical).sort())).digest('hex') }]));
}

const instantText = value => new Date(value).toISOString();

export async function captureLegacyMigrationSource(pool, { verify } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await verify?.(client);
    const transfer = await readExportSnapshot(client);
    const sourceSha256 = transferDigest(transfer);
    const census = await client.query(`SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
      WHERE table_schema IN ('state','identity') AND table_type='BASE TABLE' ORDER BY name`);
    const columnsByTable = await client.query(`SELECT table_schema || '.' || table_name AS name, column_name
      FROM information_schema.columns WHERE table_schema || '.' || table_name=ANY($1) ORDER BY name,column_name`, [Object.keys(operationalSchema)]);
    const schema = Object.fromEntries(Object.keys(operationalSchema).map(table => [table,
      columnsByTable.rows.filter(row => row.name === table).map(row => row.column_name)]));
    const tables = {};
    for (const [table, columns] of Object.entries(operationalColumns)) {
      tables[table] = (await client.query('SELECT ' + columns.join(',') + ' FROM ' + table
        + ' ORDER BY user_id,' + columns[1] + (table === 'state.mcp_subscriptions' ? ',resource' : ''))).rows;
    }
    const at = (await client.query('SELECT transaction_timestamp() AS at')).rows[0].at;
    await client.query('COMMIT');
    const normalized = JSON.parse(JSON.stringify(tables));
    return {
      transfer,
      manifest: { version: 1, sha256: sourceSha256, counts: Object.fromEntries(Object.entries(transfer.tables).map(([key, rows]) => [key, rows.length])) },
      inventory: { version: 1, sourceSha256, at: instantText(at), census: census.rows.map(row => row.name),
        tables: normalized, schema, seal: operationalInventorySeal(normalized) },
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
