import { MAX_ITEM_CHANGES } from '../domain/item-budget';
import { PERSPECTIVE_QUERY_LIMITS as limits } from '../domain/query';

type Schema = Readonly<Record<string, unknown>>;
export const objectSchema = (properties: Record<string, Schema>, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const array = (items: Schema) => ({ type: 'array', items });
const nullable = (schema: Schema) => ({ anyOf: [schema, { type: 'null' }] });
const enumeration = (...values: string[]) => ({ type: 'string', enum: values });
const kind = (value: string) => ({ type: 'string', const: value });
const variant = (...oneOf: Schema[]) => ({ oneOf });

export const uuid = { type: 'string', format: 'uuid', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' };
export const text = { type: 'string' };
export const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
export const boolean = { type: 'boolean' };
export const timestamp = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:\\d{2})$' };
const instant = nullable(timestamp);
const name = { ...text, minLength: 1, maxLength: 200 };
const description = { ...text, maxLength: 65536 };
const optionalId = nullable(uuid);
const status = enumeration('active', 'on-hold', 'completed', 'dropped');
const itemType = enumeration('action', 'project');
export const optionalItemType = nullable(itemType);

const condition = { $ref: '#/$defs/condition' };
const terms = { ...array(condition), minItems: 1, maxItems: limits.maxNodes };
const operators = enumeration('eq', 'ne');
const setOperators = enumeration('in', 'not_in');
const classification = { field: enumeration('project_id', 'tag_id'), include_descendants: boolean };
const state = { field: kind('status') };
const values = (value: Schema) => ({ ...array(value), maxItems: limits.maxCandidates });
const conditions = variant(
  objectSchema({ and: terms }),
  objectSchema({ or: terms }),
  objectSchema({ not: condition }),
  objectSchema({ ...classification, op: operators, value: optionalId }, ['field', 'op', 'value']),
  objectSchema({ ...classification, op: setOperators, values: values(optionalId) }, ['field', 'op', 'values']),
  objectSchema({ ...state, op: operators, value: status }),
  objectSchema({ ...state, op: setOperators, values: values(status) }),
  objectSchema({ field: enumeration('flagged', 'is_deferred'), op: operators, value: boolean }),
);
const sortKey = objectSchema({
  field: enumeration('due_at', 'defer_until', 'created_at', 'updated_at', 'title', 'status', 'flagged', 'order'),
  direction: enumeration('asc', 'desc'), nulls: enumeration('first', 'last'),
}, ['field', 'direction']);
export const query = {
  ...objectSchema({ where: condition, order_by: { ...array(sortKey), maxItems: limits.maxSortKeys } }, []),
  description: 'Recursive predicates on status, flagged, is_deferred, project_id and tag_id. Classification predicates include descendants by default. Null matches unassigned or untagged Items. Optional order_by sorts the matching rows; keys apply in the written order, so a later key breaks ties left by earlier keys.',
};
const perspectiveView = enumeration('list', 'timeline');
const perspectiveViewDescription = 'Renders the matches as the ordinary Item list (the default; omitting it or sending list stores no view member) or as a reading Timeline that shows each match\'s date, Title, full Notes, Tags and row attention in the saved sort order.';

const patch = {
  type: itemType, title: name, status, parent_id: optionalId, project_id: optionalId,
  due_at: instant, defer_until: instant, flagged: boolean, notes: description, metadata: description,
  order: count, project_order: count, description,
};
const operation = (key: string, fields: Record<string, Schema>, required: string[]) =>
  objectSchema({ kind: kind(key), ...fields }, ['kind', ...required]);
const putItem = {
  ...operation('put_item', {
    id: uuid, ...patch,
    defer_date: { ...text, pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, timezone: { ...text, minLength: 1, maxLength: 100 },
  }, ['id']),
  description: 'Create with a title and new ID, or edit supplied fields on an existing ID. Type changes keep the same ID, links and Comments. Complete cascades through parent_id only. To set a date-only Defer, supply defer_date and timezone together.',
  if: { anyOf: [{ required: ['defer_date'] }, { required: ['timezone'] }] },
  then: { required: ['defer_date', 'timezone'], not: { required: ['defer_until'] } },
};
const change = variant(putItem,
  operation('post_comment', { id: uuid, item_id: uuid, text: { ...description, minLength: 1 } },
    ['id', 'item_id', 'text']),
  operation('put_tag', { id: uuid, name, description, parent_id: optionalId, order: count }, ['id']),
  operation('set_item_tag', { item_id: uuid, tag_id: uuid, assigned: boolean }, ['item_id', 'tag_id', 'assigned']),
  { ...operation('put_perspective', {
    id: uuid, name, description, type: optionalItemType, query,
    view: { ...perspectiveView, description: perspectiveViewDescription },
  }, ['id']),
    description: 'Create a View with a name, or edit an existing one by id. Only an edit that supplies query replaces the definition with a version 2 query and upgrades a v1 definition; metadata-only and view-only edits keep the current definition version and filter or query. view is list (the default, stored as no member) or timeline; omitting view on edit preserves it and list clears it, and a view-only edit is complete.' },
  operation('remove_tag', { id: uuid }, ['id']),
  operation('remove_perspective', { id: uuid }, ['id']),
);
export const changeInput = { change, changes: { ...array(change), minItems: 1, maxItems: MAX_ITEM_CHANGES } };
export const changeChoice = variant({ required: ['change'] }, { required: ['changes'] });
export const schemaVersion = { type: 'integer', const: 2 };
export const expectedRevision = { ...count, maximum: Number.MAX_SAFE_INTEGER - 1 };
export const inputVocabulary = { condition: conditions };

const revisions = { revision: count, created_at: timestamp, updated_at: timestamp };
const actorId = { ...text, minLength: 1 };
const actor = objectSchema({ id: actorId, kind: enumeration('user', 'bot') });
const provenanceActor = nullable(objectSchema({ id: nullable(text), kind: enumeration('user', 'bot', 'client') }));
const itemFields = {
  id: uuid, ...patch, ...revisions, project_order: nullable(count), title: text, notes: text, metadata: text, description: text,
  provenance: objectSchema({ created_by: provenanceActor, updated_by: provenanceActor }),
};
const itemSchema = (fields: Record<string, Schema>) => ({
  ...objectSchema({ ...itemFields, ...fields }),
  if: { properties: { type: kind('project') } },
  then: { properties: { project_order: count } },
});
const item = itemSchema({});
const viewItem = itemSchema({ is_deferred: boolean });
const comment = objectSchema({ id: uuid, item_id: uuid, text, author: actor, created_at: timestamp, revision: count });
const tag = objectSchema({ id: uuid, name: text, description: text, parent_id: optionalId, order: count, ...revisions });
const assignment = objectSchema({ item_id: uuid, tag_id: uuid, revision: count });
const filter = objectSchema({
  statuses: array(status), is_deferred: boolean, flagged: boolean, project_id: optionalId, tag_id: uuid, include_descendants: boolean,
}, []);
const definition = { id: uuid, name: text, description: text, ...revisions };
const perspective = objectSchema({
  type: optionalItemType,
  view: perspectiveView,
  definition: variant(
    objectSchema({ ...definition, definition_version: { type: 'integer', const: 1 }, filter }),
    objectSchema({ ...definition, definition_version: { type: 'integer', const: 2 }, query }),
  ),
}, ['type', 'definition']);
const delta = array(variant(
  ...Object.entries({ items: item, comments: comment, tags: tag, assignments: assignment, perspectives: perspective })
    .map(([table, row]) => objectSchema({ table: kind(table), before: nullable(row), after: nullable(row) })),
));
const receipt = objectSchema({
  operation_id: uuid, revision: count, actor, committed_at: timestamp, undo_of: optionalId, changes: delta,
});
const domainError = objectSchema({ error: objectSchema({ code: text, message: text, oldest_revision: nullable(count) }, ['code', 'message']) });
export const resultSchema = (success: Schema) => ({ type: 'object', $defs: inputVocabulary, oneOf: [success, domainError] });

export const results = {
  list: objectSchema({ items: array(item), revision: count, change_cursor: text, store_scope: text, can_write: boolean, next_id: optionalId }),
  commentList: objectSchema({ comments: array(comment), next_id: optionalId }),
  tags: objectSchema({ tags: array(tag), assignments: array(assignment), revision: count }),
  perspectives: objectSchema({ perspectives: array(perspective) }),
  view: objectSchema({ items: array(viewItem), revision: count, evaluated_at: timestamp, perspective },
    ['items', 'revision', 'evaluated_at']),
  feed: objectSchema({ changes: array(receipt), oldest_revision: nullable(count), has_more: boolean, through_revision: count, next_cursor: text }),
  operation: variant(
    objectSchema({ status: kind('committed'), receipt }),
    objectSchema({ status: enumeration('imported', 'unknown') }),
  ),
  preview: objectSchema({ revision: count, evaluated_at: timestamp, changes: delta, warnings: array(objectSchema({ id: uuid, due_at: timestamp })) }),
  receipt,
};
