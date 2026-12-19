import {createItemService} from '../../lib/application/item-service.ts';
import {createFakeItemStore} from './fake-item-store.mjs';

/**
 * Test host for the widget: the real Item service over the Fake Item store.
 * Record-shaped fixtures seed the store; a fixture change made after seeding reseeds it.
 */
const at = '2026-10-01T00:00:00.000Z';
const access = {canWrite: true, actor: {id: 'owner', kind: 'user'}};
/** A retained receipt stores its request as JSON, as the service does; Undo reads the operation name from it. */
const FIXTURE_PAYLOAD = JSON.stringify({name: 'apply_item_change'});

const scopes = {changeScope: async () => 'a'.repeat(43), storeScope: async () => 'b'.repeat(43)};

export function itemRow(action, type = 'action') {
  return {
    id: action.id, type, title: action.title ?? action.name, status: action.status ?? 'active', parent_id: action.parent_id ?? null,
    project_id: type === 'action' ? (action.project_id ?? null) : null, due_at: action.due_at ?? null, defer_until: action.defer_until ?? null,
    flagged: action.flagged === true, notes: action.notes ?? '', metadata: action.metadata ?? '', order: type === 'action' ? (action.order ?? 0) : 0,
    project_order: type === 'project' ? (action.order ?? 0) : null, description: action.description ?? '', revision: action.revision ?? 1,
    created_at: action.created_at ?? at, updated_at: action.updated_at ?? at, provenance: {created_by: action.created_by ?? null, updated_by: action.updated_by ?? null},
  };
}

// Saved views carry no ordering field in the Item store; fixtures may still spell one.
const withoutOrder = definition => Object.fromEntries(Object.entries(definition).filter(([key]) => key !== 'order'));

/** Derives the Item rows a record-shaped fixture stands for. */
export function fixtureChanges(state) {
  const changes = [];
  for (const project of state.projects ?? []) changes.push({table: 'items', before: null, after: itemRow(project, 'project')});
  for (const action of state.actions ?? []) changes.push({table: 'items', before: null, after: itemRow(action, 'action')});
  for (const tag of state.tags ?? []) changes.push({table: 'tags', before: null, after: {id: tag.id, name: tag.name, description: tag.description ?? '', parent_id: tag.parent_id ?? null, order: tag.order ?? 0, revision: tag.revision ?? 1, created_at: tag.created_at ?? at, updated_at: tag.updated_at ?? at}});
  for (const action of state.actions ?? []) for (const tag of action.tags ?? []) changes.push({table: 'assignments', before: null, after: {item_id: action.id, tag_id: tag.id, revision: 1}});
  for (const perspective of state.perspectives ?? []) {
    const { view, ...definition } = withoutOrder(perspective);
    changes.push({table: 'perspectives', before: null, after: {
      type: null, definition: {description: '', ...definition}, ...(view === 'timeline' ? {view: 'timeline'} : {}),
    }});
  }
  return changes;
}

/** Commits the seed receipt at the fixture's revision so the store starts where the record-shaped state says. */
async function seed(state, after = 0, now = at) {
  const fingerprint = JSON.stringify(state);
  const revision = Math.max(state.revision ?? 1, after + 1);
  const fake = createFakeItemStore();
  const changes = fixtureChanges(state);
  if (changes.length) {
    const head = await fake.store.head();
    await fake.store.commit({
      expected: head,
      stored: {payload: FIXTURE_PAYLOAD, receipt: {
        operation_id: '00000000-0000-4000-8000-' + String(revision).padStart(12, '0'), revision, actor: access.actor,
        committed_at: at, undo_of: null, changes,
      }},
    });
  }
  const service = createItemService({store: fake.store, access, now: () => now, ...scopes});
  return {fake, service, fingerprint};
}

/** Translates a thrown domain error into the widget's error result. */
function errorResult(error) {
  if (!error || typeof error.code !== 'string') throw error;
  return {isError: true, structuredContent: {error: {code: error.code, message: error.message, ...(error.details ?? {})}}};
}

export async function createItemWidgetHost(state, {creationTimestamp = '2026-10-02T03:04:05.000Z'} = {}) {
  // Writes are stamped with the creation time; the seed keeps the fixture's own timestamps.
  let current = await seed(state, 0, creationTimestamp);
  return {
    /** Invokes an Item tool; reseeds first when the record-shaped state was changed by the fixture. */
    async invoke(name, args) {
      if (JSON.stringify(state) !== current.fingerprint) {
        // A changed fixture is a new revision, as any committed change would be.
        const head = await current.fake.store.head();
        current = await seed(state, head.revision, creationTimestamp);
      }
      try {
        return {structuredContent: await current.service(name, args)};
      } catch (error) {
        return errorResult(error);
      }
    },
    /** Commits raw Item changes directly, as another client would. */
    async commitRows(changes) {
      const head = await current.fake.store.head();
      await current.fake.store.commit({
        expected: head,
        stored: {payload: FIXTURE_PAYLOAD, receipt: {
          operation_id: '00000000-0000-4000-8000-' + String(head.revision + 1).padStart(12, '0'),
          revision: head.revision + 1, actor: access.actor, committed_at: at, undo_of: null, changes,
        }},
      });
    },
    store: () => current.fake.store,
  };
}
