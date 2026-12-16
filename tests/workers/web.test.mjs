import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const item = {
  id: '11111111-1111-4111-8111-111111111111', type: 'action', title: 'Synthetic item', status: 'active', notes: 'Original',
};
const html = readFileSync(new URL('../../web/item-worker/index.html', import.meta.url), 'utf8');
const readScript = name => readFileSync(new URL('../../web/item-worker/' + name, import.meta.url), 'utf8');
const script = readScript('items.js').replace('export function', 'function')
  + readScript('browser.js').replace(/^import.*\n/u, '');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('the Web relay retains a draft across refresh and retries an unknown outcome with the exact request', async t => {
  const dom = new JSDOM(html, { url: 'https://items.example.test/', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = key => window.document.getElementById(key);
  const writes = [];
  let revision = 1;
  let reported = item;
  const response = data => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  window.fetch = async (url, options) => {
    if (url === '/api/session') return response({ account_scope: 'synthetic', csrf_token: 'csrf', can_write: true });
    const { name, arguments: args } = JSON.parse(options.body);
    if (name === 'list_item_perspectives') return response({ perspectives: [] });
    if (name === 'list_items') return response({ items: [reported], revision, next_id: null, change_cursor: 'cursor' });
    if (name === 'list_item_thread') return response({ posts: [], next_id: null });
    if (name === 'apply_item_change') {
      writes.push(args);
      if (writes.length === 1) throw new TypeError('Synthetic missing response');
      reported = { ...item, ...args.change };
      return response({ operation_id: args.operation_id, revision, undo_of: null, changes: [{ table: 'items', after: reported }] });
    }
    throw new Error('Unexpected call ' + name);
  };
  window.eval(script);
  await nextTurn();
  $('items').querySelector('button').click();
  await nextTurn();
  const form = $('edit');
  form.elements.notes.value = 'Unpublished edit';
  form.elements.type.value = 'project';
  revision = 2;
  $('refresh').click();
  await nextTurn();
  assert.equal(form.elements.notes.value, 'Unpublished edit');
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await nextTurn();
  assert.equal(writes[0].expected_revision, 1);
  assert.equal(writes[0].change.id, item.id);
  assert.equal(writes[0].change.type, 'project');
  assert.equal(form.elements.notes.value, 'Unpublished edit');
  assert.equal($('retry').hidden, false);
  $('retry').click();
  await nextTurn();
  assert.deepEqual(writes[1], writes[0]);
  assert.equal($('retry').hidden, true);
  assert.equal($('undo').hidden, false);
  assert.equal($('items').children.length, 1);
  assert.match($('items').textContent, /project/);
});
