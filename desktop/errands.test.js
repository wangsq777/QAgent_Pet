const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createErrandBridge } = require('./errands');

test('the bridge only calls known operations for the current session', async () => {
  const calls = [];
  const bridge = createErrandBridge({
    current: () => ({session_id: 'current'}),
    request: (...args) => calls.push(args)
  });
  await assert.rejects(bridge.call('list', {session: 'old'}), /宠物已切换/);
  await assert.rejects(bridge.call('get', {session: 'current', id: '../another'}), /委托编号无效/);
  await assert.rejects(bridge.call('other', {session: 'current', id: 'ok'}), /不支持/);
  await bridge.call('change', {session: 'current', id: 'watch-1', body: {status: 'paused'}});
  assert.deepEqual(calls, [['/api/sessions/current/errands/watch-1',
    {method: 'PATCH', body: {status: 'paused'}}]]);
});

test('discovery cards open only canonical public item links', () => {
  const opened = [];
  const bridge = createErrandBridge({open: url => opened.push(url)});
  const links = ['https://bgm.tv/subject/42', 'https://www.tvmaze.com/shows/431/friends',
    'https://www.tvmaze.com/episodes/123', 'https://store.steampowered.com/app/413150/'];
  for (const url of links) bridge.source(url);
  for (const url of ['http://bgm.tv/subject/42', 'https://bgm.tv:444/subject/42',
    'https://bgm.tv/subject/5?next=bad', 'https://www.tvmaze.com.evil.test/shows/431',
    'https://other@www.tvmaze.com/shows/431', 'file:///private/foo',
    'https://store.steampowered.com/cart/', 'https://www.tvmaze.com/shows/431/a/b']) {
    assert.throws(() => bridge.source(url));
  }
  assert.deepEqual(opened, links);
});
