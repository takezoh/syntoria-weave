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

function versionBindings(observed, expected) {
  const bindings = observed?.resources?.bindings;
  if (observed?.id !== expected || !Array.isArray(bindings)
    || bindings.some(row => !row || typeof row.type !== 'string' || typeof row.name !== 'string')
    || new Set(bindings.map(row => row.name)).size !== bindings.length) throw new Error('target_identity_mismatch');
  return bindings;
}

function matchesWorkerRoute(observed, expected, worker) {
  return observed?.id === expected.id && observed.pattern === expected.pattern && observed.script === worker;
}

function verifyEntranceEvidence(plan, role, phase, { subdomain, domains, routes, candidate, legacy, current }) {
  const entry = plan.target[role];
  const bindings = versionBindings(candidate, entry.new_version);
  const vars = Object.fromEntries(bindings.filter(row => row.type === 'plain_text').map(row => [row.name, row.text]));
  if (!bindings.some(row => row.name === 'DATA' && row.type === 'd1' && row.id === plan.target.database_id)
    || (role === 'web' && !bindings.some(row => row.name === 'ASSETS' && row.type === 'assets'))
    || vars.OWNER_ID !== plan.owner_id || vars.OWNER_EMAIL !== plan.owner_email || vars.ACCESS_ISSUER !== plan.access_issuer
    || vars.WEB_AUDIENCE !== plan.web_audience || vars.MCP_AUDIENCE !== plan.mcp_audience
    || vars.APP_ORIGIN !== 'https://' + plan.target.web.host || vars.MCP_ORIGIN !== 'https://' + plan.target.bot.host)
    throw new Error('target_identity_mismatch');
  if (phase === 'legacy' && versionBindings(legacy, entry.old_version).some(row => row.type !== 'plain_text' && row.type !== 'assets'))
    throw new Error('legacy_target_not_isolated');
  const domain = domains?.[0];
  const route = entry.route;
  if (subdomain?.enabled !== false || subdomain.previews_enabled !== false
    || !Array.isArray(domains) || domains.length !== 1 || domain?.hostname !== entry.host
    || domain.service !== entry.worker || domain.environment !== 'production'
    || domain.enabled === false || domain.previews_enabled === true
    || !Array.isArray(routes) || routes.length !== (route ? 1 : 0)
    || (route && (domain.zone_id !== route.zone_id || !matchesWorkerRoute(routes[0], route, entry.worker))))
    throw new Error('target_ingress_mismatch');
  const deployment = current?.deployments?.[0]?.versions;
  const servingVersion = phase === 'legacy' ? entry.old_version : entry.new_version;
  if (!Array.isArray(deployment) || deployment.length !== 1 || deployment[0]?.percentage !== 100
    || deployment[0].version_id !== servingVersion) throw new Error('target_version_mismatch');
}

export function cloudflareCutoverTarget(plan, token, send = fetch) {
  const api = 'https://api.cloudflare.com/client/v4';
  const account = '/accounts/' + plan.target.account_id;
  const db = '/d1/database/' + plan.target.database_id;
  const deadline = AbortSignal.timeout(300_000);
  async function request(path, body) {
    const response = await send(api + path, {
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
    const results = await request(account + db + '/query', { batch });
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
  async function verifyEntrance(role, phase) {
    const entry = plan.target[role];
    const worker = account + '/workers/scripts/' + entry.worker;
    const domainRecords = account + '/workers/domains/records?environment=production&per_page=50&service=' + entry.worker;
    const routeRecords = account + '/workers/services/' + entry.worker + '/environments/production/routes';
    const [subdomain, domains, routes, candidate, legacy] = await Promise.all([
      request(worker + '/subdomain'), request(domainRecords), request(routeRecords),
      request(worker + '/versions/' + entry.new_version),
      phase === 'legacy' ? request(worker + '/versions/' + entry.old_version) : null,
    ]);
    const current = await request(worker + '/deployments');
    verifyEntranceEvidence(plan, role, phase, { subdomain, domains, routes, candidate, legacy, current });
    if (entry.route) {
      const route = await request('/zones/' + entry.route.zone_id + '/workers/routes/' + entry.route.id);
      if (!matchesWorkerRoute(route, entry.route, entry.worker) || route.request_limit_fail_open !== false)
        throw new Error('target_ingress_mismatch');
    }
  }

  return d1CutoverTarget(binding, async (_plan, phase) => {
    const database = await request(account + db);
    const identity = { ...plan.target, database_id: database?.uuid ?? database?.id, database_name: database?.name };
    if (phase && identity.database_id === plan.target.database_id && identity.database_name === plan.target.database_name) {
      await Promise.all([verifyEntrance('web', phase), verifyEntrance('bot', phase)]);
    }
    return identity;
  });
}
