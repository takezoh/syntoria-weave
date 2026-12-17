import { canonical } from '../lib/domain/values.ts';
import { applyD1Backup, checkEmptyD1CutoverTarget, readFencedD1Tables } from './cloudflare-transfer.mjs';

const credentialColumns = ['issuer', 'subject', 'channel', 'actor_id', 'actor_kind', 'version', 'enabled', 'can_write'];
const cloudflareId = /^[a-f0-9]{32}$/u;
const routePattern = /^(?:https?:\/\/)?((?:\*\.?)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?:\/[^*?#\s]*\*?)?$/iu;
const previewLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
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
    checkEmpty: () => checkEmptyD1CutoverTarget(database),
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

function previewHosts(urls, host) {
  if (!Array.isArray(urls) || !urls.length) throw new Error('target_ingress_mismatch');
  return urls.map(value => {
    const url = typeof value === 'string' && URL.parse(value.startsWith('https://') ? value : 'https://' + value);
    const suffix = '.' + host;
    if (!url || url.port || !url.hostname.endsWith(suffix) || !previewLabel.test(url.hostname.slice(0, -suffix.length))
      || ![url.hostname, url.origin, url.origin + '/'].includes(value)) throw new Error('target_ingress_mismatch');
    return { host: url.hostname };
  });
}

function verifyZoneRoutes(entries, routes) {
  if (!Array.isArray(routes) || routes.some(row => typeof row?.id !== 'string' || !cloudflareId.test(row.id))
    || new Set(routes.map(row => row.id)).size !== routes.length) throw new Error('target_ingress_mismatch');
  const records = routes.map(row => {
    const patternHost = typeof row.pattern === 'string' && routePattern.exec(row.pattern)?.[1].toLowerCase();
    if (!patternHost) throw new Error('target_ingress_mismatch');
    return { row, patternHost };
  });
  for (const entry of entries) {
    const matching = records.filter(({ patternHost }) => patternHost.startsWith('*')
      ? entry.host.endsWith(patternHost.slice(1)) : entry.host === patternHost);
    if (matching.length !== (entry.route ? 1 : 0)
      || (entry.route && (!matchesWorkerRoute(matching[0].row, entry.route, entry.worker)
        || (matching[0].row.request_limit_fail_open !== undefined && matching[0].row.request_limit_fail_open !== false))))
      throw new Error('target_ingress_mismatch');
  }
}

function verifyEntranceEvidence(plan, role, phase, { subdomain, domains, routes, candidate, legacy, current }) {
  const entry = plan.target[role];
  const bindings = versionBindings(candidate, entry.new_version);
  const vars = Object.fromEntries(bindings.filter(row => row.type === 'plain_text').map(row => [row.name, row.text]));
  if (bindings.some(row => {
    if (row.name === 'DATA') return row.type !== 'd1' || row.id !== plan.target.database_id;
    if (row.name === 'ASSETS') return role !== 'web' || row.type !== 'assets';
    return row.type !== 'plain_text' || row.name === 'ITEM_QUEUE';
  }) || !bindings.some(row => row.name === 'DATA')
    || (role === 'web' && !bindings.some(row => row.name === 'ASSETS' && row.type === 'assets'))
    || vars.OWNER_ID !== plan.owner_id || vars.OWNER_EMAIL !== plan.owner_email || vars.ACCESS_ISSUER !== plan.access_issuer
    || vars.WEB_AUDIENCE !== plan.web_audience || vars.MCP_AUDIENCE !== plan.mcp_audience
    || vars.APP_ORIGIN !== 'https://' + plan.target.web.host || vars.MCP_ORIGIN !== 'https://' + plan.target.bot.host)
    throw new Error('target_identity_mismatch');
  if (phase === 'legacy' && versionBindings(legacy, entry.old_version).some(row => row.type !== 'plain_text' && row.type !== 'assets'))
    throw new Error('legacy_target_not_isolated');
  const domain = domains?.[0];
  const route = entry.route;
  const domainModeMatches = entry.domain_mode === 'preview_only'
    ? domain?.enabled === false && domain.previews_enabled === true
    : (domain?.enabled === undefined || domain.enabled === true)
      && (domain?.previews_enabled === undefined || domain.previews_enabled === false);
  if (subdomain?.enabled !== false || subdomain.previews_enabled !== false
    || !Array.isArray(domains) || domains.length !== 1 || domain?.hostname !== entry.host
    || domain.service !== entry.worker || domain.environment !== 'production'
    || typeof domain.zone_id !== 'string' || !cloudflareId.test(domain.zone_id)
    || !domainModeMatches
    || !Array.isArray(routes) || routes.length !== (route ? 1 : 0)
    || (route && (domain.zone_id !== route.zone_id || !matchesWorkerRoute(routes[0], route, entry.worker))))
    throw new Error('target_ingress_mismatch');
  const deployment = current?.deployments?.[0]?.versions;
  const servingVersion = phase === 'legacy' ? entry.old_version : entry.new_version;
  if (!Array.isArray(deployment) || deployment.length !== 1 || deployment[0]?.percentage !== 100
    || deployment[0].version_id !== servingVersion) throw new Error('target_version_mismatch');
  return domain.zone_id;
}

export function cloudflareCutoverTarget(plan, token, send = fetch) {
  const api = 'https://api.cloudflare.com/client/v4';
  const account = '/accounts/' + plan.target.account_id;
  const db = '/d1/database/' + plan.target.database_id;
  const deadline = AbortSignal.timeout(300_000);
  async function request(path, body, { complete = false } = {}) {
    const response = await send(api + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([deadline, AbortSignal.timeout(20_000)]),
    });
    const data = await response.json();
    if (!response.ok || data.success !== true) throw new Error('cloudflare_cutover_request_failed');
    const info = data.result_info;
    const listed = data.result?.length ?? data.result?.deployments?.length;
    if (complete && info !== undefined && (!info || info.page !== 1 || info.total_count !== listed
      || (info.count !== undefined && info.count !== listed)
      || (info.total_pages !== undefined && ![0, 1].includes(info.total_pages)) || info.cursor || info.cursors?.after || info.cursors?.before))
      throw new Error('target_ingress_mismatch');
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
  async function verifyPreviews(entry) {
    const path = account + '/workers/workers/' + entry.worker + '/previews';
    const previews = await request(path, undefined, { complete: true });
    const pin = entry.preview;
    if (!Array.isArray(previews) || previews.length !== (pin ? 1 : 0)) throw new Error('target_ingress_mismatch');
    if (!pin) return [];
    const [preview] = previews;
    if (preview?.id !== pin.id) throw new Error('target_ingress_mismatch');
    const deploymentPath = path + '/' + pin.id + '/deployments';
    const [observed, latest] = await Promise.all([
      request(deploymentPath, undefined, { complete: true }), request(deploymentPath + '/latest'),
    ]);
    const deployments = Array.isArray(observed) ? observed : observed?.deployments;
    if (!Array.isArray(deployments) || deployments.length !== 1 || deployments[0]?.id !== pin.deployment_id
      || latest?.id !== pin.deployment_id || !latest.env || typeof latest.env !== 'object' || Array.isArray(latest.env)
      || Object.entries(latest.env).some(([name, value]) => value?.type !== 'plain_text'
        || ['DATA', 'ASSETS', 'ITEM_QUEUE'].includes(name))) throw new Error('target_ingress_mismatch');
    return [...previewHosts(preview.urls, entry.host), ...previewHosts(latest.urls, entry.host)];
  }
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
    const zone = verifyEntranceEvidence(plan, role, phase, { subdomain, domains, routes, candidate, legacy, current });
    if (entry.route) {
      const route = await request('/zones/' + entry.route.zone_id + '/workers/routes/' + entry.route.id);
      if (!matchesWorkerRoute(route, entry.route, entry.worker) || route.request_limit_fail_open !== false)
        throw new Error('target_ingress_mismatch');
    }
    const aliases = await verifyPreviews(entry);
    return { zone, entries: [entry, ...aliases] };
  }

  return d1CutoverTarget(binding, async (_plan, phase) => {
    const database = await request(account + db);
    const identity = { ...plan.target, database_id: database?.uuid ?? database?.id, database_name: database?.name };
    if (phase && identity.database_id === plan.target.database_id && identity.database_name === plan.target.database_name) {
      const entrances = await Promise.all([verifyEntrance('web', phase), verifyEntrance('bot', phase)]);
      const zones = Map.groupBy(entrances, ({ zone }) => zone);
      await Promise.all([...zones].map(async ([zone, members]) => {
        const routes = await request('/zones/' + zone + '/workers/routes', undefined, { complete: true });
        verifyZoneRoutes(members.flatMap(({ entries }) => entries), routes);
      }));
    }
    return identity;
  });
}
