import { canonical } from '../lib/domain/values.ts';
import { applyD1Backup, readFencedD1Tables } from './cloudflare-transfer.mjs';

const credentialColumns = ['issuer', 'subject', 'channel', 'actor_id', 'actor_kind', 'version', 'enabled', 'can_write'];
const credentialsMatch = '((SELECT count(*) FROM item_credentials) = json_array_length(?) AND NOT EXISTS('
  + 'SELECT 1 FROM item_credentials c WHERE NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE '
  + credentialColumns.map(column => "c." + column + " = json_extract(j.value, '$." + column + "')").join(' AND ') + ')))';

function readHead(session, plan) {
  return session.prepare(`SELECT h.user_id AS owner_id, h.epoch, h.revision, f.generation, f.released_at, f.evidence_sha256
    FROM item_head h JOIN migration_fences f USING (user_id, epoch)
    WHERE h.user_id=? AND h.epoch=?`).bind(plan.owner_id, plan.epoch).first();
}

export function d1CutoverTarget(database, identity) {
  return {
    identity,
    load: (_plan, backup) => applyD1Backup(database, backup, { staged: true }),
    state: plan => readHead(database.withSession('first-primary'), plan),
    async read(plan) {
      const session = database.withSession('first-primary');
      const before = await readHead(session, plan);
      if (!before) throw new Error('target_head_mismatch');
      if (before.released_at !== null) throw new Error('target_not_fenced');
      const backup = await readFencedD1Tables(session);
      if (canonical(await readHead(session, plan)) !== canonical(before)) throw new Error('cutover_state_changed');
      return { backup, generation: before.generation };
    },
    async changeFence(plan, match, next) {
      const session = database.withSession('first-primary');
      const release = match.revision !== undefined;
      const credentials = release ? JSON.stringify(match.credentials) : null;
      const observed = await session.prepare(`UPDATE migration_fences
        SET released_at=?,evidence_sha256=?,generation=generation+1
        WHERE user_id=? AND epoch=? AND generation=? AND released_at IS ?
        AND EXISTS (SELECT 1 FROM item_head WHERE user_id=? AND epoch=?${release ? ' AND revision=?' : ''})
        ${release ? 'AND ' + credentialsMatch : ''}
        RETURNING generation,released_at,(SELECT revision FROM item_head) AS revision,
          EXISTS(SELECT 1 FROM operation_receipts WHERE user_id=? AND operation_id=?) AS receipt,
          EXISTS(SELECT 1 FROM operation_receipts WHERE user_id=?) AS business_writes`)
        .bind(next.released_at, next.evidence_sha256, plan.owner_id, plan.epoch, match.generation, match.released_at,
          plan.owner_id, plan.epoch, ...(release ? [match.revision, credentials, credentials] : []),
          plan.owner_id, match.operation_id ?? '', plan.owner_id).first();
      if (!observed) return null;
      const after = await readHead(session, plan);
      if (!after || after.generation !== observed.generation || after.released_at !== observed.released_at
        || after.revision !== observed.revision || after.evidence_sha256 !== next.evidence_sha256)
        throw new Error('cutover_fence_readback_mismatch');
      return { ...observed, receipt: Boolean(observed.receipt), business_writes: Boolean(observed.business_writes) };
    },
  };
}

export function cloudflareCutoverTarget(plan, token, send = fetch) {
  const scope = 'https://api.cloudflare.com/client/v4/accounts/' + plan.target.account_id;
  const db = '/d1/database/' + plan.target.database_id;
  const worker = '/workers/scripts/' + plan.target.worker;
  const deadline = AbortSignal.timeout(300_000);
  async function request(path, body) {
    const response = await send(scope + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([deadline, AbortSignal.timeout(20_000)]),
    });
    const data = await response.json();
    if (!response.ok || data.success !== true) throw new Error('cloudflare_cutover_request_failed');
    return data.result;
  }
  async function query(batch) {
    const results = await request(db + '/query', { batch });
    if (!Array.isArray(results) || results.length !== batch.length
      || results.some(row => row.success !== true || !Array.isArray(row.results))) throw new Error('d1_query_failed');
    return results;
  }
  const binding = { withSession: () => ({
    prepare(sql) {
      function wrap(params) {
        const statement = { sql, params };
        const all = async () => (await query([statement]))[0];
        return { statement, all, first: async () => (await all()).results[0] ?? null };
      }
      return { ...wrap([]), bind: (...params) => wrap(params) };
    },
    batch: statements => query(statements.map(row => row.statement)),
  }) };
  return d1CutoverTarget(binding, async (_plan, ingress) => {
    const [database, settings, current] = await Promise.all([
      request(db), request(worker + '/settings'), request(worker + '/deployments'),
    ]);
    const deployment = current.deployments?.[0]?.versions;
    const bindings = settings.bindings ?? [];
    const vars = Object.fromEntries(bindings.filter(row => row.type === 'plain_text').map(row => [row.name, row.text]));
    const { web_host, bot_host } = plan.target;
    if (!Array.isArray(deployment) || deployment.length !== 1 || deployment[0].percentage !== 100
      || !bindings.some(row => row.name === 'DATA' && row.type === 'd1' && row.id === plan.target.database_id)
      || vars.OWNER_ID !== plan.owner_id || vars.ACCESS_ISSUER !== plan.access_issuer
      || vars.WEB_AUDIENCE !== plan.web_audience || vars.MCP_AUDIENCE !== plan.mcp_audience
      || vars.APP_ORIGIN !== 'https://' + web_host || vars.MCP_ORIGIN !== 'https://' + bot_host)
      throw new Error('target_identity_mismatch');
    if (ingress) {
      const endpoint = worker + '/subdomain';
      const domainRecords = '/workers/domains/records?environment=production&per_page=50&service=' + plan.target.worker;
      const routeRecords = '/workers/services/' + plan.target.worker + '/environments/production/routes';
      const [subdomain, domains, routes] = await Promise.all([request(endpoint), request(domainRecords), request(routeRecords)]);
      if (subdomain.enabled !== false || subdomain.previews_enabled !== false || !Array.isArray(domains)
        || !Array.isArray(routes) || routes.length !== 0 || domains.some(row => row.enabled === false || row.previews_enabled === true
          || row.service !== plan.target.worker || row.environment !== 'production')
        || canonical(domains.map(row => row.hostname).sort()) !== canonical(ingress === 'attached' ? [web_host, bot_host].sort() : []))
        throw new Error('target_ingress_mismatch');
    }
    return { account_id: plan.target.account_id, database_id: database.uuid ?? database.id, database_name: database.name,
      worker: plan.target.worker, worker_version: deployment[0].version_id, web_host, bot_host };
  });
}
