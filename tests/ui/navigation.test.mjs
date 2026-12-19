import test from 'node:test';
import assert from 'node:assert/strict';
import {createNavigationModel, documentTitle} from '../../lib/ui/model/navigation.ts';
import {evaluateItemPerspective, evaluateItemView} from '../../lib/domain/item.ts';
import {createItemUiCall} from '../helpers/item-ui-call.mjs';
import {fixtureChanges} from '../helpers/item-widget-host.mjs';

const model = createNavigationModel();
// The read time createItemUiCall reports; saved perspectives are evaluated at this instant.
const NOW = '2026-10-03T00:00:00.000Z';
// Far enough in the future that deferral is the same under the fixed read time and the host clock.
const DEFERRED_UNTIL = '2099-01-01T00:00:00.000Z';
const at = '2026-10-01T00:00:00.000Z';
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ids = rows => rows.map(row => row.id);
/** Saved views match Items of any type; the navigation lists only Action rows. */
const actionRows = rows => rows.filter(row => row.type === 'action');

/** Record-shaped state seeded through the Item store. Parent id(10) defers its subtree, so child id(11) is deferred too. */
function fixture({perspectives = [], updatedAt = {}} = {}) {
  return {
    revision: 1,
    projects: [
      {id: id(1), name: 'Work', description: ' Exact\nproject description '},
      {id: id(2), name: 'Website', parent_id: id(1)},
    ],
    tags: [{id: id(3), name: 'Focus'}, {id: id(4), name: 'Waiting', parent_id: id(3)}],
    actions: [
      {id: id(10), title: 'Parent', project_id: id(1), flagged: true, defer_until: DEFERRED_UNTIL},
      {id: id(11), title: 'Child', parent_id: id(10), project_id: id(2), tags: [{id: id(3)}, {id: id(4)}]},
      {id: id(12), title: '原文 Inbox', notes: '  exact 原文\n', flagged: true},
      {id: id(13), title: 'On hold', project_id: id(1), flagged: true, status: 'on-hold', tags: [{id: id(4)}]},
      {id: id(14), title: 'Completed', project_id: id(1), status: 'completed', updated_at: updatedAt[id(14)] ?? at},
      {id: id(15), title: 'Dropped', status: 'dropped', updated_at: updatedAt[id(15)] ?? at},
    ],
    perspectives,
  };
}

/** Saved view envelope as the seed stores it; the Item store wraps it as `{definition, type}`. */
function savedView(fields) {
  return {id: id(30), name: 'Saved', description: '', revision: 1, created_at: at, updated_at: at, ...fields};
}

/** Item rows, tags and assignments that the seed stands for, as the Item evaluators read them. */
function oracle(state) {
  const changes = fixtureChanges(state);
  return {
    items: changes.filter(change => change.table === 'items').map(change => change.after),
    comments: [],
    tags: changes.filter(change => change.table === 'tags').map(change => change.after),
    assignments: changes.filter(change => change.table === 'assignments').map(change => change.after),
    perspectives: [],
  };
}

/** Reads a saved view through the real Item service and presents it. */
async function presentSaved(definition) {
  const {call} = await createItemUiCall(fixture({perspectives: [definition]}));
  const snapshot = await call('read_items');
  return {snapshot, result: model.present(snapshot, {...model.initial(), view: 'perspective', perspectiveId: definition.id})};
}

test('project and tag navigation matches the Item view query and preserves membership, order and deduplication', async () => {
  const state = fixture(), {call} = await createItemUiCall(state), snapshot = await call('read_items');
  const before = structuredClone(snapshot), store = oracle(state);
  for (const includeDescendants of [false, true]) for (const includeDeferred of [true, false])
    for (const [view, classificationId, field] of [['projects', id(1), 'project_id'], ['tags', id(3), 'tag_id']]) {
      const selection = {...model.initial(), view, classificationId, includeDescendants, includeDeferred};
      const actual = model.present(snapshot, selection).actions;
      const query = {where: {field, op: 'eq', value: classificationId, include_descendants: includeDescendants}};
      const expected = evaluateItemView(store, query, 'action', NOW).filter(row => ['active', 'on-hold'].includes(row.status) && (includeDeferred || !row.is_deferred));
      assert.deepEqual(ids(actual), ids(expected), `${view} descendants=${includeDescendants} deferred=${includeDeferred}`);
      assert.equal(new Set(ids(actual)).size, actual.length);
    }
  // Concrete expectations pin the oracle comparison to the fixture's meaning.
  const projectTree = {...model.initial(), view: 'projects', classificationId: id(1), includeDescendants: true, includeDeferred: true};
  assert.deepEqual(ids(model.present(snapshot, projectTree).actions), [id(10), id(11), id(13)]);
  assert.deepEqual(ids(model.present(snapshot, {...projectTree, includeDescendants: false}).actions), [id(10), id(13)]);
  assert.deepEqual(ids(model.present(snapshot, {...projectTree, includeDeferred: false}).actions), [id(13)]);
  assert.deepEqual(snapshot, before, 'presenting must not mutate the snapshot');
  const unassigned = model.present(snapshot, {...model.initial(), view: 'projects', classificationId: 'unassigned', includeDeferred: true});
  assert.deepEqual(ids(unassigned.actions), [id(12)]);
  assert.ok(unassigned.options.some(option => option.id === 'unassigned'));
  const focus = {...model.initial(), view: 'tags', classificationId: id(3), includeDeferred: true};
  assert.deepEqual(ids(model.present(snapshot, focus).actions), [id(11)]);
  assert.equal(model.present(snapshot, focus).actions.some(a => a.id === id(13)), false, 'a child tag does not match its parent tag directly');
  assert.equal(model.present(snapshot, {...focus, includeDescendants: true}).actions.some(a => a.id === id(13)), true);
});

test('saved perspective matching has parity with the Item evaluator across AND predicates, omitted and empty status, and false values', async () => {
  const filters = [{}, {statuses: []}, {statuses: ['completed', 'dropped']}, {statuses: ['active', 'on-hold']}, {project_id: null},
    {project_id: id(1), include_descendants: true}, {tag_id: id(3), include_descendants: true}, {flagged: false}, {is_deferred: false}, {is_deferred: true},
    {project_id: id(1), tag_id: id(3), include_descendants: true, statuses: ['active', 'on-hold'], flagged: false, is_deferred: true}];
  for (const filter of filters) {
    const definition = savedView({definition_version: 1, filter, name: '  名前 <img> ', description: '  raw\n<script> context </script> '});
    const state = fixture({perspectives: [definition]});
    const {call} = await createItemUiCall(state), snapshot = await call('read_items');
    const result = model.present(snapshot, {...model.initial(), view: 'perspective', perspectiveId: definition.id});
    assert.deepEqual(ids(result.actions), ids(actionRows(evaluateItemPerspective(oracle(state), {definition, type: null}, NOW))), JSON.stringify(filter));
    assert.equal(result.heading, definition.name);
    assert.equal(result.description, definition.description);
    assert.equal(result.unavailable, false);
  }
  const combined = savedView({definition_version: 1, filter: filters.at(-1)});
  assert.deepEqual(ids((await presentSaved(combined)).result.actions), [id(11)]);
  const deferredOnly = savedView({definition_version: 1, filter: {is_deferred: true}});
  const {snapshot} = await presentSaved(deferredOnly);
  assert.deepEqual(ids(model.filterActions(snapshot, {is_deferred: true})), [id(10), id(11)]);
  assert.deepEqual(ids(model.filterActions(snapshot, {statuses: ['completed']})), [id(14)]);
  // Expiry appears on the next read: the same saved value shows deferred rows until their date passes.
  const later = {...snapshot, retrieved_at: '2100-01-01T00:00:00.000Z'};
  assert.deepEqual(ids(model.present(snapshot, {...model.initial(), view: 'perspective', perspectiveId: deferredOnly.id}).actions), [id(10), id(11)]);
  assert.deepEqual(ids(model.present(later, {...model.initial(), view: 'perspective', perspectiveId: deferredOnly.id}).actions), []);
  assert.deepEqual(snapshot.perspectives[0].definition.filter, {is_deferred: true});
});

test('v2 saved perspectives use the Item evaluator, follow the query sort order, and add no unmatched parents', async () => {
  const sortedAsc = savedView({id: id(31), definition_version: 2, query: {where: {field: 'status', op: 'eq', value: 'active'}, order_by: [{field: 'title', direction: 'asc'}]}});
  const sortedDesc = {...sortedAsc, id: id(32), query: {...sortedAsc.query, order_by: [{field: 'title', direction: 'desc'}]}};
  const childOnly = savedView({id: id(33), definition_version: 2, query: {where: {field: 'project_id', op: 'eq', value: id(2)}}});
  const state = fixture({perspectives: [sortedAsc, sortedDesc, childOnly]});
  const {call} = await createItemUiCall(state), snapshot = await call('read_items');
  const present = saved => model.present(snapshot, {...model.initial(), view: 'perspective', perspectiveId: saved.id});
  assert.deepEqual(ids(present(sortedAsc).actions), [id(11), id(10), id(12)]);
  assert.deepEqual(ids(present(sortedDesc).actions), [id(12), id(10), id(11)]);
  assert.deepEqual(ids(present(sortedAsc).actions), ids(actionRows(evaluateItemPerspective(oracle(state), {definition: sortedAsc, type: null}, NOW))));
  const child = present(childOnly).actions;
  assert.deepEqual(ids(child), [id(11)]);
  assert.equal(child.some(action => action.id === id(10)), false, 'the parent is not matched, so it is not added');
});

test('saved perspective summaries show v1 filter semantics and v2 logic, leaf descendant choices, and sort precedence', async () => {
  const legacy = savedView({id: id(30), definition_version: 1, filter: {statuses: [], flagged: true, is_deferred: false, project_id: id(1), tag_id: id(3)}});
  assert.equal((await presentSaved(legacy)).result.summary,
    'Conditions: Status matches nothing (empty set); Deferred is false; Flagged is true; Project is Work (direct matches only); Tag is Focus (direct matches only). Order: current Action tree order.');
  const current = savedView({id: id(31), definition_version: 2, query: {where: {and: [
    {or: [{field: 'status', op: 'in', values: ['active', 'on-hold']}, {not: {field: 'flagged', op: 'eq', value: false}}]},
    {field: 'project_id', op: 'eq', value: id(1), include_descendants: false},
    {field: 'tag_id', op: 'in', values: [id(3), id(4)], include_descendants: true},
  ]}, order_by: [{field: 'title', direction: 'desc'}, {field: 'due_at', direction: 'asc', nulls: 'first'}]}});
  assert.equal((await presentSaved(current)).result.summary,
    'Conditions: ((Status is any of Active, On hold OR NOT (Flagged is false)) AND Project is Work (direct matches only) AND Tag is any of Focus, Focus/Waiting (including descendants)). Order: Title descending → Due date ascending (nulls first) → Action ID ascending (tie-breaker).');
  const omitted = savedView({id: id(32), definition_version: 1, filter: {project_id: id(1), tag_id: id(3)}});
  assert.match((await presentSaved(omitted)).result.summary, /Project is Work \(direct matches only\); Tag is Focus \(direct matches only\)/);
});

test('missing selected catalog, perspective or saved references fail closed without selecting all', async () => {
  const {call} = await createItemUiCall(fixture());
  const snapshot = await call('read_items');
  for (const view of ['projects', 'tags']) {
    const selection = {...model.initial(), view, classificationId: id(99)};
    const result = model.present(snapshot, selection);
    assert.equal(result.unavailable, true);
    assert.deepEqual(result.actions, []);
    assert.ok(result.options.some(option => option.id === id(99)));
    assert.equal(selection.classificationId, id(99));
  }
  assert.equal(model.present(snapshot, {...model.initial(), view: 'perspective', perspectiveId: id(99)}).unavailable, true);
  for (const filter of [{project_id: id(99)}, {tag_id: id(99)}]) {
    const {result} = await presentSaved(savedView({definition_version: 1, filter}));
    assert.equal(result.unavailable, true);
    assert.deepEqual(result.actions, []);
  }
});

test('history orders completed and dropped actions by lifecycle recency without mutating snapshots', async () => {
  const history = model.initial('history');
  const newer = await createItemUiCall(fixture({updatedAt: {[id(14)]: '2026-10-04T00:00:00.000Z', [id(15)]: '2026-10-05T00:00:00.000Z'}}));
  const timestamped = await newer.call('read_items');
  const before = structuredClone(timestamped);
  assert.deepEqual(ids(model.present(timestamped, history).actions), [id(15), id(14)]);
  assert.deepEqual(ids(model.present(timestamped, {...history, statuses: ['dropped']}).actions), [id(15)]);
  assert.deepEqual(timestamped, before);
  // Equal timestamps fall back to Action ID ascending.
  const tied = await createItemUiCall(fixture({updatedAt: {[id(14)]: '2026-10-05T00:00:00.000Z', [id(15)]: '2026-10-05T00:00:00.000Z'}}));
  assert.deepEqual(ids(model.present(await tied.call('read_items'), history).actions), [id(14), id(15)]);
  // Other views keep their own order and do not follow lifecycle recency.
  const projectView = {...model.initial(), view: 'projects', classificationId: id(1), includeDeferred: true};
  assert.deepEqual(ids(model.present(timestamped, projectView).actions), [id(10), id(13)]);
  const flagged = ids(model.present(timestamped, {...model.initial(), view: 'flagged'}).actions);
  assert.ok(flagged.includes(id(13)), 'an on-hold flagged action is listed in Flagged');
  assert.equal(model.present(timestamped, projectView).summary, '');
  assert.equal(model.initial().view, 'inbox');
  const selected = model.select(model.initial(), {view: 'projects', classificationId: id(1)}), copy = structuredClone(selected);
  assert.equal(model.select(selected, {view: 'tags'}).classificationId, 'all');
  assert.deepEqual(selected, copy);
});

test('each navigation destination restores its own selection and filters without broadening or mutating prior state', async () => {
  const {call} = await createItemUiCall(fixture());
  const snapshot = await call('read_items');
  let selection = model.select(model.initial(), {view: 'projects', classificationId: id(1), includeDescendants: true, statuses: ['completed']});
  const project = structuredClone(selection);
  selection = model.select(selection, {view: 'tags', classificationId: id(3), includeDeferred: true});
  selection = model.select(selection, {view: 'perspective', perspectiveId: id(30)});
  selection = model.select(selection, {view: 'history', statuses: ['dropped']});
  selection = model.select(selection, {view: 'inbox'});
  const returned = model.select(selection, {view: 'projects'});
  assert.equal(returned.classificationId, id(1));
  assert.equal(returned.includeDescendants, true);
  assert.deepEqual(returned.statuses, ['completed']);
  assert.deepEqual(project.statuses, ['completed']);
  assert.equal(model.select(returned, {view: 'tags'}).includeDeferred, true);
  assert.equal(model.select(returned, {view: 'perspective'}).perspectiveId, id(30));
  assert.deepEqual(model.select(returned, {view: 'history'}).statuses, ['dropped']);
  // A project removed since the selection was made fails closed and keeps the remembered selection.
  const missing = model.present({...snapshot, projects: []}, returned);
  assert.equal(missing.unavailable, true);
  assert.deepEqual(missing.actions, []);
  assert.equal(returned.classificationId, id(1));
});

test('all views create ordinary actions from explicit identities without inferring filter conditions', async () => {
  const {call} = await createItemUiCall(fixture());
  const snapshot = await call('read_items');
  const initial = model.initial();
  for (const view of ['inbox', 'projects', 'tags', 'flagged', 'history', 'perspective']) {
    const root = model.creationContext(snapshot, {...initial, view, statuses: []});
    assert.equal(root.allowed, true);
    assert.equal(root.payload.project_id, null);
    assert.equal(root.payload.parent_id, undefined);
  }
  for (const [kind, target, field] of [['project', id(1), 'project_id'], ['tag', id(3), 'tag_ids']]) {
    const result = model.creationContext(snapshot, initial, {kind, id: target});
    assert.deepEqual(result.payload[field], field === 'tag_ids' ? [target] : target);
  }
  const parent = snapshot.actions.find(action => action.id === id(10));
  const terminal = {...snapshot, actions: [{...parent, status: 'completed', project_id: id(1)}]};
  const child = model.creationContext(terminal, {...initial, view: 'tags'}, {kind: 'action', id: parent.id, catalogId: id(3)});
  assert.equal(child.payload.parent_id, parent.id);
  assert.equal(child.payload.project_id, id(1));
  assert.deepEqual(child.payload.tag_ids, [id(3)]);
  assert.equal(child.payload.status, undefined);
  assert.equal(child.payload.defer_until, undefined);
  assert.deepEqual(model.creationContext(snapshot, initial, {kind: 'action', id: id(99)}).payload, {title: '', notes: '', project_id: null});
});

test('independent display checks project every lifecycle subset and defer inclusion exactly without aliases', async () => {
  const {call} = await createItemUiCall(fixture());
  const snapshot = await call('read_items');
  const all = ['active', 'on-hold', 'completed', 'dropped'];
  for (let mask = 0; mask < 16; mask++) for (const includeDeferred of [false, true]) {
    const statuses = all.filter((_, index) => mask & (1 << index));
    const selection = model.select(model.initial(), {view: 'projects', classificationId: id(1), statuses, includeDeferred});
    assert.deepEqual(ids(model.present(snapshot, selection).actions),
      ids(snapshot.actions.filter(action => action.project_id === id(1) && statuses.includes(action.status) && (includeDeferred || !action.is_deferred))));
    assert.equal(model.creationContext(snapshot, selection).allowed, true);
  }
  const empty = model.select(model.initial('history'), {statuses: []});
  assert.deepEqual(model.present(snapshot, empty).actions, []);
  assert.deepEqual(model.displayOptions(empty), ['completed', 'dropped']);
  const remembered = model.select(model.select(model.initial(), {view: 'projects', statuses: ['completed']}), {view: 'tags'});
  const restored = model.select(remembered, {view: 'projects'});
  restored.statuses.push('active');
  assert.deepEqual(remembered.remembered.projects.statuses, ['completed']);
  const projected = model.displayFilter(restored);
  projected.statuses.pop();
  assert.deepEqual(restored.statuses, ['completed', 'active']);
  const inbox = model.select(model.initial(), {statuses: []});
  assert.deepEqual(ids(model.present(snapshot, inbox).actions), snapshot.list_scopes.inbox);
  assert.deepEqual(snapshot.list_scopes.inbox, [id(12)]);
});

test('document title names the view only', () => {
  assert.equal(documentTitle('Inbox'), 'Inbox');
  assert.equal(documentTitle(' Work '), 'Work');
  assert.equal(documentTitle('  '), 'Actions');
});

test('a saved timeline perspective presents the shared order and summary without changing list perspectives', async () => {
  const scope = { field: 'status', op: 'in', values: ['active', 'on-hold', 'completed', 'dropped'] };
  const reading = savedView({ id: id(40), name: 'Reading', view: 'timeline', definition_version: 2,
    query: { where: scope, order_by: [{ field: 'created_at', direction: 'desc' }, { field: 'title', direction: 'asc' }] } });
  const state = fixture({ perspectives: [reading] });
  const { call } = await createItemUiCall(state);
  const snapshot = await call('read_items');
  const presented = model.present(snapshot, { ...model.initial(), view: 'perspective', perspectiveId: reading.id });
  assert.equal(presented.timeline, 'created_at');
  assert.match(presented.summary, /View: reading Timeline/);
  assert.deepEqual(ids(presented.actions), ids(actionRows(evaluateItemPerspective(oracle(state), { definition: reading, type: null }, NOW))));
  const titled = savedView({ id: id(41), name: 'By title', view: 'timeline', definition_version: 2,
    query: { where: scope, order_by: [{ field: 'title', direction: 'asc' }] } });
  const titleState = fixture({ perspectives: [titled] });
  const titleSnapshot = await (await createItemUiCall(titleState)).call('read_items');
  const titlePresented = model.present(titleSnapshot, { ...model.initial(), view: 'perspective', perspectiveId: titled.id });
  assert.equal(titlePresented.timeline, 'created_at', 'a non-date leading key falls back to creation time for labels');
  assert.deepEqual(ids(titlePresented.actions), ids(actionRows(evaluateItemPerspective(oracle(titleState), { definition: titled, type: null }, NOW))));
  const due = savedView({ id: id(42), name: 'By due', view: 'timeline', definition_version: 2,
    query: { where: scope, order_by: [{ field: 'due_at', direction: 'asc' }] } });
  const dueState = fixture({ perspectives: [due] });
  const dueSnapshot = await (await createItemUiCall(dueState)).call('read_items');
  assert.equal(model.present(dueSnapshot, { ...model.initial(), view: 'perspective', perspectiveId: due.id }).timeline, 'due_at');
  const plain = savedView({ id: id(43), name: 'Plain', definition_version: 2,
    query: { where: scope, order_by: [{ field: 'created_at', direction: 'desc' }, { field: 'title', direction: 'asc' }] } });
  const plainState = fixture({ perspectives: [plain] });
  const plainSnapshot = await (await createItemUiCall(plainState)).call('read_items');
  const plainPresented = model.present(plainSnapshot, { ...model.initial(), view: 'perspective', perspectiveId: plain.id });
  assert.equal(plainPresented.timeline, null);
  assert.doesNotMatch(plainPresented.summary, /View:/);
  assert.deepEqual(ids(plainPresented.actions), ids(presented.actions), 'a list keeps the same saved order without becoming a Timeline');
});
