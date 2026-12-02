import test from 'node:test';
import assert from 'node:assert/strict';
import {createRichTextCache} from '../../lib/ui/model/rich-text.ts';
import {createOutlineModel} from '../../lib/ui/model/outline.ts';
import {createNavigationModel, timelineDateField} from '../../lib/ui/model/navigation.ts';
import {projectTimelineItem, timelineItemDate} from '../../lib/ui/model/timeline.ts';
import {actionCollaborationStatus} from '../../lib/ui/model/collaboration.ts';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const richText = createRichTextCache();
const item = (overrides = {}, input = {}) => projectTimelineItem({action: action(overrides), dateField: 'created_at', richText, collaboration: null, day: 'Thu, Oct 1, 2026', active: false, ...input});
const action = (overrides = {}) => ({id: id(10), title: 'Digest', notes: '', status: 'active', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z', due_at: null, defer_until: null, ...overrides});
const collaboration = (overrides = {}) => actionCollaborationStatus([{id: id(90), action_id: id(10), stop_requested: false, outcome: 'none', decision: 'pending', progress: 'not_started', next_actor: 'user', ...overrides}], id(10), 'active');

test('the Timeline date is the leading date sort key, or the creation time when the saved order has none', () => {
  assert.equal(timelineDateField({id: id(1), name: 'List', definition_version: 2, query: {order_by: [{field: 'created_at', direction: 'desc'}]}}), null);
  assert.equal(timelineDateField({id: id(1), name: 'Default', view: 'timeline', definition_version: 1, filter: {}}), 'created_at');
  assert.equal(timelineDateField({id: id(1), name: 'No order', view: 'timeline', definition_version: 2, query: {}}), 'created_at');
  assert.equal(timelineDateField({id: id(1), name: 'Title first', view: 'timeline', definition_version: 2, query: {order_by: [{field: 'title', direction: 'asc'}]}}), 'created_at');
  for (const field of ['due_at', 'defer_until', 'created_at', 'updated_at']) {
    assert.equal(timelineDateField({id: id(1), name: field, view: 'timeline', definition_version: 2, query: {order_by: [{field, direction: 'desc'}, {field: 'title', direction: 'asc'}]}}), field);
  }
  assert.equal(timelineItemDate(action({due_at: '2026-11-01T09:00:00.000Z'}), 'due_at'), '2026-11-01T09:00:00.000Z');
});

test('an item whose date column is empty carries no date instead of the creation time', () => {
  assert.equal(timelineItemDate(action(), 'due_at'), null);
  assert.equal(timelineItemDate(action({defer_until: null}), 'defer_until'), null);
  const undated = item({due_at: null}, {dateField: 'due_at', day: 'Thu, Oct 1, 2026'});
  assert.equal(undated.date, null);
  assert.equal(undated.day, '', 'a caller-supplied day never labels another columns date');
  assert.equal(item({}, {dateField: 'created_at'}).date, '2026-10-01T00:00:00.000Z');
});

test('a Timeline item carries the saved date, its formatted day, Title, full Notes, Tags and status for reading', () => {
  const projection = item({title: 'Week 12', notes: '# Week 12\n\n- shipped **A**\n- [docs](https://example.test/docs)', status: 'completed', tags: [{id: id(2), name: 'Digest', path: 'Reading/Digest'}]});
  assert.equal(projection.id, id(10));
  assert.equal(projection.date, '2026-10-01T00:00:00.000Z');
  assert.equal(projection.day, 'Thu, Oct 1, 2026');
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
  assert.equal(item().collaboration, null, 'an Action without collaboration records shows no collaboration status');
});

test('a Timeline item carries the same collaboration status the Action row shows for that Action', () => {
  const proposal = collaboration();
  assert.deepEqual(proposal, {kind: 'proposal', icon: 'proposal', tone: 'accent', label: 'Proposal to review'});
  assert.deepEqual(item({}, {collaboration: proposal}).collaboration, proposal);
  assert.deepEqual(collaboration({decision: 'accepted', progress: 'waiting', next_actor: 'user'}), {kind: 'reply', icon: 'reply', tone: 'attention', label: 'Your response is needed'});
  assert.deepEqual(collaboration({decision: 'accepted', progress: 'running', stop_requested: true}), {kind: 'alert', icon: 'alert', tone: 'attention', label: 'Stop requested — awaiting confirmation'});
  assert.deepEqual(collaboration({decision: 'accepted', progress: 'reported', outcome: 'unknown'}), {kind: 'alert', icon: 'alert', tone: 'attention', label: 'Outcome unknown — verify before retrying'});
});

test('an item signature follows everything it renders, including the host day, the open selection and collaboration', () => {
  assert.equal(item({notes: 'same'}).signature, item({notes: 'same'}).signature);
  assert.notEqual(item({notes: 'same'}).signature, item({notes: 'changed'}).signature);
  assert.notEqual(item().signature, item({}, {dateField: 'due_at'}).signature);
  assert.notEqual(item().signature, item({status: 'completed'}).signature);
  assert.notEqual(item().signature, item({}, {day: 'Fri, Oct 2, 2026'}).signature, 'a host timezone change re-renders the day');
  assert.notEqual(item().signature, item({}, {active: true}).signature, 'the open selection re-renders the item');
  assert.notEqual(item().signature, item({}, {collaboration: collaboration()}).signature, 'a collaboration change re-renders the item');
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
  assert.equal(reading.presentation.actions[0].created_at, '2026-10-02T00:00:00.000Z');
  const plain = outline.project({snapshot, navigation: {...navigation.initial(), view: 'perspective', perspectiveId: id(2)}});
  assert.equal(plain.timeline, null);
  assert.deepEqual(plain.entries.filter(entry => entry.kind === 'action').map(entry => entry.key), [id(11), id(10)]);
  assert.equal(outline.project({snapshot, navigation: navigation.initial()}).timeline, null, 'any other view stays an ordinary list');
});
