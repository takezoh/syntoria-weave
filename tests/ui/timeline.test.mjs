import test from 'node:test';
import assert from 'node:assert/strict';
import {createRichTextCache} from '../../lib/ui/model/rich-text.ts';
import {createOutlineModel} from '../../lib/ui/model/outline.ts';
import {createNavigationModel, timelineDateField} from '../../lib/ui/model/navigation.ts';
import {projectTimelineItem, timelineItemDate} from '../../lib/ui/model/timeline.ts';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const richText = createRichTextCache();
const item = (overrides = {}, input = {}) => projectTimelineItem({action: action(overrides), dateField: 'created_at', richText, day: 'Thu, Oct 1', active: false, ...input});
const action = (overrides = {}) => ({id: id(10), title: 'Digest', notes: '', status: 'active', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z', due_at: null, defer_until: null, ...overrides});

test('the Timeline date is the leading date sort key, or the creation time when the saved order has none', () => {
  assert.equal(timelineDateField({id: id(1), name: 'List', definition_version: 2, query: {order_by: [{field: 'created_at', direction: 'desc'}]}}), null);
  assert.equal(timelineDateField({id: id(1), name: 'Default', view: 'timeline', definition_version: 1, filter: {}}), 'created_at');
  assert.equal(timelineDateField({id: id(1), name: 'No order', view: 'timeline', definition_version: 2, query: {}}), 'created_at');
  assert.equal(timelineDateField({id: id(1), name: 'Title first', view: 'timeline', definition_version: 2, query: {order_by: [{field: 'title', direction: 'asc'}]}}), 'created_at');
  for (const field of ['due_at', 'defer_until', 'created_at', 'updated_at']) {
    assert.equal(timelineDateField({id: id(1), name: field, view: 'timeline', definition_version: 2, query: {order_by: [{field, direction: 'desc'}, {field: 'title', direction: 'asc'}]}}), field);
  }
  assert.equal(timelineItemDate(action({due_at: '2026-11-01T09:00:00.000Z'}), 'due_at'), '2026-11-01T09:00:00.000Z');
  assert.equal(timelineItemDate(action(), 'due_at'), '2026-10-01T00:00:00.000Z', 'an empty date column falls back to the creation time');
});

test('a Timeline item carries the saved date, its formatted day, Title, full Notes, Tags and status for reading', () => {
  const projection = item({title: 'Week 12', notes: '# Week 12\n\n- shipped **A**\n- [docs](https://example.test/docs)', status: 'completed', tags: [{id: id(2), name: 'Digest', path: 'Reading/Digest'}]});
  assert.equal(projection.id, id(10));
  assert.equal(projection.date, '2026-10-01T00:00:00.000Z');
  assert.equal(projection.day, 'Thu, Oct 1');
  assert.equal(projection.title, 'Week 12');
  assert.equal(projection.status, 'completed');
  assert.equal(projection.statusLabel, 'Done');
  assert.equal(projection.active, false);
  assert.deepEqual(projection.tags, [{id: id(2), label: 'Reading/Digest'}]);
  assert.equal(projection.notes[0].kind, 'heading');
  assert.equal(projection.notes[0].children[0].text, 'Week 12');
  assert.equal(projection.notes.find(block => block.kind === 'list').items.length, 2);
  assert.equal(JSON.stringify(projection.notes).includes('https://example.test/docs'), true);
  assert.equal(item({status: 'dropped'}).statusLabel, 'Dropped');
  assert.equal(item({status: 'on-hold'}).statusLabel, 'Waiting');
  assert.equal(item().statusLabel, '', 'an ordinary open Action adds no status label');
});

test('an item signature follows everything it renders, including the host day and the open selection', () => {
  assert.equal(item({notes: 'same'}).signature, item({notes: 'same'}).signature);
  assert.notEqual(item({notes: 'same'}).signature, item({notes: 'changed'}).signature);
  assert.notEqual(item().signature, item({}, {dateField: 'due_at'}).signature);
  assert.notEqual(item().signature, item({status: 'completed'}).signature);
  assert.notEqual(item().signature, item({}, {day: 'Fri, Oct 2'}).signature, 'a host timezone change re-renders the day');
  assert.notEqual(item().signature, item({}, {active: true}).signature, 'the open selection re-renders the item');
});

test('the outline exposes the Timeline date field only for a timeline perspective and keeps the evaluated order', () => {
  const navigation = createNavigationModel(), outline = createOutlineModel(navigation);
  const snapshot = {
    actions: [action({id: id(11), title: 'Second', notes: 'b', created_at: '2026-10-02T00:00:00.000Z', is_deferred: false}), action({id: id(10), title: 'First', notes: 'a', is_deferred: false})],
    projects: [], tags: [], perspectives: [
      {id: id(1), name: 'Reading', view: 'timeline', definition_version: 2, query: {order_by: [{field: 'created_at', direction: 'desc'}]}},
      {id: id(2), name: 'Plain', definition_version: 2, query: {order_by: [{field: 'created_at', direction: 'desc'}]}},
    ],
  };
  const reading = outline.project({snapshot, navigation: {...navigation.initial(), view: 'perspective', perspectiveId: id(1)}});
  assert.equal(reading.timeline, 'created_at');
  assert.deepEqual(reading.entries.filter(entry => entry.kind === 'action').map(entry => entry.key), [id(11), id(10)]);
  assert.equal(reading.presentation.timeline, 'created_at');
  const plain = outline.project({snapshot, navigation: {...navigation.initial(), view: 'perspective', perspectiveId: id(2)}});
  assert.equal(plain.timeline, null);
  assert.deepEqual(plain.entries.filter(entry => entry.kind === 'action').map(entry => entry.key), [id(11), id(10)]);
  assert.equal(outline.project({snapshot, navigation: navigation.initial()}).timeline, null, 'any other view stays an ordinary list');
});
