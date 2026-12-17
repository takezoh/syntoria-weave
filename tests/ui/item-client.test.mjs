import test from 'node:test';
import assert from 'node:assert/strict';
import {createItemUiCall} from '../helpers/item-ui-call.mjs';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('the Item read follows every page under one revision and returns each Item once in view order', async () => {
  // More Items than one page holds, so the read must follow the page cursor under one snapshot revision.
  const actions = Array.from({length: 120}, (_, index) => ({id: uuid(index + 1), title: 'Item ' + index, order: index, status: 'active', parent_id: null, project_id: null}));
  const {call} = await createItemUiCall({actions});
  const read = await call('read_items');
  assert.equal(read.actions.length, 120);
  assert.equal(new Set(read.actions.map(row => row.id)).size, 120);
  assert.deepEqual(read.actions.map(row => row.id), actions.map(row => row.id));
  assert.equal(read.revision, (await call('read_items')).revision);
});
