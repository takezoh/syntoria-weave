import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonical } from '../../lib/domain/values.ts';
import { bindItemStore } from '../../lib/adapters/d1/item-store.ts';
import { createItemService } from '../../lib/application/item-service.ts';
import { createCutoverControl, sealCutoverSource, validateCutoverPlan } from '../../scripts/cloudflare-cutover-control.mjs';
import { cloudflareCutoverTarget, d1CutoverTarget } from '../../scripts/cloudflare-cutover-d1.mjs';
import { createBackup } from '../../scripts/cloudflare-transfer.mjs';
import { operationalInventorySeal, operationalSchema } from '../../scripts/legacy-operational-inventory.mjs';
import { sqliteBinding } from '../helpers/item-sqlite.mjs';

const at = '2026-12-16T09:00:00.000Z';
const epoch = '11111111-1111-4111-8111-111111111111';
const item = '22222222-2222-4222-8222-222222222222';
const operation = '33333333-3333-4333-8333-333333333333';
const owner = 'synthetic-owner';
const issuer = 'https://access.example.test';
const plan = {
  target: {
    account_id: 'a'.repeat(32), database_id: epoch, database_name: 'isolated-data',
    web: { worker: 'entry-web', host: 'web.example.test', old_version: epoch, new_version: item },
    bot: { worker: 'entry-bot', host: 'bot.example.test', old_version: item, new_version: operation },
  },
  source: { host: 'postgres.example.test', port: 5432, database: 'synthetic', fence_sha256: 'b'.repeat(64) },
  access_issuer: issuer, web_audience: 'web', mcp_audience: 'mcp', owner_id: owner, owner_email: 'owner@example.test', epoch,
};
const botRoute = { id: 'c'.repeat(32), zone_id: 'd'.repeat(32), pattern: plan.target.bot.host + '/*' };
const botPreview = { id: 'e'.repeat(32), deployment_id: '88888888-8888-4888-8888-888888888888' };
const ledger = { owner_id: owner, credentials: [
  { issuer, subject: 'synthetic-person', channel: 'web', actor_id: 'editor', actor_kind: 'user', version: 1, enabled: 1, can_write: 1 },
  { issuer, subject: 'access-service:' + 'a'.repeat(32) + '.access', channel: 'mcp', actor_id: 'bot', actor_kind: 'bot', version: 1, enabled: 1, can_write: 0 },
] };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fixture({ large = false } = {}) {
  const columns = {
    'state.projects': [], 'state.tags': [], 'state.action_tags': [], 'state.perspectives': [], 'state.catalog_identity_ledger': [],
    'state.collaborations': [], 'state.collaboration_history': [], 'state.client_names': [], 'identity.subjects': [],
    'state.actions': Array.from({ length: large ? 24 : 1 }, (_, index) => ({
      user_id: owner, id: index ? '99999999-9999-4999-8999-' + String(index).padStart(12, '0') : item,
      revision: 1, created_at: at, updated_at: at, title: '"Before"', notes: JSON.stringify(large ? 'x'.repeat(62_000) : ''),
      metadata: '""', parent_id: null, project_id: null, status: 'completed', order: index, due_at: null,
      defer_until: null, flagged: false, created_by_kind: null, created_by_client_id: null,
      updated_by_kind: null, updated_by_client_id: null,
    })),
    'state.operations': [{ user_id: owner, operation_id: operation, revision_before: 0, revision_after: 1, undo_of: null,
      canonical_payload: '{"name":"apply_change"}', result: '{}', delta: '{"private":"old-undo-canary"}' }],
  };
  const transfer = { version: 10, tables: columns };
  const sourceSha256 = hash(transfer);
  const tables = Object.fromEntries(Object.keys(operationalSchema).map(name => [name, []]));
  const inventory = { version: 1, at, sourceSha256, tables, schema: Object.fromEntries(Object.entries(operationalSchema)
    .map(([name, declared]) => [name, [...declared].sort()])), seal: operationalInventorySeal(tables),
  census: [...Object.keys(columns), ...Object.keys(tables), 'identity.sessions', 'identity.login_attempts'] };
  return { transfer, manifest: { version: 1, sha256: sourceSha256,
    counts: Object.fromEntries(Object.entries(columns).map(([name, rows]) => [name, rows.length])) }, inventory };
}

function fake() {
  let backup, generation = 0, identity = { ...plan.target };
  function data() {
    return structuredClone(backup?.data.tables);
  }
  function state() {
    const tables = data();
    const [head] = tables?.item_head ?? [];
    const [fence] = tables?.migration_fences ?? [];
    return head && fence ? { owner_id: head.user_id, epoch: head.epoch, revision: head.revision,
      released_at: fence.released_at, generation } : null;
  }
  return {
    changeIdentity(value) { identity = { ...identity, ...value }; },
    setCredentials(credentials) { backup = createBackup({ ...data(), item_credentials: credentials }); },
    async identity() { return identity; },
    async checkEmpty() {
      if (backup) throw new Error('target_not_empty');
    },
    async load(_plan, value) {
      if (backup) throw new Error('target_not_empty');
      backup = structuredClone(value);
      return structuredClone(backup);
    },
    async read() {
      if (state()?.released_at !== null) throw new Error('target_not_fenced');
      return { backup: structuredClone(backup), generation };
    },
    async state() { return state(); },
    async changeFence(_plan, match, next) {
      const before = state();
      const tables = data();
      if (match.generation !== generation || match.released_at !== before.released_at
        || (match.revision !== undefined && (match.revision !== before.revision
          || canonical(match.credentials) !== canonical(tables.item_credentials)))) return null;
      tables.migration_fences[0] = { ...tables.migration_fences[0], ...next };
      backup = createBackup(tables);
      generation += 1;
      return { revision: before.revision, generation, released_at: next.released_at, business_writes: false, receipt: false };
    },
  };
}

function d1Fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const directory = new URL('../../db/d1/migrations/', import.meta.url);
  for (const file of readdirSync(directory).filter(file => file.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(file, directory), 'utf8'));
  let identity = { ...plan.target };
  const db = sqliteBinding(sqlite);
  return {
    sqlite, db, target: { ...d1CutoverTarget(db, async () => identity),
      changeIdentity(value) { identity = { ...identity, ...value }; },
      setCredentials(credentials) {
        sqlite.exec('DELETE FROM item_credentials');
        const insert = sqlite.prepare('INSERT INTO item_credentials VALUES (?,?,?,?,?,?,?,?)');
        for (const row of credentials) insert.run(...Object.values(row));
      },
    },
  };
}

const signoff = assessment => ({ source_sha256: assessment.source_sha256, target_sha256: assessment.target_sha256,
  assessment_sha256: assessment.assessment_sha256, legacy_fence_sha256: assessment.legacy_fence_sha256,
  evaluated_at: at, old_write_paths_fenced: true, decisions: [] });
const beforeWrite = { initial_revision: 1, first_write: 'not_attempted' };
const uncertain = { initial_revision: 1, first_write: 'unknown', operation_id: '44444444-4444-4444-8444-444444444444' };

for (const [name, make] of [['Fake', fake], ['D1 SQLite', t => d1Fixture(t).target]]) {
  test(name + ' traps wrong account, DB and Worker version, and fences ambiguous first writes', async t => {
    const target = make(t);
    const control = createCutoverControl({ target, now: () => at });
    const capture = sealCutoverSource(plan, fixture());
    for (const [key, other] of [['account_id', 'b'.repeat(32)], ['database_id', operation], ['database_name', 'unrelated'], ['web', { ...plan.target.web, new_version: operation }]]) {
      target.changeIdentity({ [key]: other });
      await assert.rejects(control.import(plan, capture, ledger), /target_identity_mismatch/);
      target.changeIdentity({ [key]: plan.target[key] });
    }
    await assert.rejects(control.import({ ...plan, epoch: item }, capture, ledger), /source_plan_mismatch/);
    assert.equal(await target.state(plan), null);
    await control.import(plan, capture, ledger);
    const first = await control.assess(plan, capture, ledger);
    await assert.rejects(control.release(plan, capture, ledger, first,
      { ...signoff(first), old_write_paths_fenced: false }), /cutover_signoff_mismatch/);
    assert.equal((await target.state(plan)).released_at, null);
    const open = await control.release(plan, capture, ledger, first, signoff(first));
    assert.equal(open.released_at, at);
    await assert.rejects(control.refence({ ...plan, epoch: item }, uncertain), /target_head_mismatch/);
    assert.equal((await target.state(plan)).released_at, at);
    const stopped = await control.refence(plan, uncertain);
    assert.equal(stopped.source_reopen, 'hold');
    assert.equal((await target.state(plan)).released_at, null);
    await assert.rejects(control.release(plan, capture, ledger, first, signoff(first)), /stale_cutover_assessment/);
    const fresh = await control.assess(plan, capture, ledger);
    const expired = createCutoverControl({ target, now: () => '2026-12-16T09:30:01.000Z' });
    await assert.rejects(expired.release(plan, capture, ledger, fresh, signoff(fresh)), /stale_cutover_assessment/);
    assert.equal((await control.refence(plan, beforeWrite)).source_reopen, 'review_required');
    assert.equal((await target.state(plan)).released_at, null);
  });

  test(name + ' rejects a changed live credential ledger and keeps the staged data closed', async t => {
    const target = make(t);
    const control = createCutoverControl({ target, now: () => at });
    const capture = sealCutoverSource(plan, fixture());
    await control.import(plan, capture, ledger);
    const assessment = await control.assess(plan, capture, ledger);
    const changed = structuredClone(ledger.credentials);
    changed[1].version += 1;
    target.setCredentials(changed);
    await assert.rejects(control.release(plan, capture, ledger, assessment, signoff(assessment)), /credential_ledger_mismatch/);
    assert.equal((await target.state(plan)).released_at, null);
  });
}

test('D1 transfer withholds credentials after a late bind failure, and a partial target never releases', async t => {
  const { sqlite, db } = d1Fixture(t);
  const database = { withSession: () => ({
    ...db,
    async batch(statements) {
      if (sqlite.prepare('SELECT count(*) AS rows FROM legacy_records').get().rows > 0)
        throw new Error('synthetic_late_failure');
      return db.batch(statements);
    },
  }) };
  const target = d1CutoverTarget(database, async () => plan.target);
  const control = createCutoverControl({ target, now: () => at });
  const capture = sealCutoverSource(plan, fixture({ large: true }));
  await assert.rejects(control.import(plan, capture, ledger), /synthetic_late_failure/);
  assert.ok(sqlite.prepare('SELECT count(*) AS rows FROM legacy_records').get().rows > 0);
  assert.equal(sqlite.prepare('SELECT count(*) AS rows FROM item_credentials').get().rows, 0);
  assert.equal((await target.state(plan)).released_at, null);
  await assert.rejects(control.assess(plan, capture, ledger), /credential_ledger_mismatch/);
  await assert.rejects(control.import(plan, capture, ledger));
});

test('D1 release CAS checks credentials after assessment and detects an unknown commit response', async t => {
  const { target, sqlite } = d1Fixture(t);
  const controller = createCutoverControl({ target, now: () => at });
  const capture = sealCutoverSource(plan, fixture());
  await controller.import(plan, capture, ledger);
  const review = await controller.assess(plan, capture, ledger);
  const racing = createCutoverControl({ now: () => at, target: {
    ...target,
    async changeFence(...args) {
      sqlite.prepare("UPDATE item_credentials SET version=2 WHERE channel='mcp'").run();
      return target.changeFence(...args);
    },
  } });
  await assert.rejects(racing.release(plan, capture, ledger, review, signoff(review)), /cutover_state_changed/);
  assert.equal((await target.state(plan)).released_at, null);
  target.setCredentials(ledger.credentials);
  const lossy = createCutoverControl({ now: () => at, target: {
    ...target,
    async changeFence(...args) {
      const applied = await target.changeFence(...args);
      if (args[2].released_at) throw new Error('synthetic_lost_release_response');
      return applied;
    },
  } });
  await assert.rejects(lossy.release(plan, capture, ledger, review, signoff(review)), /cutover_release_refenced/);
  assert.equal((await target.state(plan)).released_at, null);
  assert.equal((await controller.refence(plan, uncertain)).source_reopen, 'hold');
  await assert.rejects(controller.release(plan, capture, ledger, review, signoff(review)), /stale_cutover_assessment/);
});

test('D1 fence and normal Item write share an atomic boundary even if the first write response is lost', async t => {
  const { target, db } = d1Fixture(t);
  const control = createCutoverControl({ target, now: () => at });
  const capture = sealCutoverSource(plan, fixture());
  await control.import(plan, capture, ledger);
  const review = await control.assess(plan, capture, ledger);
  const access = { issuer, subject: ledger.credentials[0].subject, channel: 'web', version: 1,
    actor: { id: ledger.credentials[0].actor_id, kind: 'user' }, canWrite: true };
  const store = bindItemStore(db, owner, access, Number.MAX_SAFE_INTEGER);
  const write = createItemService({ store, access, now: () => at, changeScope: async () => 'scope', storeScope: async () => 'scope' });
  const args = { schemaVersion: 2, operation_id: uncertain.operation_id, expected_revision: 1,
    change: { kind: 'put_item', id: item, title: 'New' } };
  await assert.rejects(write('apply_item_change', args), { code: 'cutover_blocked' });
  await control.release(plan, capture, ledger, review, signoff(review));
  await assert.rejects(async () => {
    await write('apply_item_change', args);
    throw new Error('synthetic_lost_http_write_response');
  }, /synthetic_lost_http_write_response/);
  const result = await control.refence(plan, uncertain);
  assert.equal(result.revision, 2);
  assert.equal(result.receipt, true);
  assert.equal(result.source_reopen, 'hold');
  assert.equal((await control.refence(plan, { ...beforeWrite, initial_revision: 2 })).source_reopen, 'hold');
  await assert.rejects(write('apply_item_change', { ...args, operation_id: '55555555-5555-4555-8555-555555555555',
    expected_revision: 2 }), { code: 'cutover_blocked' });
});

test('the existing entrances can import behind their old versions and only open when both updated versions serve', async t => {
  const unpinnedPlan = plan;
  const productionDomainPlan = { ...plan, target: { ...plan.target, bot: { ...plan.target.bot, route: botRoute } } };
  const botWithNoPreview = { ...productionDomainPlan.target.bot, domain_mode: 'preview_only' };
  const noPreviewPlan = { ...plan, target: { ...plan.target, bot: botWithNoPreview } };
  const pinnedPlan = { ...plan, target: { ...plan.target, bot: { ...botWithNoPreview, preview: botPreview } } };
  const { sqlite } = d1Fixture(t);
  const root = '/client/v4/accounts/' + plan.target.account_id;
  const db = '/d1/database/' + plan.target.database_id;
  const headers = { authorization: 'Bearer synthetic-management-credential' };
  const query = [];
  const vars = {
    OWNER_ID: owner, OWNER_EMAIL: plan.owner_email, ACCESS_ISSUER: issuer,
    WEB_AUDIENCE: plan.web_audience, MCP_AUDIENCE: plan.mcp_audience,
    APP_ORIGIN: 'https://' + plan.target.web.host, MCP_ORIGIN: 'https://' + plan.target.bot.host,
  };
  const entries = [plan.target.web, plan.target.bot].map(entry => ({
    ...entry, domain: entry.host, domainFlags: { enabled: true }, domainZone: botRoute.zone_id,
    active: entry.old_version, subdomain: { enabled: false, previews_enabled: false }, routes: [], previews: [], percent: 100,
    oldBindings: [{ name: 'UPSTREAM', type: 'plain_text', text: 'https://gateway.example.test' }],
    newBindings: [
      { name: 'DATA', type: 'd1', id: plan.target.database_id },
      ...Object.entries(vars).map(([name, text]) => ({ name, type: 'plain_text', text })),
    ],
  }));
  entries[0].newBindings.push({ name: 'ASSETS', type: 'assets' });
  const [web, bot] = entries;
  const { id, pattern, zone_id } = botRoute;
  const serviceRoute = { id, pattern, script: bot.worker, zone_name: 'example.test' };
  const approvedZoneRoute = { id, pattern, script: bot.worker, request_limit_fail_open: false };
  const unrelatedRoute = { id: 'f'.repeat(32), pattern: 'unrelated.example.test/*', script: 'unrelated' };
  let zoneRoutes = [unrelatedRoute];
  let zoneRoutesInfo;
  let zoneRoute = approvedZoneRoute;
  let zoneRouteStatus = 200;
  let databaseId = plan.target.database_id;
  const preview = { id: botPreview.id, urls: ['preview.bot.example.test'] };
  const previewDeployment = { id: botPreview.deployment_id, urls: ['https://version-preview.bot.example.test'],
    env: { EXAMPLE: { type: 'plain_text', value: 'synthetic' } } };
  let previewDeployments = [previewDeployment];
  let latestPreview = previewDeployment;
  const send = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.cloudflare.com');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, headers.authorization);
    if (url.pathname.startsWith('/client/v4/zones/')) {
      assert.equal(init.method, 'GET');
      const zonePath = '/client/v4/zones/' + zone_id + '/workers/routes';
      if (url.pathname === zonePath) return Response.json({ success: true, result: zoneRoutes, result_info: zoneRoutesInfo });
      assert.equal(url.pathname, zonePath + '/' + id);
      return Response.json({ success: zoneRouteStatus === 200, result: zoneRoute }, { status: zoneRouteStatus });
    }
    assert.ok(url.pathname.startsWith(root));
    const path = url.pathname.slice(root.length);
    let result;
    if (path === db) result = { uuid: databaseId, name: plan.target.database_name };
    else if (path === db + '/query') {
      const { batch } = JSON.parse(init.body);
      query.push(...batch);
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        result = batch.map(({ sql, params }) => ({ success: true, results: sqlite.prepare(sql).all(...params) }));
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    } else if (path === '/workers/domains/records') {
      const entry = entries.find(value => value.worker === url.searchParams.get('service'));
      assert.ok(entry);
      result = [{ hostname: entry.domain, service: entry.worker, environment: 'production', zone_id: entry.domainZone, ...entry.domainFlags }];
    } else if (path.startsWith('/workers/workers/')) {
      assert.equal(init.method, 'GET');
      const entry = entries.find(({ worker }) => path.startsWith('/workers/workers/' + worker + '/previews'));
      assert.ok(entry);
      const previews = '/workers/workers/' + entry.worker + '/previews';
      const deployments = previews + '/' + botPreview.id + '/deployments';
      if (path === previews) result = entry.previews;
      else if (path === deployments) result = previewDeployments;
      else if (path === deployments + '/latest') result = latestPreview;
      else assert.fail('Unexpected Preview read');
    } else {
      const entry = entries.find(({ worker }) => path.startsWith('/workers/scripts/' + worker + '/')
        || path === '/workers/services/' + worker + '/environments/production/routes');
      assert.ok(entry);
      if (path.endsWith('/subdomain')) result = entry.subdomain;
      else if (path.endsWith('/routes')) result = entry.routes;
      else if (path.endsWith('/deployments')) result = { deployments: [{ versions: [{ version_id: entry.active, percentage: entry.percent }] }] };
      else if (path.endsWith('/versions/' + entry.old_version)) result = { id: entry.old_version, resources: { bindings: entry.oldBindings } };
      else if (path.endsWith('/versions/' + entry.new_version)) result = { id: entry.new_version, resources: { bindings: entry.newBindings } };
      else assert.fail('Unexpected management read');
    }
    return Response.json({ success: true, result });
  };
  const target = cloudflareCutoverTarget(pinnedPlan, 'synthetic-management-credential', send);
  const control = createCutoverControl({ target, now: () => at });
  const unpinnedTarget = cloudflareCutoverTarget(unpinnedPlan, 'synthetic-management-credential', send);
  const unpinnedControl = createCutoverControl({ target: unpinnedTarget, now: () => at });
  const productionTarget = cloudflareCutoverTarget(productionDomainPlan, 'synthetic-management-credential', send);
  const productionControl = createCutoverControl({ target: productionTarget, now: () => at });
  const noPreviewTarget = cloudflareCutoverTarget(noPreviewPlan, 'synthetic-management-credential', send);
  const noPreviewControl = createCutoverControl({ target: noPreviewTarget, now: () => at });
  const capture = sealCutoverSource(pinnedPlan, fixture({ large: true }));
  const preflight = () => control.preflight(pinnedPlan);

  assert.deepEqual(await unpinnedTarget.identity(unpinnedPlan, 'legacy'), unpinnedPlan.target);
  bot.routes = [serviceRoute];
  zoneRoutes = [approvedZoneRoute, unrelatedRoute];
  await productionControl.preflight(productionDomainPlan);
  bot.domainFlags = { enabled: false, previews_enabled: true };
  await noPreviewControl.preflight(noPreviewPlan);
  bot.previews = [preview];
  assert.deepEqual(await target.identity(pinnedPlan, 'legacy'), pinnedPlan.target);
  await preflight();
  await assert.rejects(noPreviewControl.preflight(noPreviewPlan), /target_ingress_mismatch/);
  await assert.rejects(productionControl.preflight(productionDomainPlan), /target_ingress_mismatch/);
  for (const flags of [{ enabled: true, previews_enabled: true }, { enabled: false, previews_enabled: false },
    { enabled: false }, { previews_enabled: true }, { enabled: 'false', previews_enabled: true }]) {
    bot.domainFlags = flags;
    await assert.rejects(preflight(), /target_ingress_mismatch/);
  }
  bot.domainFlags = { enabled: false, previews_enabled: true };
  for (const previews of [[], [{ id }], [preview, { id }],
    [{ ...preview, urls: ['http://preview.bot.example.test'] }], [{ ...preview, urls: ['https://bot.example.test'] }]]) {
    bot.previews = previews;
    await assert.rejects(preflight(), /target_ingress_mismatch/);
  }
  bot.previews = [preview];
  web.previews = [preview];
  await assert.rejects(preflight(), /target_ingress_mismatch/);
  web.previews = [];
  web.domainFlags = { enabled: true, previews_enabled: true };
  await assert.rejects(preflight(), /target_ingress_mismatch/);
  web.domainFlags = { enabled: true };
  databaseId = operation;
  await assert.rejects(preflight(), /target_identity_mismatch/);
  databaseId = plan.target.database_id;
  bot.oldBindings.push({ name: 'UNEXPECTED_ALIAS', type: 'd1', id: plan.target.database_id });
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /legacy_target_not_isolated/);
  bot.oldBindings.pop();
  bot.oldBindings.push({ name: 'UNEXPECTED_PROXY', type: 'service', service: web.worker });
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /legacy_target_not_isolated/);
  bot.oldBindings.pop();
  web.active = web.new_version;
  await assert.rejects(preflight(), /target_version_mismatch/);
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /target_version_mismatch/);
  web.active = web.old_version;
  bot.domain = 'unrelated.example.test';
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /target_ingress_mismatch/);
  bot.domain = bot.host;
  for (const switches of [{ enabled: true, previews_enabled: false }, { enabled: false, previews_enabled: true }, { enabled: false }]) {
    bot.subdomain = switches;
    await assert.rejects(control.import(pinnedPlan, capture, ledger), /target_ingress_mismatch/);
  }
  bot.subdomain = { enabled: false, previews_enabled: false };
  web.routes = [{ pattern: 'extra.example.test/*' }];
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /target_ingress_mismatch/);
  web.routes = [];
  bot.newBindings[0].id = operation;
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /target_identity_mismatch/);
  bot.newBindings[0].id = plan.target.database_id;
  for (const binding of [{ name: 'ASSETS', type: 'assets' }, { name: 'FILES', type: 'assets' },
    { name: 'ITEM_QUEUE', type: 'queue' }, { name: 'OTHER', type: 'd1', id: plan.target.database_id },
    { name: 'UNKNOWN', type: 'future_binding' }]) {
    bot.newBindings.push(binding);
    await assert.rejects(preflight(), /target_identity_mismatch/);
    bot.newBindings.pop();
  }
  const webAssets = web.newBindings.pop();
  await assert.rejects(preflight(), /target_identity_mismatch/);
  web.newBindings.push(webAssets);
  assert.equal(sqlite.prepare('SELECT count(*) AS total FROM item_head').get().total, 0);
  bot.routes = [];
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /target_ingress_mismatch/);
  bot.routes = [serviceRoute];
  const unpinnedCapture = sealCutoverSource(unpinnedPlan, fixture());
  await assert.rejects(unpinnedControl.import(unpinnedPlan, unpinnedCapture, ledger), /target_ingress_mismatch/);
  zoneRouteStatus = 403;
  await assert.rejects(control.import(pinnedPlan, capture, ledger), /cloudflare_cutover_request_failed/);
  zoneRouteStatus = 200;
  assert.ok(query.length > 0);
  assert.ok(query.every(row => /^SELECT\s/u.test(row.sql)));
  assert.equal(await target.state(plan), null);
  await assert.rejects(control.import(pinnedPlan, unpinnedCapture, ledger), /source_plan_mismatch/);
  await control.import(pinnedPlan, capture, ledger);
  await assert.rejects(preflight(), /target_not_empty/);
  const review = await control.assess(pinnedPlan, capture, ledger);
  assert.ok(query.every(row => row.params.length <= 100));
  assert.ok(query.some(row => row.params.some(value => typeof value === 'string' && value.length > 62_000)));
  assert.ok(query.every(row => !row.sql.includes('old-undo-canary')));

  web.active = web.new_version;
  await assert.rejects(control.release(pinnedPlan, capture, ledger, review, signoff(review)), /target_version_mismatch/);
  assert.equal((await target.state(plan)).released_at, null);
  assert.equal((await control.refence(pinnedPlan, beforeWrite)).source_reopen, 'review_required');
  web.active = web.old_version;
  assert.equal((await target.state(plan)).released_at, null);

  web.active = web.new_version;
  bot.active = bot.new_version;
  await assert.rejects(control.release(pinnedPlan, capture, ledger, review, signoff(review)), /stale_cutover_assessment/);
  const fresh = await control.assess(pinnedPlan, capture, ledger);
  bot.percent = 50;
  await assert.rejects(control.release(pinnedPlan, capture, ledger, fresh, signoff(fresh)), /target_version_mismatch/);
  bot.percent = 100;
  const candidateAudience = bot.newBindings.find(row => row.name === 'MCP_AUDIENCE');
  candidateAudience.text = 'wrong-bot-audience';
  await assert.rejects(control.release(pinnedPlan, capture, ledger, fresh, signoff(fresh)), /target_identity_mismatch/);
  candidateAudience.text = plan.mcp_audience;
  const release = () => control.release(pinnedPlan, capture, ledger, fresh, signoff(fresh));
  for (const deployments of [[], [{ id: operation }], [previewDeployment, { id: operation }]]) {
    previewDeployments = deployments;
    await assert.rejects(release(), /target_ingress_mismatch/);
  }
  previewDeployments = [previewDeployment];
  for (const deployment of [{ id: operation, env: {} }, { id: botPreview.deployment_id },
    { ...previewDeployment, urls: ['https://workers-dev.example.test'] },
    { ...previewDeployment, urls: ['https://version-preview.bot.example.test/mcp'] },
    { ...previewDeployment, urls: [] },
    { ...previewDeployment, env: { EXTRA: { type: 'queue' } } },
    { ...previewDeployment, env: { DATA: { type: 'd1', id: plan.target.database_id } } }]) {
    latestPreview = deployment;
    await assert.rejects(release(), /target_ingress_mismatch/);
  }
  latestPreview = previewDeployment;
  for (const changedRoutes of [[], [serviceRoute, serviceRoute], [{ ...serviceRoute, id: 'e'.repeat(32) }],
    [{ ...serviceRoute, pattern: bot.host + '/mcp' }], [{ ...serviceRoute, script: web.worker }]]) {
    bot.routes = changedRoutes;
    await assert.rejects(release(), /target_ingress_mismatch/);
  }
  bot.routes = [serviceRoute];
  bot.domainZone = 'e'.repeat(32);
  await assert.rejects(release(), /target_ingress_mismatch/);
  bot.domainZone = zone_id;
  for (const changedZoneRoute of [null, { ...approvedZoneRoute, script: web.worker },
    { ...approvedZoneRoute, pattern: bot.host + '/mcp' }, { ...approvedZoneRoute, request_limit_fail_open: true }]) {
    zoneRoute = changedZoneRoute;
    await assert.rejects(release(), /target_ingress_mismatch/);
  }
  assert.equal((await target.state(plan)).released_at, null);
  zoneRoute = approvedZoneRoute;
  for (const conflicting of [
    { id: 'e'.repeat(32), pattern: 'https://BOT.example.test/mcp', script: 'foreign' },
    { id: 'e'.repeat(32), pattern: 'bot.example.test/mcp*' },
    { id: 'e'.repeat(32), pattern: '*.example.test/api/*', script: 'foreign' },
    { id: 'e'.repeat(32), pattern: 'web.example.test', script: 'foreign' },
    { id: 'e'.repeat(32), pattern: '*example.test/api/*', script: 'foreign' },
    { id: 'e'.repeat(32), pattern: 'preview.bot.example.test/*', script: 'foreign' },
    { id: 'e'.repeat(32), pattern: 'version-preview.bot.example.test/mcp' },
    { id: 'e'.repeat(32), pattern: 'unknown?shape' },
  ]) {
    zoneRoutes = [approvedZoneRoute, conflicting];
    await assert.rejects(release(), /target_ingress_mismatch/);
  }
  zoneRoutes = [unrelatedRoute];
  await assert.rejects(release(), /target_ingress_mismatch/);
  zoneRoutes = [approvedZoneRoute, unrelatedRoute];
  zoneRoutesInfo = { page: 1, total_count: 3, total_pages: 2 };
  await assert.rejects(release(), /target_ingress_mismatch/);
  zoneRoutesInfo = { page: 1, total_count: 2, total_pages: 1 };
  assert.equal((await release()).released_at, at);
  bot.active = bot.old_version;
  assert.equal((await control.refence(pinnedPlan, beforeWrite)).source_reopen, 'review_required');
  assert.equal((await target.state(plan)).released_at, null);
});

test('the private plan pins only the existing Bot-host route with stable IDs', () => {
  const withEntry = (role, fields) => ({ ...plan, target: { ...plan.target, [role]: { ...plan.target[role], ...fields } } });
  assert.doesNotThrow(() => validateCutoverPlan(plan));
  assert.doesNotThrow(() => validateCutoverPlan(withEntry('bot', { route: botRoute })));
  assert.doesNotThrow(() => validateCutoverPlan(withEntry('bot', { route: botRoute, domain_mode: 'preview_only' })));
  assert.doesNotThrow(() => validateCutoverPlan(withEntry('bot', { route: botRoute, domain_mode: 'preview_only', preview: botPreview })));
  for (const route of [null, { ...botRoute, id: null }, { ...botRoute, zone_id: 'wrong' },
    { ...botRoute, pattern: 'other.example.test/*' }, { ...botRoute, pattern: '*.example.test/*' }])
    assert.throws(() => validateCutoverPlan(withEntry('bot', { route })), /invalid_cutover_plan/);
  assert.throws(() => validateCutoverPlan(withEntry('web', { route: botRoute })), /invalid_cutover_plan/);
  assert.throws(() => validateCutoverPlan(withEntry('web', { domain_mode: 'preview_only' })), /invalid_cutover_plan/);
  assert.throws(() => validateCutoverPlan(withEntry('bot', { domain_mode: 'preview_only' })), /invalid_cutover_plan/);
  assert.throws(() => validateCutoverPlan(withEntry('web', { preview: botPreview })), /invalid_cutover_plan/);
  assert.throws(() => validateCutoverPlan(withEntry('bot', { route: botRoute, preview: botPreview })), /invalid_cutover_plan/);
  for (const preview of [null, { ...botPreview, id: epoch }, { ...botPreview, deployment_id: 'unknown' }])
    assert.throws(() => validateCutoverPlan(withEntry('bot', { route: botRoute, domain_mode: 'preview_only', preview })), /invalid_cutover_plan/);
  for (const domain_mode of [null, '', 'production', 'automatic'])
    assert.throws(() => validateCutoverPlan(withEntry('bot', { route: botRoute, domain_mode })), /invalid_cutover_plan/);
});

test('preflight checks an empty D1 transfer schema without changing it', async t => {
  const { sqlite, target } = d1Fixture(t);
  const control = createCutoverControl({ target, now: () => at });
  const capture = sealCutoverSource(plan, fixture());
  sqlite.exec("BEGIN; INSERT INTO item_head VALUES ('example-owner',0,'example-epoch')");
  await assert.rejects(control.preflight(plan), /target_not_empty/);
  assert.equal(sqlite.prepare('SELECT user_id FROM item_head').get().user_id, 'example-owner');
  sqlite.exec('ROLLBACK');
  await control.preflight(plan);
  sqlite.exec('ALTER TABLE migration_fences DROP COLUMN generation');
  await assert.rejects(control.preflight(plan), /no such column: generation/);
  await assert.rejects(control.import(plan, capture, ledger), /no such column: generation/);
  assert.equal(sqlite.prepare('SELECT 1 FROM item_head').get(), undefined);
});

test('workerd D1 accepts the same bind, reconciliation and fenced transition contract', async t => {
  const require = createRequire(import.meta.url);
  const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler/package.json'))('miniflare');
  const mf = new Miniflare(convertV4MiniflareOptions({ host: '127.0.0.1', workers: [{
    name: 'cutover', modules: true, script: 'export default {fetch(){return new Response(null)}}',
    d1Databases: { DATA: 'cutover-synthetic-d1' },
  }] }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DATA', 'cutover');
  const directory = new URL('../../db/d1/migrations/', import.meta.url);
  for (const file of readdirSync(directory).filter(file => file.endsWith('.sql')).sort()) {
    const sql = readFileSync(new URL(file, directory), 'utf8').trim().split(/;\s*\n/u).filter(Boolean);
    await db.batch(sql.map(statement => db.prepare(statement)));
  }
  const target = d1CutoverTarget(db, async () => plan.target);
  const control = createCutoverControl({ target, now: () => at });
  const capture = sealCutoverSource(plan, fixture({ large: true }));
  const imported = await control.import(plan, capture, ledger);
  const compared = await control.assess(plan, capture, ledger);
  assert.equal(compared.target_sha256, imported.target_sha256);
  const attempts = await Promise.allSettled([
    control.release(plan, capture, ledger, compared, signoff(compared)),
    control.release(plan, capture, ledger, compared, signoff(compared)),
  ]);
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1);
  assert.equal((await target.state(plan)).generation, 1);
  await control.refence(plan, beforeWrite);
  await assert.rejects(control.release(plan, capture, ledger, compared, signoff(compared)), /stale_cutover_assessment/);
  assert.equal((await target.state(plan)).released_at, null);
});

test('a first Item write that already started cannot commit after the fence closes', async t => {
  const { target, db } = d1Fixture(t);
  const control = createCutoverControl({ target, now: () => at });
  const capture = sealCutoverSource(plan, fixture());
  await control.import(plan, capture, ledger);
  const review = await control.assess(plan, capture, ledger);
  await control.release(plan, capture, ledger, review, signoff(review));
  const access = { issuer, subject: ledger.credentials[0].subject, channel: 'web', version: 1,
    actor: { id: ledger.credentials[0].actor_id, kind: 'user' }, canWrite: true };
  const itemStore = bindItemStore(db, owner, access, Number.MAX_SAFE_INTEGER);
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  const store = { ...itemStore, async commit(...args) {
    entered.resolve();
    await proceed.promise;
    return itemStore.commit(...args);
  } };
  const write = createItemService({ store, access, now: () => at, changeScope: async () => 'scope', storeScope: async () => 'scope' });
  const inFlight = assert.rejects(write('apply_item_change', { schemaVersion: 2, operation_id: uncertain.operation_id,
    expected_revision: 1, change: { kind: 'put_item', id: item, title: 'Pending' } }), { code: 'cutover_blocked' });
  await entered.promise;
  try {
    const stopped = await control.refence(plan, uncertain);
    assert.equal(stopped.source_reopen, 'hold');
    assert.equal(stopped.receipt, false);
  } finally { proceed.resolve(); }
  await inFlight;
  assert.equal((await target.state(plan)).revision, 1);
});

test('an in-transit release cannot survive the recovery fence even if its CAS wins the first race', async t => {
  const { target } = d1Fixture(t);
  const capture = sealCutoverSource(plan, fixture());
  let delayed;
  const controller = createCutoverControl({ now: () => at, target: {
    ...target,
    async changeFence(...args) {
      if (args[2].released_at) {
        delayed = () => target.changeFence(...args);
        throw new Error('synthetic_lost_release_response');
      }
      if (delayed) {
        const complete = delayed;
        delayed = undefined;
        await complete();
      }
      return target.changeFence(...args);
    },
  } });
  await controller.import(plan, capture, ledger);
  const review = await controller.assess(plan, capture, ledger);
  await assert.rejects(controller.release(plan, capture, ledger, review, signoff(review)), /cutover_release_refenced/);
  assert.equal((await target.state(plan)).released_at, null);
  assert.equal((await target.state(plan)).generation, 2);
  await assert.rejects(controller.release(plan, capture, ledger, review, signoff(review)), /stale_cutover_assessment/);
});

test('an Item write planned before re-fencing cannot commit after a later release at the same revision', async t => {
  const { target, db } = d1Fixture(t);
  const control = createCutoverControl({ target, now: () => at });
  const capture = sealCutoverSource(plan, fixture());
  await control.import(plan, capture, ledger);
  const first = await control.assess(plan, capture, ledger);
  await control.release(plan, capture, ledger, first, signoff(first));
  const access = { issuer, subject: ledger.credentials[0].subject, channel: 'web', version: 1,
    actor: { id: ledger.credentials[0].actor_id, kind: 'user' }, canWrite: true };
  const itemStore = bindItemStore(db, owner, access, Number.MAX_SAFE_INTEGER);
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  const store = { ...itemStore, async commit(...args) {
    entered.resolve();
    await proceed.promise;
    return itemStore.commit(...args);
  } };
  const write = createItemService({ store, access, now: () => at, changeScope: async () => 'scope', storeScope: async () => 'scope' });
  const inFlight = write('apply_item_change', { schemaVersion: 2, operation_id: uncertain.operation_id,
    expected_revision: 1, change: { kind: 'put_item', id: item, title: 'Stale write' } });
  await entered.promise;
  try {
    await control.refence(plan, uncertain);
    const next = await control.assess(plan, capture, ledger);
    await control.release(plan, capture, ledger, next, signoff(next));
  } finally { proceed.resolve(); }
  await assert.rejects(inFlight, { code: 'revision_conflict' });
  assert.equal((await target.state(plan)).revision, 1);
});
