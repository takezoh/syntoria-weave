import { open } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

class RestartSnapshot extends Error {}

export function createMcpItemReader(endpoint, credential, send = fetch) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/mcp')
    throw new Error('An HTTPS /mcp endpoint is required.');
  let authentication;
  if (typeof credential === 'string' && credential) authentication = { authorization: 'Bearer ' + credential };
  else if (typeof credential?.clientId === 'string' && /^[0-9a-f]{32}\.access$/u.test(credential.clientId)
      && typeof credential.clientSecret === 'string' && /^[\x21-\x7e]{1,512}$/u.test(credential.clientSecret)) {
    authentication = {
      'cf-access-client-id': credential.clientId,
      'cf-access-client-secret': credential.clientSecret,
    };
  } else throw new Error('An Access credential is required.');
  return async (name, args) => {
    const response = await send(url, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000),
      headers: { ...authentication, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    if (!response.ok) throw new Error('MCP HTTP ' + response.status);
    const reply = await response.json();
    if (reply.result?.isError) {
      const code = reply.result.structuredContent?.error?.code;
      if (code === 'cursor_reset_required' || code === 'revision_conflict') throw new RestartSnapshot();
      throw new Error('MCP tool execution failed.');
    }
    if (reply.id !== 1 || !reply.result?.structuredContent) throw new Error('Invalid MCP reply.');
    return reply.result.structuredContent;
  };
}

export function createItemBotStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS item_checkpoint (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), endpoint TEXT NOT NULL,
      store_scope TEXT NOT NULL, revision INTEGER NOT NULL, cursor TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS observed_items (
      id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
    );
  `);
  const save = db.prepare('INSERT INTO observed_items (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body');
  function commit(prior, result, apply) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT endpoint, store_scope, revision, cursor FROM item_checkpoint').get() ?? null;
      if (JSON.stringify(prior) !== JSON.stringify(current)) throw new Error('Bot checkpoint changed concurrently.');
      apply();
      db.prepare(`INSERT INTO item_checkpoint VALUES (1, ?, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE
        SET revision=excluded.revision, cursor=excluded.cursor`).run(result.endpoint, result.store_scope, result.revision, result.cursor);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const put = item => save.run(item.id, JSON.stringify(item));
  return {
    checkpoint: () => db.prepare('SELECT endpoint, store_scope, revision, cursor FROM item_checkpoint').get() ?? null,
    snapshot(prior, next, rows) {
      commit(prior, next, () => {
        db.exec('DELETE FROM observed_items');
        for (const item of rows) put(item);
      });
    },
    page(prior, next, changes) {
      commit(prior, next, () => {
        const remove = db.prepare('DELETE FROM observed_items WHERE id=?');
        for (const receipt of changes) for (const delta of receipt.changes) {
          if (delta.table !== 'items') continue;
          if (delta.after) put(delta.after);
          else remove.run(delta.before.id);
        }
      });
    },
  };
}

function requirePage(page) {
  if (!page || typeof page.change_cursor !== 'string' || typeof page.store_scope !== 'string'
      || !Number.isSafeInteger(page.revision) || !Array.isArray(page.items) || !(page.next_id === null || typeof page.next_id === 'string'))
    throw new Error('Invalid snapshot page.');
  return page;
}

async function snapshot(store, invoke, endpoint, prior) {
  const first = requirePage(await invoke('list_items', {}));
  if (prior && prior.store_scope !== first.store_scope) throw new Error('The checkpoint belongs to a different Item store.');
  const items = new Map();
  let page = first;
  for (;;) {
    for (const item of page.items) {
      if (!item || typeof item.id !== 'string' || items.has(item.id)) throw new Error('Invalid or repeated Item.');
      items.set(item.id, item);
    }
    if (page.next_id === null) break;
    page = requirePage(await invoke('list_items', { after_id: page.next_id, snapshot_cursor: first.change_cursor }));
    if (page.change_cursor !== first.change_cursor || page.store_scope !== first.store_scope)
      throw new RestartSnapshot();
  }
  const next = { endpoint, store_scope: first.store_scope, revision: first.revision, cursor: first.change_cursor };
  store.snapshot(prior, next, items.values());
  return next;
}

export async function syncItemBot(store, invoke, endpoint) {
  let head = store.checkpoint();
  if (head && head.endpoint !== endpoint) throw new Error('The checkpoint belongs to another endpoint.');
  for (let retry = 0; retry < 3; retry += 1) {
    try {
      if (!head || retry) head = await snapshot(store, invoke, endpoint, head);
      for (;;) {
        const page = await invoke('get_changes', { cursor: head.cursor });
        if (!page || !Array.isArray(page.changes) || typeof page.next_cursor !== 'string'
            || typeof page.has_more !== 'boolean' || !Number.isSafeInteger(page.through_revision))
          throw new Error('Invalid change page.');
        let revision = head.revision;
        for (const change of page.changes) {
          if (change.revision !== revision + 1 || !Array.isArray(change.changes))
            throw new RestartSnapshot();
          revision = change.revision;
        }
        if ((page.has_more && revision === head.revision)
            || (page.has_more ? revision >= page.through_revision : revision !== page.through_revision))
          throw new RestartSnapshot();
        if (revision !== head.revision || page.next_cursor !== head.cursor) {
          const next = { ...head, revision, cursor: page.next_cursor };
          store.page(head, next, page.changes);
          head = next;
        }
        if (!page.has_more) return head.revision;
      }
    } catch (error) {
      if (!(error instanceof RestartSnapshot)) throw error;
    }
  }
  throw new Error('The snapshot changed repeatedly. The last durable checkpoint was retained.');
}

async function run([endpoint, path, ...extra]) {
  if (!endpoint || !path || extra.length) throw new Error('Expected HTTPS MCP endpoint and private SQLite path.');
  const { WEAVE_ACCESS_TOKEN: bearer, WEAVE_ACCESS_SERVICE_CLIENT_ID: clientId,
    WEAVE_ACCESS_SERVICE_CLIENT_SECRET: clientSecret } = process.env;
  const service = clientId !== undefined || clientSecret !== undefined;
  if (bearer !== undefined && service) throw new Error('Configure one Access credential.');
  const invoke = createMcpItemReader(endpoint, service ? { clientId, clientSecret } : bearer);
  try {
    const file = await open(path, 'wx', 0o600);
    await file.close();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const db = new DatabaseSync(path);
  try {
    const revision = await syncItemBot(createItemBotStore(db), invoke, endpoint);
    console.log(JSON.stringify({ status: 'ok', revision }));
  } finally {
    db.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await run(process.argv.slice(2)).catch(() => {
    console.error(JSON.stringify({ code: 'item_bot_sync_failed' }));
    process.exitCode = 1;
  });
}
