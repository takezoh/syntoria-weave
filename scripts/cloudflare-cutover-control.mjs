import { createHash } from 'node:crypto';
import { canonical } from '../lib/domain/values.ts';
import { compareCutover, createBackup, stageCutover } from './cloudflare-transfer.mjs';
import { releaseFences } from './cloudflare-reconcile.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const cloudflareId = /^[a-f0-9]{32}$/u;
const sha = /^[a-f0-9]{64}$/u;
const label = /^[a-z][a-z0-9-]{0,62}$/u;
const host = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]+$/u;
const audience = /^[\w-]+$/u;
const issuer = /^https:\/\/[a-z0-9.-]+$/u;
const headNumber = value => Number.isSafeInteger(value) && value >= 0;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const maximumAge = 30 * 60 * 1000;
const fail = code => { throw new Error(code); };

export function validateCutoverPlan(plan) {
  const t = plan?.target, s = plan?.source;
  if (!t || !s || !text(plan.access_issuer) || !issuer.test(plan.access_issuer) || !text(plan.owner_id)
    || !text(plan.owner_email) || !/^[^@\s]+@[^@\s]+$/u.test(plan.owner_email)
    || !uuid.test(plan.epoch) || !cloudflareId.test(t.account_id)
    || !uuid.test(t.database_id) || !label.test(t.database_name)
    || [t.web, t.bot].some(entry => !entry || !text(entry.worker) || !label.test(entry.worker) || !text(entry.host)
      || !host.test(entry.host) || !text(entry.old_version) || !uuid.test(entry.old_version) || !text(entry.new_version)
      || !uuid.test(entry.new_version) || entry.old_version === entry.new_version)
    || t.web.host === t.bot.host || t.web.worker === t.bot.worker
    || ['route', 'domain_mode', 'preview'].some(key => Object.hasOwn(t.web, key))
    || (Object.hasOwn(t.bot, 'domain_mode') && (t.bot.domain_mode !== 'preview_only' || !Object.hasOwn(t.bot, 'route')))
    || !text(plan.web_audience) || !audience.test(plan.web_audience) || !text(plan.mcp_audience) || !audience.test(plan.mcp_audience)
    || plan.web_audience === plan.mcp_audience || !text(s.host) || !text(s.database) || !Number.isSafeInteger(s.port) || s.port < 1 || s.port > 65535 || !sha.test(s.fence_sha256))
    fail('invalid_cutover_plan');
  if (Object.hasOwn(t.bot, 'route')) {
    const { route } = t.bot;
    if (!route || Object.keys(route).length !== 3
      || !text(route.id) || !cloudflareId.test(route.id) || !text(route.zone_id) || !cloudflareId.test(route.zone_id)
      || route.pattern !== t.bot.host + '/*') fail('invalid_cutover_plan');
  }
  if (Object.hasOwn(t.bot, 'preview')) {
    const { preview } = t.bot;
    if (t.bot.domain_mode !== 'preview_only' || !preview || Object.keys(preview).length !== 2
      || !text(preview.id) || !cloudflareId.test(preview.id)
      || !text(preview.deployment_id) || !uuid.test(preview.deployment_id)) fail('invalid_cutover_plan');
  }
  return plan;
}

export function sealCutoverSource(plan, source) {
  validateCutoverPlan(plan);
  const stage = stageCutover(source, { epoch: plan.epoch, at: source.inventory.at });
  const [head] = stage.tables.item_head;
  if (head.user_id !== plan.owner_id) fail('source_owner_mismatch');
  return { plan_sha256: digest(plan), source };
}

function stagedBackup(plan, capture, ledger) {
  if (!capture || capture.plan_sha256 !== digest(plan)) fail('source_plan_mismatch');
  const { source } = capture;
  const staged = stageCutover(source, { epoch: plan.epoch, at: source.inventory.at });
  if (staged.tables.item_head[0].user_id !== plan.owner_id) fail('source_owner_mismatch');
  if (staged.findings.some(row => !row.approval)) fail('cutover_blocked');
  if (ledger?.owner_id !== plan.owner_id || !Array.isArray(ledger.credentials)) fail('credential_ledger_mismatch');
  const seen = new Set();
  const [owner, ...extra] = ledger.credentials.filter(row => row?.channel === 'web' && row.enabled === 1);
  for (const row of ledger.credentials) {
    if (!row || row.enabled === 1 && row.issuer !== plan.access_issuer || !text(row.issuer) || !issuer.test(row.issuer) || !text(row.subject)
      || !text(row.actor_id) || !headNumber(row.version) || row.version < 1 || ![0, 1].includes(row.enabled)
      || ![0, 1].includes(row.can_write)
      || !(row.channel === 'web' && row.actor_kind === 'user' && !row.subject.startsWith('access-service:')
        || row.channel === 'mcp' && row.actor_kind === 'bot' && /^access-service:[a-f0-9]{32}\.access$/u.test(row.subject)))
      fail('invalid_credential_ledger');
    const key = canonical([row.issuer, row.subject, row.channel]);
    if (seen.has(key)) fail('invalid_credential_ledger');
    seen.add(key);
  }
  if (!owner || extra.length || owner.can_write !== 1 || !ledger.credentials.some(row => row.channel === 'mcp' && row.enabled === 1))
    fail('invalid_credential_ledger');
  staged.tables.item_credentials = ledger.credentials;
  return createBackup(staged.tables);
}

export function createCutoverControl({ target, now }) {
  async function verifyIdentity(plan, ingress) {
    validateCutoverPlan(plan);
    if (canonical(await target.identity(plan, ingress)) !== canonical(plan.target)) fail('target_identity_mismatch');
  }

  async function preflight(plan) {
    await verifyIdentity(plan, 'legacy');
    await target.checkEmpty();
    return {};
  }

  function headMatches(plan, state) {
    if (!state || state.owner_id !== plan.owner_id || state.epoch !== plan.epoch || !headNumber(state.revision)
      || !headNumber(state.generation)) fail('target_head_mismatch');
  }

  async function assess(plan, capture, ledger) {
    await verifyIdentity(plan);
    const expected = stagedBackup(plan, capture, ledger);
    const { backup, generation } = await target.read(plan);
    const { tables } = backup.data;
    const [head] = tables.item_head;
    headMatches(plan, { owner_id: head.user_id, ...head, generation });
    if (tables.migration_fences.find(row => row.epoch === plan.epoch)?.released_at !== null) fail('target_not_fenced');
    if (backup.manifest.table_digests.item_credentials !== expected.manifest.table_digests.item_credentials)
      fail('credential_ledger_mismatch');
    const { source } = capture;
    const at = source.inventory.at;
    const compared = compareCutover(source, backup, at);
    if (compared.findings.some(row => !row.approval)) fail('cutover_blocked');
    const assessment = {
      plan_sha256: digest(plan), evaluated_at: at, generation, revision: head.revision,
      source_sha256: compared.sourceSha256, target_sha256: compared.targetSha256,
      legacy_fence_sha256: plan.source.fence_sha256, findings: compared.findings, excluded: compared.excluded,
    };
    return { backup, assessment: { ...assessment, assessment_sha256: digest(assessment) } };
  }

  async function changeFence(plan, match, next) {
    let observed;
    try { observed = await target.changeFence(plan, match, next); }
    catch { fail('cutover_mutation_unknown'); }
    if (!observed) fail('cutover_state_changed');
    if (observed.generation !== match.generation + 1 || observed.released_at !== next.released_at || !headNumber(observed.revision))
      fail('cutover_mutation_unknown');
    return observed;
  }

  async function closeFence(plan, operation_id) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await verifyIdentity(plan);
      const head = await target.state(plan);
      headMatches(plan, head);
      try {
        return await changeFence(plan, { generation: head.generation, released_at: head.released_at, operation_id },
          { released_at: null, evidence_sha256: null });
      } catch (error) {
        if (error.message !== 'cutover_state_changed') throw error;
      }
    }
    fail('cutover_state_changed');
  }

  return {
    preflight,
    async import(plan, capture, ledger) {
      await preflight(plan);
      const expected = stagedBackup(plan, capture, ledger);
      const observed = await target.load(plan, expected);
      if (expected.manifest.sha256 !== observed.manifest.sha256) fail('d1_readback_mismatch');
      return { target_sha256: observed.manifest.sha256, counts: observed.manifest.counts };
    },
    async assess(plan, capture, ledger) {
      return (await assess(plan, capture, ledger)).assessment;
    },
    async release(plan, capture, ledger, prior, signoff) {
      const { backup, assessment } = await assess(plan, capture, ledger);
      const clock = now();
      const age = Date.parse(clock) - Date.parse(assessment.evaluated_at);
      if (!(age >= 0 && age <= maximumAge) || canonical(prior) !== canonical(assessment)
        || signoff?.assessment_sha256 !== assessment.assessment_sha256
        || signoff?.evaluated_at !== assessment.evaluated_at
        || signoff?.legacy_fence_sha256 !== assessment.legacy_fence_sha256) fail('stale_cutover_assessment');
      const { source_sha256: sourceSha256, target_sha256: targetSha256, findings } = assessment;
      const tables = releaseFences(backup.data.tables, { sourceSha256, targetSha256, findings }, signoff, clock);
      const { released_at, evidence_sha256 } = tables.migration_fences.find(row => row.epoch === plan.epoch);
      await verifyIdentity(plan, 'candidate');
      try {
        return await changeFence(plan, { generation: assessment.generation, revision: assessment.revision,
          released_at: null, credentials: backup.data.tables.item_credentials }, { released_at, evidence_sha256 });
      } catch (error) {
        if (error.message !== 'cutover_mutation_unknown') throw error;
        // Changing the generation also invalidates a release still in transit.
        try { await closeFence(plan); }
        catch { fail('cutover_release_and_refence_unknown'); }
        fail('cutover_release_refenced');
      }
    },
    async refence(plan, receipt) {
      if (!headNumber(receipt?.initial_revision) || !['not_attempted', 'unknown'].includes(receipt.first_write)
        || (receipt.operation_id !== undefined && !uuid.test(receipt.operation_id))
        || (receipt.first_write === 'not_attempted' && receipt.operation_id !== undefined)) fail('invalid_first_write_evidence');
      const state = await closeFence(plan, receipt.operation_id);
      return { ...state, source_reopen: state.revision === receipt.initial_revision && !state.business_writes && receipt.first_write === 'not_attempted'
        ? 'review_required' : 'hold' };
    },
  };
}
