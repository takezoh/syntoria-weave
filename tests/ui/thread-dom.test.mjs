import test from 'node:test';
import {JSDOM} from 'jsdom';
import {webcrypto} from 'node:crypto';
import {TextDecoder, TextEncoder} from 'node:util';
import assert from 'node:assert/strict';
import {widgetHtml} from '../../lib/widget.ts';
import {verificationWidgetHtml} from '../../lib/verification-widget.ts';
import {createItemWidgetHost} from '../helpers/item-widget-host.mjs';

const settle = async () => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setTimeout(resolve, 20)); };
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function createFixture(html = widgetHtml, options = {}) {
  const action = {
    id: uuid(1), title: 'Threaded action', notes: '', revision: 1,
    created_at: '2026-10-01T12:00:00.000Z', updated_at: '2026-10-01T14:30:00.000Z',
    status: 'active', view: 'normal', parent_id: null, due_at: null, defer_until: null,
    defer_reasons: [], order: 0, flagged: false, project_id: null,
  };
  const project = {id: uuid(20), name: 'Threaded project', description: '', parent_id: null, order: 0};
  const tag = {id: uuid(30), name: 'Thread tag', order: 0};
  const state = {schemaVersion: 2, revision: 1, projects: [project], tags: [tag], perspectives: [], actions: [action], retrieved_at: '2026-10-01T00:00:00Z'};
  const requests = [], hostResponses = [], timers = new Map();
  const hostReady = createItemWidgetHost(state);
  const dom = new JSDOM(html, {url: 'https://fictional.invalid', runScripts: 'dangerously', beforeParse(w) {
    if (!w.crypto?.subtle) Object.defineProperty(w, 'crypto', {configurable: true, value: webcrypto});
    if (!w.TextEncoder) w.TextEncoder = TextEncoder;
    if (!w.TextDecoder) w.TextDecoder = TextDecoder;
    w.requestAnimationFrame = callback => w.setTimeout(callback, 0);
    w.cancelAnimationFrame = id => w.clearTimeout(id);
    w.matchMedia = options.matchMedia ?? (() => ({matches: false}));
    const timeout = w.setTimeout.bind(w), clear = w.clearTimeout.bind(w);
    let timer = 100;
    w.setTimeout = (fn, ms) => { if (ms === 20000 || ms === 500) { const n = ++timer; timers.set(n, fn); return n; } return timeout(fn, ms); };
    w.clearTimeout = n => { timers.delete(n); clear(n); };
    w.confirm = () => true;
    const reply = (id, result) => queueMicrotask(() => w.dispatchEvent(new w.MessageEvent('message', {source: w, data: {jsonrpc: '2.0', id, result}})));
    w.postMessage = message => {
      if (typeof message.method !== 'string') { hostResponses.push(structuredClone(message)); return; }
      if (message.id == null) return;
      if (message.method === 'ui/initialize') { reply(message.id, options.initialize || {}); return; }
      if (message.method === 'ui/request-display-mode') { requests.push({method: message.method, args: structuredClone(message.params)}); reply(message.id, {mode: message.params.mode}); return; }
      if (message.method === 'ui/open-link') { requests.push({method: message.method, args: structuredClone(message.params)}); reply(message.id, {}); return; }
      if (message.method === 'web/sign-out') { requests.push({method: message.method}); reply(message.id, {}); return; }
      const {name, arguments: args} = message.params;
      requests.push({name, args: structuredClone(args)});
      hostReady.then(host => host.invoke(name, args)).then(result => reply(message.id, w.JSON.parse(JSON.stringify(result))));
    };
  }});
  const d = dom.window.document;
  return {
    dom, state, requests, hostReady, timers, action, project, tag,
    selectAction() { d.querySelector(`[data-action-id="${action.id}"] .action-select`).click(); },
    selectProject() { d.querySelector('[data-view="projects"]').click(); d.querySelector(`[data-catalog-id="${project.id}"] .catalog-select`).click(); },
    selectTag() { d.querySelector('[data-view="tags"]').click(); d.querySelector(`[data-catalog-id="${tag.id}"] .catalog-select`).click(); },
    input(node, value) { node.value = value; node.dispatchEvent(new dom.window.Event('input', {bubbles: true})); },
    async seedPosts(posts) { const host = await hostReady; await host.commitRows(posts.map(post => ({table: 'posts', before: null, after: post}))); },
  };
}

const postRow = (f, id) => f.dom.window.document.querySelector(`#actionThread .thread-post[data-post-id="${id}"]`);

test('Action Thread renders chronological nested posts, paginates, preserves draft and reply across refresh, and hides for Tags', async t => {
  const f = createFixture(); t.after(() => f.dom.window.close()); await settle();
  const posts = [];
  for (let n = 1; n <= 27; n++) posts.push({
    id: uuid(n), item_id: f.action.id, reply_to: n === 1 ? uuid(26) : null,
    text: n === 3 ? 'Literal <img src=x onerror=alert(1)> text' : n === 26 ? 'Parent on page two' : n === 1 ? 'Reply to page two' : 'Post ' + n,
    author: {id: n === 2 ? 'bot' : 'owner', kind: n === 2 ? 'bot' : 'user'},
    created_at: `2026-10-03T00:${String(n).padStart(2, '0')}:00.000Z`, revision: 1,
  });
  await f.seedPosts(posts);
  const d = f.dom.window.document;
  d.getElementById('refresh').click(); await settle();
  f.selectAction(); await settle();
  const thread = d.getElementById('actionThread');
  assert.equal(thread.hidden, false);
  assert.equal(d.getElementById('catalogThread').hidden, true);
  assert.equal(thread.querySelector('h4').textContent, 'Thread');
  assert.equal(thread.querySelectorAll('.thread-post').length, 25);
  assert.equal(postRow(f, uuid(1)).dataset.depth, '0');
  assert.match(postRow(f, uuid(1)).querySelector('.thread-reply-context').textContent, /earlier post/);
  assert.equal(postRow(f, uuid(2)).querySelector('.thread-author').textContent, 'AI');
  assert.equal(postRow(f, uuid(3)).querySelector('.thread-author').textContent, 'You');
  assert.equal(postRow(f, uuid(3)).querySelector('.thread-post-text').textContent, 'Literal <img src=x onerror=alert(1)> text');
  assert.equal(postRow(f, uuid(3)).querySelector('img'), null);
  assert.ok(postRow(f, uuid(3)).querySelector('.thread-time').textContent.length > 0);
  assert.equal(postRow(f, uuid(3)).querySelector('.thread-time').getAttribute('datetime'), '2026-10-03T00:03:00.000Z');
  const more = thread.querySelector('.thread-more');
  assert.equal(more.hidden, false);
  more.click(); await settle();
  assert.equal(thread.querySelectorAll('.thread-post').length, 27);
  assert.equal(more.hidden, true);
  assert.equal(postRow(f, uuid(1)).dataset.depth, '1');
  assert.equal(postRow(f, uuid(1)).querySelector('.thread-reply-context'), null);
  assert.equal(postRow(f, uuid(26)).dataset.depth, '0');

  postRow(f, uuid(26)).querySelector('.thread-reply-button').click();
  const replyBox = thread.querySelector('.thread-reply-target');
  assert.equal(replyBox.hidden, false);
  assert.equal(replyBox.querySelector('.thread-reply-text').textContent, 'Replying to You: Parent on page two');
  const input = thread.querySelector('.thread-input');
  f.input(input, '  Draft reply\nsecond line  ');
  await settle();
  assert.equal(d.querySelector('#actionThread .thread-input'), input, 'the composer node is retained');
  d.getElementById('refresh').click(); await settle();
  assert.equal(d.querySelector('#actionThread .thread-input').value, '  Draft reply\nsecond line  ');
  assert.equal(replyBox.hidden, false);
  f.dom.window.dispatchEvent(new f.dom.window.MessageEvent('message', {source: f.dom.window, data: {jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {theme: 'dark'}}}));
  assert.equal(d.querySelector('#actionThread .thread-input').value, '  Draft reply\nsecond line  ');
  thread.querySelector('.thread-cancel-reply').click();
  assert.equal(replyBox.hidden, true);

  f.selectTag(); await settle();
  assert.equal(d.getElementById('actionThread').hidden, true);
  assert.equal(d.getElementById('catalogThread').hidden, true);
});

test('Thread posting and replying works for Actions and Projects and keeps invalid input from writing', async t => {
  const f = createFixture(); t.after(() => f.dom.window.close()); await settle();
  const d = f.dom.window.document;
  f.selectAction(); await settle();
  const thread = d.getElementById('actionThread');
  const input = thread.querySelector('.thread-input');
  const submit = thread.querySelector('.thread-post-button');
  assert.equal(thread.querySelector('.thread-status').textContent, 'No posts yet.');
  assert.equal(submit.disabled, true);
  f.input(input, '   ');
  assert.equal(submit.disabled, true);
  assert.match(thread.querySelector('.thread-validation').textContent, /Write a post/);
  f.input(input, '  First post  ');
  assert.equal(submit.disabled, false);
  assert.equal(thread.querySelector('.thread-validation').hidden, true);
  submit.click(); await settle();
  assert.equal(thread.querySelectorAll('.thread-post').length, 1);
  assert.equal(thread.querySelector('.thread-post-text').textContent, '  First post  ');
  assert.equal(thread.querySelector('.thread-author').textContent, 'You');
  assert.equal(input.value, '');
  const host = await f.hostReady;
  const first = (await host.invoke('list_item_thread', {item_id: f.action.id})).structuredContent.posts[0];
  assert.equal(first.text, '  First post  ');
  assert.deepEqual(first.author, {id: 'owner', kind: 'user'});

  thread.querySelector('.thread-reply-button').click();
  assert.equal(thread.querySelector('.thread-reply-target').hidden, false);
  f.input(input, 'Reply body');
  submit.click(); await settle();
  const rows = [...thread.querySelectorAll('.thread-post')];
  assert.equal(rows.length, 2);
  assert.equal(rows[1].dataset.depth, '1');
  assert.equal(rows[1].querySelector('.thread-post-text').textContent, 'Reply body');
  assert.equal(thread.querySelector('.thread-reply-target').hidden, true);
  const stored = (await host.invoke('list_item_thread', {item_id: f.action.id})).structuredContent.posts;
  assert.equal(stored.length, 2);
  assert.equal(stored.find(row => row.text === 'Reply body').reply_to, first.id);

  f.selectProject(); await settle();
  assert.equal(d.getElementById('actionThread').hidden, true);
  const projectThread = d.getElementById('catalogThread');
  assert.equal(projectThread.hidden, false);
  const projectInput = projectThread.querySelector('.thread-input');
  f.input(projectInput, 'Project thread note');
  projectThread.querySelector('.thread-post-button').click(); await settle();
  assert.equal(projectThread.querySelectorAll('.thread-post').length, 1);
  assert.equal(projectThread.querySelector('.thread-post-text').textContent, 'Project thread note');
  const projectPosts = (await host.invoke('list_item_thread', {item_id: f.project.id})).structuredContent.posts;
  assert.equal(projectPosts.length, 1);
  assert.equal(projectPosts[0].text, 'Project thread note');

  f.selectTag(); await settle();
  assert.equal(d.getElementById('actionThread').hidden, true);
  assert.equal(d.getElementById('catalogThread').hidden, true);
});

test('an unknown Thread post keeps the draft in the DOM and retries the exact Item change once', async t => {
  const f = createFixture(verificationWidgetHtml); t.after(() => f.dom.window.close()); await settle();
  const d = f.dom.window.document;
  f.selectAction(); await settle();
  const thread = d.getElementById('actionThread');
  const input = thread.querySelector('.thread-input');
  f.input(input, ' Uncertain post ');
  d.getElementById('discardNext').checked = true;
  thread.querySelector('.thread-post-button').click(); await settle();
  for (const timer of [...f.timers.values()]) timer();
  await settle();
  assert.equal(d.getElementById('unknown').hidden, false);
  assert.equal(thread.querySelectorAll('.thread-post').length, 0);
  assert.equal(thread.querySelector('.thread-input').value, ' Uncertain post ');
  const first = f.requests.filter(request => request.name === 'apply_item_change');
  assert.equal(first.length, 1);
  d.getElementById('retry').click(); await settle();
  assert.equal(d.getElementById('unknown').hidden, true);
  assert.equal(thread.querySelectorAll('.thread-post').length, 1);
  assert.equal(thread.querySelector('.thread-post-text').textContent, ' Uncertain post ');
  assert.equal(thread.querySelector('.thread-input').value, '');
  const writes = f.requests.filter(request => request.name === 'apply_item_change');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].args, writes[0].args);
});
