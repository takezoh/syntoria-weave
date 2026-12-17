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
    id: uuid(1), title: 'Comments action', notes: '', revision: 1,
    created_at: '2026-10-01T12:00:00.000Z', updated_at: '2026-10-01T14:30:00.000Z',
    status: 'active', view: 'normal', parent_id: null, due_at: null, defer_until: null,
    defer_reasons: [], order: 0, flagged: false, project_id: null,
  };
  const project = {id: uuid(20), name: 'Comments project', description: '', parent_id: null, order: 0};
  const tag = {id: uuid(30), name: 'Comment tag', order: 0};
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
    async seedComments(comments) { const host = await hostReady; await host.commitRows(comments.map(comment => ({table: 'comments', before: null, after: comment}))); },
  };
}

const commentRow = (f, id) => f.dom.window.document.querySelector(`#actionComments .comment-item[data-comment-id="${id}"]`);

test('Comments render as a flat chronological list, paginate, preserve the draft across refresh, and hide for Tags', async t => {
  const f = createFixture(); t.after(() => f.dom.window.close()); await settle();
  const comments = [];
  for (let n = 1; n <= 27; n++) comments.push({
    id: uuid(100 - n), item_id: f.action.id, text: n === 3 ? 'Literal <img src=x onerror=alert(1)> text' : 'Comment ' + n,
    author: {id: n === 2 ? 'bot' : 'owner', kind: n === 2 ? 'bot' : 'user'},
    created_at: `2026-10-03T00:${String(n).padStart(2, '0')}:00.000Z`, revision: 1,
  });
  await f.seedComments(comments);
  const d = f.dom.window.document;
  d.getElementById('refresh').click(); await settle();
  f.selectAction(); await settle();
  const section = d.getElementById('actionComments');
  assert.equal(section.hidden, false);
  assert.equal(d.getElementById('catalogComments').hidden, true);
  assert.equal(section.querySelector('h4').textContent, 'Comments');
  assert.equal(section.querySelectorAll('.comment-item').length, 25);
  assert.deepEqual([...section.querySelectorAll('.comment-text')].slice(0, 3).map(row => row.textContent),
    ['Comment 1', 'Comment 2', 'Literal <img src=x onerror=alert(1)> text']);
  assert.equal(section.querySelector('.comment-item img'), null);
  assert.equal(section.querySelector('.comment-item[data-depth]'), null);
  assert.equal(commentRow(f, uuid(98)).querySelector('.comment-author').textContent, 'AI');
  assert.equal(commentRow(f, uuid(99)).querySelector('.comment-author').textContent, 'You');
  assert.ok(commentRow(f, uuid(97)).querySelector('.comment-time').textContent.length > 0);
  assert.equal(commentRow(f, uuid(97)).querySelector('.comment-time').getAttribute('datetime'), '2026-10-03T00:03:00.000Z');
  const more = section.querySelector('.comment-more');
  assert.equal(more.hidden, false);
  more.click(); await settle();
  assert.equal(section.querySelectorAll('.comment-item').length, 27);
  assert.equal(more.hidden, true);
  assert.deepEqual([...section.querySelectorAll('.comment-text')].map(row => row.textContent).slice(-2), ['Comment 26', 'Comment 27']);

  const input = section.querySelector('.comment-input');
  f.input(input, '  Draft comment\nsecond line  ');
  await settle();
  assert.equal(d.querySelector('#actionComments .comment-input'), input, 'the composer node is retained');
  d.getElementById('refresh').click(); await settle();
  assert.equal(d.querySelector('#actionComments .comment-input').value, '  Draft comment\nsecond line  ');
  f.dom.window.dispatchEvent(new f.dom.window.MessageEvent('message', {source: f.dom.window, data: {jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {theme: 'dark'}}}));
  assert.equal(d.querySelector('#actionComments .comment-input').value, '  Draft comment\nsecond line  ');

  f.selectTag(); await settle();
  assert.equal(d.getElementById('actionComments').hidden, true);
  assert.equal(d.getElementById('catalogComments').hidden, true);
});

test('Comment posting works for Actions and Projects and keeps invalid input from writing', async t => {
  const f = createFixture(); t.after(() => f.dom.window.close()); await settle();
  const d = f.dom.window.document;
  f.selectAction(); await settle();
  const section = d.getElementById('actionComments');
  const input = section.querySelector('.comment-input');
  const submit = section.querySelector('.comment-post-button');
  assert.equal(section.querySelector('.comment-status').textContent, 'No comments yet.');
  assert.equal(submit.disabled, true);
  f.input(input, '   ');
  assert.equal(submit.disabled, true);
  assert.match(section.querySelector('.comment-validation').textContent, /Write a comment/);
  f.input(input, '  First comment  ');
  assert.equal(submit.disabled, false);
  assert.equal(section.querySelector('.comment-validation').hidden, true);
  submit.click(); await settle();
  assert.equal(section.querySelectorAll('.comment-item').length, 1);
  assert.equal(section.querySelector('.comment-text').textContent, '  First comment  ');
  assert.equal(section.querySelector('.comment-author').textContent, 'You');
  assert.equal(section.querySelector('.comment-item[data-depth]'), null);
  assert.equal(input.value, '');
  const host = await f.hostReady;
  const first = (await host.invoke('list_item_comments', {item_id: f.action.id})).structuredContent.comments[0];
  assert.equal(first.text, '  First comment  ');
  assert.deepEqual(first.author, {id: 'owner', kind: 'user'});
  assert.equal(Object.hasOwn(first, 'reply_to'), false);

  f.input(input, 'Second comment');
  submit.click(); await settle();
  assert.deepEqual([...section.querySelectorAll('.comment-text')].map(row => row.textContent), ['  First comment  ', 'Second comment']);
  const stored = (await host.invoke('list_item_comments', {item_id: f.action.id})).structuredContent.comments;
  assert.equal(stored.length, 2);

  f.selectProject(); await settle();
  assert.equal(d.getElementById('actionComments').hidden, true);
  const projectSection = d.getElementById('catalogComments');
  assert.equal(projectSection.hidden, false);
  const projectInput = projectSection.querySelector('.comment-input');
  f.input(projectInput, 'Project comment');
  projectSection.querySelector('.comment-post-button').click(); await settle();
  assert.equal(projectSection.querySelectorAll('.comment-item').length, 1);
  assert.equal(projectSection.querySelector('.comment-text').textContent, 'Project comment');
  const projectComments = (await host.invoke('list_item_comments', {item_id: f.project.id})).structuredContent.comments;
  assert.equal(projectComments.length, 1);
  assert.equal(projectComments[0].text, 'Project comment');

  f.selectTag(); await settle();
  assert.equal(d.getElementById('actionComments').hidden, true);
  assert.equal(d.getElementById('catalogComments').hidden, true);
});

test('an unknown Comment post keeps the draft in the DOM and retries the exact Item change once', async t => {
  const f = createFixture(verificationWidgetHtml); t.after(() => f.dom.window.close()); await settle();
  const d = f.dom.window.document;
  f.selectAction(); await settle();
  const section = d.getElementById('actionComments');
  const input = section.querySelector('.comment-input');
  f.input(input, ' Uncertain comment ');
  d.getElementById('discardNext').checked = true;
  section.querySelector('.comment-post-button').click(); await settle();
  for (const timer of [...f.timers.values()]) timer();
  await settle();
  assert.equal(d.getElementById('unknown').hidden, false);
  assert.equal(section.querySelectorAll('.comment-item').length, 0);
  assert.equal(section.querySelector('.comment-input').value, ' Uncertain comment ');
  const first = f.requests.filter(request => request.name === 'apply_item_change');
  assert.equal(first.length, 1);
  assert.equal(first[0].args.change.kind, 'post_comment');
  assert.equal(Object.hasOwn(first[0].args.change, 'reply_to'), false);
  d.getElementById('retry').click(); await settle();
  assert.equal(d.getElementById('unknown').hidden, true);
  assert.equal(section.querySelectorAll('.comment-item').length, 1);
  assert.equal(section.querySelector('.comment-text').textContent, ' Uncertain comment ');
  assert.equal(section.querySelector('.comment-input').value, '');
  const writes = f.requests.filter(request => request.name === 'apply_item_change');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].args, writes[0].args);
});
