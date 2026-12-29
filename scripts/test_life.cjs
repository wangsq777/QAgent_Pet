// Run with Node and Playwright (Chromium installed): node --test scripts/test_life.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

test('private space protects diary opt-in and routes edits through the current session', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1180, height: 860}});
  page.setDefaultTimeout(4500);
  const failures = [], requests = [];
  page.on('pageerror', e => failures.push(e.message));
  const store = [];
  let removed = false;
  await page.exposeFunction('lifeTest', (url, method, input) => {
    const req = new URL(url);
    requests.push([req.pathname, req.search, method]);
    if (req.pathname === '/api/sessions/dog/life') {
      return {pet: {name: 'Hot Dog', topic: '散步', invitation: '想去哪儿散步？'}, items: store,
        diary: !removed && req.searchParams.get('diary') === 'true' ?
          [{date:'2026-10-01', text:'汪！我们聊了 1 轮。', sources:[{id:'first', type:'chat', at:'2026-10-01T12:00:00', evidence:'测试对话'}]}] : []};
    }
    if (req.pathname === '/api/sessions/dog/life/diary/remove') {
      assert.deepEqual(input, {day:'2026-10-01', source_ids:['first']});
      removed = true;
      return {removed:1};
    }
    if (req.pathname === '/api/sessions/dog/life/memories') {
      store.push({memory_id:'one', content:input.value, value:input.value, scope:'pet',
        shareable:true, category:'likes', valid_from:'2026-10-01T12:00:00'});
      return {memory_id: 'one'};
    }
    if (req.pathname === '/api/sessions/dog/life/sources/one') {
      return {sources: [{type:'manual', evidence:store[0].value}]};
    }
    if (req.pathname === '/api/sessions/dog/memories/one') {
      if (method === 'DELETE') store.pop();
      else if (input.scope) store[0].scope = input.scope;
      else store[0].content = store[0].value = input.value;
      return {ok:true};
    }
    if (req.pathname === '/api/leisure/recent-reading') {
      return {books:[{book_id:'abc', title:'海边', chapter_title:'第一章', position:3}]};
    }
    throw new Error(req.pathname);
  });
  await page.addInitScript(() => {
    window.__QAGENT_RUNTIME__ = {apiBase:'https://life.test'};
    localStorage.setItem('qagent_user_id', 'reader');
    localStorage.setItem('qagent_session_id', 'dog');
    localStorage.setItem('qagent_pet_type', 'hot_dog');
    window.fetch = async (url, opts = {}) => Response.json(
      await window.lifeTest(url, opts.method || 'GET', opts.body && JSON.parse(opts.body)));
  });
  await page.goto(pathToFileURL(path.resolve(__dirname, '../frontend/life.html')).href);
  const click = name => page.getByRole('button', {name, exact:true}).click();
  const visible = text => page.getByText(text, {exact:false}).first().waitFor({state:'visible'});
  await visible('想去哪儿散步');
  assert.equal(requests.some(r => r[1].includes('diary=true') || r[0].includes('recent-reading')), false);
  await page.locator('#add').click();
  await page.locator('#value').fill('<b>追番</b>');
  await click('仅记给当前宠物');
  await visible('<b>追番</b>');
  assert.equal(await page.locator('#records b').count(), 0);
  await click('查看来源');
  await visible('手动记录');
  await click('纠正');
  await page.locator('#value').fill('小红书');
  await click('保存修改');
  await visible('小红书');
  for (const label of ['允许共享', '撤回共享']) {
    await click(label);
    await page.locator('#save').click();
    await visible(label === '允许共享' ? '所有宠物共享' : '仅当前宠物');
  }
  await page.locator('#diary').check();
  await visible('我们聊了 1 轮');
  await page.locator('#entries summary').click();
  await visible('测试对话');
  await click('删除日记');
  await click('确认删除日记');
  await visible('还没有可写进日记的互动');
  await page.locator('#diary').uncheck();
  await visible('开启后');
  assert.equal(await page.locator('#entries article').count(), 0);
  await page.locator('#progress summary').click();
  await visible('第 4 段');
  assert.match(await page.locator('#books a').getAttribute('href'), /book_id=abc/);
  await page.setViewportSize({width:390,height:820});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await click('忘记');
  await click('确认忘记');
  await visible('还没有记忆');
  assert.deepEqual(failures, []);
});
