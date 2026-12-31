import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchItemMcp, itemServer } from '../../lib/mcp/item-dispatcher.ts';

const V = '2026-07-28';
const LEGACY = ['2025-03-26', '2025-06-18', '2025-11-25'];
const appHtml = '<!doctype html><title>Synthetic app</title>';
const invoke = async name => ({ read: name });
const meta = { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {} };
const modern = (method, params = {}, name) => dispatchItemMcp({ jsonrpc: '2.0', id: 7, method, params: { _meta: meta, ...params } },
  invoke, true, { protocolVersion: V, method, name }, appHtml);
const legacy = (version, method, params = {}) => dispatchItemMcp({ jsonrpc: '2.0', id: 7, method, params },
  invoke, true, { protocolVersion: version }, appHtml);
const errorOf = reply => [reply.status, reply.body.error?.code];
const cacheable = [
  ['server/discover', {}],
  ['tools/list', {}],
  ['resources/list', {}],
  ['resources/templates/list', {}],
  ['resources/read', { uri: 'item-state://current' }],
  ['resources/read', { uri: 'ui://action-tools/items' }],
];

test('2026-07-28 discover, list and read results are complete, uncached-private and identify the server', async () => {
  for (const [method, params] of cacheable) {
    const reply = await modern(method, params, params.uri);
    assert.equal(reply.status, 200, method);
    const { resultType, ttlMs, cacheScope, _meta } = reply.body.result;
    assert.deepEqual({ resultType, ttlMs, cacheScope }, { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }, `${method} ${params.uri ?? ''}`);
    assert.deepEqual(_meta, { 'io.modelcontextprotocol/serverInfo': itemServer }, method);
  }
  assert.deepEqual((await modern('resources/templates/list')).body.result.resourceTemplates, []);
  assert.deepEqual(errorOf(await modern('resources/read', { uri: 'item-state://unknown' }, 'item-state://unknown')), [200, -32602]);
});

test('2026-07-28 lists and reads carry the legacy content', async () => {
  for (const [method, params, key] of [['tools/list', {}, 'tools'], ['resources/list', {}, 'resources'],
    ['resources/read', { uri: 'item-state://current' }, 'contents'], ['resources/read', { uri: 'ui://action-tools/items' }, 'contents']])
    assert.deepEqual((await modern(method, params, params.uri)).body.result[key], (await legacy(LEGACY[2], method, params)).body.result[key], method);
});

test('2026-07-28 methods outside the stateless set return 404 Method not found', async () => {
  for (const [method, params] of [['ping', {}], ['initialize', {}], ['resources/subscribe', { uri: 'item-state://current' }], ['prompts/list', {}]])
    assert.deepEqual(errorOf(await modern(method, params)), [404, -32601], method);
});

test('legacy revisions keep results without stateless fields and add no resource templates', async () => {
  for (const version of LEGACY) {
    for (const [method, params] of [['initialize', { protocolVersion: version }], ['ping', {}], ...cacheable.filter(([method]) => method.startsWith('tools/') || method === 'resources/list' || method === 'resources/read')]) {
      const reply = await legacy(version, method, params);
      assert.equal(reply.status, 200, `${version} ${method}`);
      for (const field of ['resultType', 'ttlMs', 'cacheScope', '_meta'])
        assert.equal(Object.hasOwn(reply.body.result, field), false, `${version} ${method} ${field}`);
    }
    for (const method of ['resources/templates/list', 'server/discover', 'prompts/list'])
      assert.deepEqual(errorOf(await legacy(version, method)), [200, -32601], `${version} ${method}`);
  }
});
