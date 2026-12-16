import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const item = {
  id: '11111111-1111-4111-8111-111111111111', type: 'action', title: 'Synthetic item', status: 'active', notes: 'Original', order: 0, parent_id: null, project_id: null,
};
const html = readFileSync(new URL('../../web/item-worker/index.html', import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('wrangler/package.json'))('esbuild');
const { outputFiles: [browser] } = await build({ bundle: true, write: false, format: 'iife', platform: 'browser',
  entryPoints: [fileURLToPath(new URL('../../web/item-worker/browser.js', import.meta.url))] });
const script = browser.text;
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
    if (url === '/api/session') return response({ store_scope: 'synthetic', csrf_token: 'csrf', can_write: true });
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

test('the standard view sorts the accumulated pages while the cursor follows the transport', async t => {
  const dom = new JSDOM(html, { url: 'https://items.example.test/', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = key => window.document.getElementById(key);
  const viewTitles = () => [...$('items').querySelectorAll('button')].map(node => node.textContent);
  const place = (id, title, order, parent_id = null) => ({ ...item, id, title, order, parent_id, project_id: null });
  const pages = [
    [place('a', 'Child', 0, 'c'), place('b', 'Other root', 1)],
    [place('d', 'Last root', 2), place('c', 'Parent', 0)],
  ];
  const requests = [];
  const response = data => new Response(JSON.stringify(data));
  window.fetch = async (url, options) => {
    if (url === '/api/session') return response({ store_scope: 'synthetic', csrf_token: 'csrf', can_write: true });
    const { name, arguments: args } = JSON.parse(options.body);
    if (name === 'list_item_perspectives') return response({ perspectives: [{ definition: { id: 'saved', name: 'Saved View' } }] });
    if (name === 'query_item_perspective') {
      assert.deepEqual(args, { id: 'saved' });
      return response({ items: [pages[1][0], pages[0][1]], revision: 7 });
    }
    assert.equal(name, 'list_items');
    requests.push(args);
    const index = Number(Boolean(args.after_id));
    return response({ items: pages[index], revision: 7, next_id: index ? null : 'b', change_cursor: 'source-cursor' });
  };
  window.eval(script);
  await nextTurn();
  assert.deepEqual(viewTitles(), ['Child', 'Other root']);
  $('next').click();
  await nextTurn();
  assert.deepEqual(requests[1], { inbox: false, after_id: 'b', snapshot_cursor: 'source-cursor' });
  assert.deepEqual(viewTitles(), ['Parent', 'Child', 'Other root', 'Last root']);
  assert.equal($('next').hidden, true);
  $('perspective').value = 'saved';
  $('perspective').dispatchEvent(new window.Event('change'));
  await nextTurn();
  assert.deepEqual(viewTitles(), ['Last root', 'Other root']);
});
