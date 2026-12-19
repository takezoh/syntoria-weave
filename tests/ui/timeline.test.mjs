import test from 'node:test';
import assert from 'node:assert/strict';
import { createRichTextCache } from '../../lib/ui/model/rich-text.ts';
import { createOutlineModel } from '../../lib/ui/model/outline.ts';
import { createNavigationModel, timelineDateField } from '../../lib/ui/model/navigation.ts';
import { projectTimelineItem, timelineItemDate } from '../../lib/ui/model/timeline.ts';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const richText = createRichTextCache();
const action = (overrides = {}) => ({
  id: id(10), title: 'Digest', notes: '', status: 'active', created_at: '2026-10-01T00:00:00.000Z',
  updated_at: '2026-10-01T00:00:00.000Z', due_at: null, defer_until: null, ...overrides,
});
const item = (overrides = {}, input = {}) => projectTimelineItem({
  action: action(overrides), dateField: 'created_at', richText, attention: [], day: 'Thu, Oct 1, 2026', active: false, ...input,
});
const saved = (fields = {}) => ({
  type: null, definition: { id: id(1), name: 'List', description: '', revision: 1,
    created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z', definition_version: 2, query: {}, ...fields },
});

test('the Timeline date is the leading date sort key, or the creation time when the saved order has none', () => {
  const perspective = (view, query = {}, version = 2, extra = {}) => ({
    type: null, ...(view === undefined ? {} : { view }), definition: {
      id: id(1), name: 'List', revision: 1, created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z',
      ...(version === 2 ? { definition_version: 2, query } : { definition_version: 1, filter: {} }), ...extra,
    },
  });
  assert.equal(timelineDateField(perspective(undefined, { order_by: [{ field: 'created_at', direction: 'desc' }] })), null);
  assert.equal(timelineDateField(perspective('timeline', {}, 1)), 'created_at');
  assert.equal(timelineDateField(perspective('timeline')), 'created_at');
  assert.equal(timelineDateField(perspective('timeline', { order_by: [{ field: 'title', direction: 'asc' }] })), 'created_at');
  for (const field of ['due_at', 'defer_until', 'created_at', 'updated_at']) {
    assert.equal(timelineDateField(perspective('timeline', { order_by: [{ field, direction: 'desc' }, { field: 'title', direction: 'asc' }] })), field);
  }
  // The record-shaped form accepted from the saved API also resolves the same way.
  assert.equal(timelineDateField({ id: id(1), name: 'Reading', view: 'timeline', definition_version: 2,
    query: { order_by: [{ field: 'due_at', direction: 'asc' }] } }), 'due_at');
  assert.equal(timelineItemDate(action({ due_at: '2026-11-01T09:00:00.000Z' }), 'due_at'), '2026-11-01T09:00:00.000Z');
});

test('an item whose date column is empty carries no date instead of the creation time', () => {
  assert.equal(timelineItemDate(action(), 'due_at'), null);
  assert.equal(timelineItemDate(action({ defer_until: null }), 'defer_until'), null);
  const undated = item({ due_at: null }, { dateField: 'due_at', day: 'Thu, Oct 1, 2026' });
  assert.equal(undated.date, null);
  assert.equal(undated.day, '', 'a caller-supplied day never labels another column date');
  assert.equal(item({}, { dateField: 'created_at' }).date, '2026-10-01T00:00:00.000Z');
});

test('a Timeline item carries the saved date, its formatted day, Title, full Notes, Tags, status and row attention', () => {
  const attention = [
    { text: 'Later', icon: 'later', iconOnly: true },
    { text: 'Work', tone: 'muted' },
  ];
  const projection = item({ title: 'Week 12', notes: '# Week 12\n\n- shipped **A**\n- [docs](https://example.test/docs)', status: 'completed',
    tags: [{ id: id(2), name: 'Digest', path: 'Reading/Digest' }] }, { attention });
  assert.equal(projection.id, id(10));
  assert.equal(projection.date, '2026-10-01T00:00:00.000Z');
  assert.equal(projection.day, 'Thu, Oct 1, 2026');
  assert.equal(projection.title, 'Week 12');
  assert.equal(projection.status, 'completed');
  assert.equal(projection.statusLabel, 'Done');
  assert.equal(projection.active, false);
  assert.deepEqual(projection.tags, [{ id: id(2), label: 'Reading/Digest' }]);
  assert.deepEqual(projection.attention, attention);
  assert.equal(projection.collaboration, null);
  assert.equal(projection.notes[0].kind, 'heading');
  assert.equal(projection.notes[0].children[0].text, 'Week 12');
  assert.equal(projection.notes.find(block => block.kind === 'list').items.length, 2);
  assert.equal(JSON.stringify(projection.notes).includes('https://example.test/docs'), true);
  assert.equal(item({ status: 'dropped' }).statusLabel, 'Dropped');
  assert.equal(item({ status: 'on-hold' }).statusLabel, 'Waiting');
  assert.equal(item().statusLabel, '', 'an ordinary open Action adds no status label');
});

test('an item signature follows everything it renders, including the host day, open selection and row attention', () => {
  assert.equal(item({ notes: 'same' }).signature, item({ notes: 'same' }).signature);
  assert.notEqual(item({ notes: 'same' }).signature, item({ notes: 'changed' }).signature);
  assert.notEqual(item().signature, item({}, { dateField: 'due_at' }).signature);
  assert.notEqual(item().signature, item({ status: 'completed' }).signature);
  assert.notEqual(item().signature, item({}, { day: 'Fri, Oct 2, 2026' }).signature, 'a host timezone change re-renders the day');
  assert.notEqual(item().signature, item({}, { active: true }).signature, 'the open selection re-renders the item');
  assert.notEqual(item().signature, item({}, { attention: [{ text: 'Later', icon: 'later', iconOnly: true }] }).signature,
    'a row attention change re-renders the item');
  const collaboration = { kind: 'proposal', icon: 'proposal', tone: 'accent', label: 'Proposal to review' };
  assert.notEqual(item().signature, item({}, { collaboration }).signature, 'supplied collaboration attention enters the signature');
});

test('the outline exposes the Timeline date field only for a timeline perspective and keeps the evaluated order', () => {
  const navigation = createNavigationModel(), outline = createOutlineModel(navigation);
  const row = (overrides) => ({
    id: id(11), type: 'action', title: 'Second', notes: 'b', status: 'active', parent_id: null, project_id: null,
    due_at: null, defer_until: null, flagged: false, order: 0, project_order: null, revision: 1,
    created_at: '2026-10-02T00:00:00.000Z', updated_at: '2026-10-02T00:00:00.000Z', description: '', metadata: '',
    provenance: { created_by: null, updated_by: null }, tags: [], is_deferred: false, ...overrides,
  });
  const snapshot = {
    actions: [row({ id: id(12), order: 1, title: 'First', notes: 'a', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z' }), row({ id: id(11), order: 0 })],
    projects: [], tags: [], assignments: [], retrieved_at: '2026-10-03T00:00:00.000Z',
    perspectives: [
      { type: null, view: 'timeline', definition: { id: id(1), name: 'Reading', description: '', revision: 1,
        created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z', definition_version: 2,
        query: { order_by: [{ field: 'created_at', direction: 'desc' }] } } },
      { type: null, definition: { id: id(2), name: 'Plain', description: '', revision: 1,
        created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z', definition_version: 2,
        query: { order_by: [{ field: 'created_at', direction: 'desc' }] } } },
    ],
  };
  const reading = outline.project({ snapshot, navigation: { ...navigation.initial(), view: 'perspective', perspectiveId: id(1) } });
  assert.equal(reading.timeline, 'created_at');
  assert.deepEqual(reading.entries.filter(entry => entry.kind === 'action').map(entry => entry.key), [id(11), id(12)]);
  assert.equal(reading.presentation.timeline, 'created_at');
  assert.equal(reading.presentation.actions[0].created_at, '2026-10-02T00:00:00.000Z');
  assert.match(reading.presentation.summary, /View: reading Timeline/);
  const plain = outline.project({ snapshot, navigation: { ...navigation.initial(), view: 'perspective', perspectiveId: id(2) } });
  assert.equal(plain.timeline, null);
  assert.doesNotMatch(plain.presentation.summary, /View:/);
  assert.deepEqual(plain.entries.filter(entry => entry.kind === 'action').map(entry => entry.key), [id(11), id(12)]);
  assert.equal(outline.project({ snapshot, navigation: navigation.initial() }).timeline, null, 'any other view stays an ordinary list');
  assert.equal(timelineDateField(saved({ query: { order_by: [{ field: 'due_at', direction: 'asc' }] } })), null);
});
