import assert from 'node:assert/strict';
import test from 'node:test';
import { ITEM_STATE_URI, acceptedItemResources } from '../../lib/mcp/item-resources.ts';
import { itemCheckpointChanged, itemStreamFrames } from '../../lib/mcp/item-stream.ts';

const point = (revision, scope = 'account-one-epoch') => ({ revision, scope, change_cursor: scope + ':' + revision });

function fakeFeed(t) {
  const controller = new AbortController();
  let head = point(0);
  let time = 0;
  let currentReads = 0;
  const waiting = [];
  t.after(() => { controller.abort(); for (const sleep of waiting.splice(0)) sleep.resolve(); });
  const feed = {
    current: async () => { currentReads++; return head; },
    clock: () => time,
    wait: ms => new Promise(resolve => waiting.push({ ms, resolve })),
  };
  const tick = async () => {
    await Promise.resolve();
    const sleep = waiting.shift();
    assert.ok(sleep);
    time += sleep.ms;
    sleep.resolve();
    await new Promise(resolve => setImmediate(resolve));
  };
  return { feed, tick, set: next => { head = next; }, currentReads: () => currentReads,
    options: { signal: controller.signal, intervalMs: 2, lifetimeMs: 20 } };
}

const info = { name: 'fixture', version: '1' };

test('Item subscription selection and revision comparison are pure', () => {
  assert.deepEqual(acceptedItemResources({ resourceSubscriptions: ['action-state://assigned', ITEM_STATE_URI, ITEM_STATE_URI] }), [ITEM_STATE_URI]);
  assert.equal(itemCheckpointChanged(point(2), point(2)), 'idle');
  assert.equal(itemCheckpointChanged(point(2), point(5)), 'changed');
  assert.equal(itemCheckpointChanged(point(2), point(1)), 'reset');
  assert.equal(itemCheckpointChanged(point(2), point(9, 'new-epoch')), 'reset');
});

test('a Fake feed emits the initial hint, coalesces commits, and ends on an epoch change', async t => {
  const { feed, tick, set, currentReads, options } = fakeFeed(t);
  const frames = itemStreamFrames(7, [ITEM_STATE_URI], info, feed, options);
  const first = await frames.next();
  assert.equal(first.value.method, 'notifications/subscriptions/acknowledged');
  assert.equal((await frames.next()).value.params._meta.revision, 0);
  const change = frames.next();
  await tick();
  assert.equal(currentReads(), 2);
  set(point(3));
  await tick();
  assert.equal((await change).value.params._meta.revision, 3);
  const ended = frames.next();
  set(point(5, 'rotated'));
  await tick();
  assert.equal((await ended).done, true);
});

test('an unsupported filter acknowledges and completes without touching the feed', async t => {
  const { feed, options, currentReads } = fakeFeed(t);
  const frames = itemStreamFrames('none', [], info, feed, options);
  assert.deepEqual((await frames.next()).value.params.notifications, {});
  assert.equal((await frames.next()).value.result.resultType, 'complete');
  assert.equal((await frames.next()).done, true);
  assert.equal(currentReads(), 0);
});
