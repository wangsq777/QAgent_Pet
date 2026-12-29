// node --test scripts/test_desktop_companion.cjs  (Playwright + Electron required)
// Run against a new local profile and a stubbed network, never an installed user's database.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const { _electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: wait} = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const backend = `
import os, uvicorn
from main import app
from backend.services import errand_sources as src
from backend.services.time_service import utc_iso
async def find(term, **kw):
    return [dict(title="测试发现", url="https://bgm.tv/subject/" + ("42" if term=="科幻" else "43"), category="书籍", summary="本地测试",
        keyword=term, source="Bangumi", checked_at_utc=utc_iso(), disliked=False)]
async def quote(app_id):
    return dict(id=app_id,title="示例游戏",source="Steam",url=f"https://store.steampowered.com/app/{app_id}/",
                currency="CNY",price_cents=4800,checked_at_utc=utc_iso())
src.steam_price = quote
async def search(title):
    show = 431 if title == "Friends" else 198
    return [dict(id=show, title=title, year="1994", url=f"https://www.tvmaze.com/shows/{show}/{title.lower()}", source="TVmaze")]
async def latest(show_id):
    return dict(season=1, number=1, id=123, aired_at_utc="2026-01-01T00:00:00Z", url="https://www.tvmaze.com/episodes/123")
src.discover, src.search_shows, src.latest_episode = find, search, latest
uvicorn.run(app, host="127.0.0.1", port=int(os.environ["PORT"]), log_level="error")
`;
async function launchDesktop(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'qagent-smoke-'));
  const server = net.createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = server.address().port;
  server.close();
  const cfg = {user_id:'qa_test_user',pet_type:'hot_dog',backend_port:port,dnd:true};
  const key = require('node:crypto').randomUUID();
  const envFile = path.join(dir,'runtime.env');
  const url = 'http://127.0.0.1:' + port;
  fs.writeFileSync(path.join(dir,'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(envFile,'API_KEY=' + key + '\nLLM_API_KEY=\n');
  fs.writeFileSync(path.join(dir,'smoke.cjs'), `
    const {app} = require('electron');
    app.setLoginItemSettings = () => {};
    app.setPath('userData', ${JSON.stringify(dir)});
    app.setPath('sessionData', ${JSON.stringify(dir)});
    require(${JSON.stringify(path.join(root,'desktop/main.js'))});
  `);
  const env = {...process.env, API_KEY:key, LLM_API_KEY:'', QAGENT_ENV_FILE:envFile,
    QAGENT_DATA_DIR:dir, QAGENT_LEGACY_DATABASE_PATH:'', PORT:String(port), EMBEDDING_API_URL:''};
  const python = env.QAGENT_PYTHON || path.join(root,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
  let app, api;
  async function start() {
    api = spawn(python,['-B','-c',backend],{cwd:root,env,stdio:['ignore','ignore','inherit']});
    for (let i=0; i<100; i++) {
      if (await fetch(url+'/health').then(r=>r.ok).catch(()=>false)) break;
      await wait(100);
    }
    assert.ok((await fetch(url+'/health')).ok);
    app = await _electron.launch({executablePath:require('../desktop/node_modules/electron'),
      args:[path.join(dir,'smoke.cjs')],cwd:root,env,timeout:15000});
  }
  async function stop() {
    try {
      if (app) await app.close();
    } finally {
      app = null;
      if (api && api.exitCode === null && api.signalCode === null) {
        const exited = once(api, 'exit');
        api.kill();
        await exited;
      }
      api = null;
    }
  }
  t.after(async () => {
    try { await stop(); } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  });
  await start();
  const errors = [];
  async function pageFor(suffix) {
    for (let i=0;i<100;i++) {
      const page = app.windows().find(p=>p.url().endsWith(suffix));
      if (page) {
        page.setDefaultTimeout(8500);
        page.on('pageerror',e=>errors.push(e.message));
        return page;
      }
      await wait(100);
    }
    throw new Error('Missing page '+suffix+' saw '+app.windows().map(p=>p.url()));
  }
  return { get app() { return app; }, pageFor, errors, async restart() { await stop(); await start(); } };
}

test('opening the full panel hides light chat and preserves its draft', {timeout: 30000}, async t => {
  const { app, pageFor, errors } = await launchDesktop(t);
  const pet = await pageFor('/renderer/pet.html');
  const chat = await pageFor('/renderer/chat.html');
  const chatWindow = await app.browserWindow(chat);
  const openChat = pet.locator('#petButton');
  const openPanel = chat.getByRole('button', {name:'完整面板'});
  const draft = chat.locator('#messageInput');

  async function assertHandoff(panel) {
    await panel.getByText('还没有委托。', {exact:false}).first().waitFor();
    const panelWindow = await app.browserWindow(panel);
    assert.equal(await panelWindow.evaluate(win => win.isVisible()), true);
    assert.equal(await chatWindow.evaluate(win => win.isVisible()), false, '轻聊天应在完整面板展示后关闭');
  }

  await openChat.click();
  assert.equal(await chatWindow.evaluate(win => win.isVisible()), true);
  await draft.fill('未发送的消息');
  await openPanel.click();
  const panel = await pageFor('/frontend/today.html');
  await assertHandoff(panel);

  await openChat.click();
  assert.equal(await chatWindow.evaluate(win => win.isVisible()), true);
  assert.equal(await draft.inputValue(), '未发送的消息');
  await Promise.all([panel.waitForEvent('load'), openPanel.click()]);
  await assertHandoff(panel);
  assert.deepEqual(errors, []);
});

test('account name and uploaded avatar stay with the user after restart', {timeout: 45000}, async t => {
  const desktop = await launchDesktop(t);
  async function openToday() {
    const pet = await desktop.pageFor('/renderer/pet.html');
    await pet.evaluate(() => window.desktopAPI.openWebPanel());
    return desktop.pageFor('/frontend/today.html');
  }

  let panel = await openToday();
  const profileLink = () => panel.getByRole('link', {name:/编辑个人资料/});
  const profileStatus = () => panel.locator('#account-profile-status');
  const save = () => panel.getByRole('button', {name:'保存个人资料'}).click();
  const accountName = () => panel.getByRole('textbox', {name:'用户名'});
  const avatarFile = () => panel.locator('#account-avatar-file');

  assert.equal(await profileLink().locator('strong').textContent(), '主人');
  assert.equal(await profileLink().locator('.app-profile-avatar').textContent(), '主');
  assert.equal(await profileLink().locator('img').count(), 0);
  await profileLink().click();
  await panel.waitForURL(/settings\.html\?ui=4#personal-profile$/);
  await panel.locator('#account-profile-fields:enabled').waitFor();
  assert.equal(await accountName().inputValue(), '主人');

  await accountName().fill('长'.repeat(21));
  await save();
  await profileStatus().filter({hasText:'请输入 1 到 20 个字符的用户名。'}).waitFor();
  await accountName().fill('  林小满  ');
  await avatarFile().setInputFiles({name:'broken.png', mimeType:'image/png', buffer:Buffer.from('invalid')});
  await profileStatus().filter({hasText:'无法打开这张图片'}).waitFor();

  const png = await panel.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 256;
    const context = canvas.getContext('2d');
    context.fillStyle = '#c87839';
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await avatarFile().setInputFiles({name:'我的头像.png', mimeType:'image/png', buffer:Buffer.from(png, 'base64')});
  await profileStatus().filter({hasText:'头像已选好'}).waitFor();
  assert.deepEqual(await panel.locator('#account-avatar-preview img').evaluate(async image => {
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  }), [256, 128]);
  await save();
  await profileStatus().filter({hasText:'个人资料已保存'}).waitFor();
  assert.equal(await accountName().inputValue(), '林小满');
  await profileLink().filter({hasText:'林小满'}).waitFor();
  const savedAvatar = await profileLink().locator('img').getAttribute('src');
  assert.match(savedAvatar, /^data:image\/png;base64,/);

  await desktop.restart();
  panel = await openToday();
  await profileLink().filter({hasText:'林小满'}).waitFor();
  assert.equal(await profileLink().locator('img').getAttribute('src'), savedAvatar);
  assert.equal(await panel.locator('#companion').getAttribute('src'), 'images/hot_dog.png');

  const panelWindow = await desktop.app.browserWindow(panel);
  await panelWindow.evaluate(win => win.setContentSize(420, 760));
  await panel.waitForFunction(() => innerWidth === 420);
  assert.equal(await profileLink().evaluate(link => link.classList.contains('app-topbar-profile')), true);
  await profileLink().click();
  await panel.getByRole('button', {name:'恢复默认头像'}).click();
  await save();
  await profileStatus().filter({hasText:'个人资料已保存'}).waitFor();
  assert.equal(await accountName().inputValue(), '林小满');
  assert.equal(await profileLink().locator('img').count(), 0);
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(desktop.errors, []);
});

test('isolated desktop: local actions, confirmed errands and panel share one pet', {timeout: 75000}, async t => {
  const { app, pageFor, errors } = await launchDesktop(t);
  const press = (page, selector, key = 'Enter') => page.locator(selector).press(key);
  const layout = page => page.evaluate(() => ({
    width: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth
  }));
  const chat = await pageFor('/renderer/chat.html');
  await chat.evaluate(()=>window.desktopAPI.toggleChat());
  await chat.locator('.message, .empty-tip').first().waitFor();
  await chat.getByRole('button',{name:'摸鱼',exact:true}).press('Enter');
  await chat.getByText(/10 分钟提醒/).first().waitFor();
  await chat.getByRole('button',{name:'去逛逛',exact:true}).click();
  await chat.getByRole('button',{name:'科幻',exact:true}).click();
  if (process.env.QA_PREVIEW) await chat.screenshot({path:path.join(process.env.QA_PREVIEW,'light.png')});
  await chat.getByText('同意并出发').click();
  await chat.getByText(/测试发现/).first().waitFor();
  await chat.getByText('不感兴趣').first().click();
  await chat.getByText(/测试发现/).first().waitFor({state:'detached'});
  await chat.getByRole('button',{name:'追剧',exact:true}).click();
  await chat.getByPlaceholder(/剧名/).fill('Friends');
  await chat.getByText('同意并查找剧集').click();
  await chat.getByText('Friends · 1994').click();
  await chat.getByText('确认并开始关注').click();
  await chat.getByText(/初次进度/).first().waitFor();
  await chat.getByText('暂停',{exact:true}).first().click();
  await chat.getByText('继续',{exact:true}).first().waitFor();
  await chat.getByText('完整面板').click();
  const panel = await pageFor('/frontend/today.html');
  const wide = await layout(panel);
  assert.ok(wide.width >= 1100 && !wide.overflow);
  await panel.keyboard.press('Tab');
  assert.equal(await panel.locator('.app-skip').evaluate(link => link === document.activeElement), true);
  await panel.keyboard.press('Enter');
  assert.equal(await panel.locator('main').evaluate(main => main === document.activeElement), true);
  await panel.getByText(/Friends · 已暂停/).first().waitFor();
  await panel.getByText('结束委托',{exact:true}).first().click();
  await panel.getByText(/Friends · 已结束/).first().waitFor();
  if (process.env.QA_PREVIEW) await panel.screenshot({path:path.join(process.env.QA_PREVIEW,'today.png')});
  await panel.locator('[data-intent="帮我盯一下游戏价格"]').click();
  await panel.getByPlaceholder(/Steam 游戏/).fill('413150');
  await panel.getByText('同意并查价格').click();
  await panel.getByPlaceholder(/目标价/).fill('25');
  await panel.getByText('确认关注降价').click();
  await panel.locator('#inbox').getByText(/目标价 ¥25/).first().waitFor();
  assert.equal(await panel.locator('#choices .qa-section').count(), 0);
  await panel.getByText('修改目标价', {exact:true}).click();
  await panel.getByPlaceholder('新目标价（元）').fill('23.5');
  await panel.getByText('保存目标价', {exact:true}).click();
  await panel.locator('#inbox').getByText(/Steam 商品页 · 目标价 ¥23.50/).first().waitFor();
  await panel.locator('[data-intent="去看看有什么好玩的"]').click();
  await panel.locator('#choices input').fill('推理');
  await panel.locator('#choices [aria-label="检查频率"]').selectOption('24');
  await panel.getByText('同意并出发').click();
  await panel.locator('.qa-box summary').click();
  await panel.locator('.qa-box').getByText(/测试发现/).waitFor();
  await panel.locator('[data-key="settings"]').click();
  await panel.locator('#quiet-save:enabled').waitFor();
  await panel.locator('#quiet-start').fill('21:30');
  await panel.locator('#quiet-end').fill('07:10');
  await panel.locator('#quiet-save').click();
  await panel.locator('#proactive-setting-status').filter({hasText:'21:30-07:10'}).waitFor();
  await panel.reload();
  await panel.locator('#quiet-save:enabled').waitFor();
  assert.equal(await panel.locator('#quiet-start').inputValue(),'21:30');
  await panel.locator('#dnd-setting-btn[aria-pressed="true"]').waitFor();
  await press(panel, '#dnd-setting-btn');
  await panel.locator('#shell-dnd-toggle[aria-pressed="false"]').waitFor();
  await press(panel, '#shell-dnd-toggle');
  await panel.locator('#dnd-setting-btn[aria-pressed="true"]').waitFor();
  await panel.locator('[data-key="today"]').click();
  await panel.getByText('生活计划',{exact:true}).click();
  await panel.getByText('生成候选方案',{exact:true}).click();
  await panel.locator('#ideas h3').first().waitFor();
  await panel.locator('#ideas button').first().click();
  await panel.getByText(/已添加/).first().waitFor();
  await panel.locator('[data-key="chat"]').click();
  await panel.getByRole('button',{name:'续读',exact:true}).click();
  await panel.locator('.qa-choice').first().waitFor();
  await panel.locator('.qa-choice').first().click();
  const reader = await pageFor('/renderer/novel.html');
  assert.ok(await reader.evaluate(()=>!!window.NovelReader));

  await press(panel, '[data-key="want"]');
  await panel.locator('#book-list [data-read]').first().waitFor();
  const panels = ['开门', '海边', '回家'].map((title, i) =>
    `第${['一', '二', '三'][i]}章 ${title}\n\n` +
    Array.from({length: 18}, (_, index) => `第 ${index + 1} 段。今天沿着海岸走，潮水慢慢退回去。`).join('\n\n'));
  await panel.locator('#novel-file-input').setInputFiles({
    name:'海边旧邮局.txt', mimeType:'text/plain', buffer:Buffer.from(panels.join('\n\n'))
  });
  await panel.locator('#book-list [data-read]').filter({hasText:'海边旧邮局'}).press('Enter');
  await panel.getByText('第一章 开门', {exact:true}).first().waitFor();
  await press(panel, '#next-chapter');
  await panel.locator('#reader-chapter-title').filter({hasText:'第二章 海边'}).waitFor();
  await press(panel, '#desktop-read-btn');
  await reader.locator('#reader-chapter-title').filter({hasText:'第二章 海边'}).waitFor();
  assert.deepEqual(await layout(reader), {width:420, overflow:false});
  await press(reader, '#reader-content', 'ArrowRight');
  await reader.locator('#reader-chapter-title').filter({hasText:'第三章 回家'}).waitFor();
  if (process.env.QA_PREVIEW) await reader.screenshot({path:path.join(process.env.QA_PREVIEW,'reader-window.png')});
  await press(reader, '#novel-close');

  await press(panel, '[data-key="discover"]');
  await panel.locator('#discover-jobs .qa-section').first().waitFor();
  assert.deepEqual(await layout(panel), wide);
  await press(panel, '[data-key="life"]');
  await panel.locator('#add:enabled').waitFor();
  assert.deepEqual(await layout(panel), wide);

  // Exercise the same control center when narrowed as a real Electron window.
  const panelWindow = await app.browserWindow(panel);
  await panelWindow.evaluate(win => win.setContentSize(420, 760));
  await panel.waitForFunction(() => innerWidth === 420);
  await press(panel, '[data-key="today"]');
  assert.deepEqual(await layout(panel), {width:420, overflow:false});
  await panel.locator('#recent a').filter({hasText:'海边旧邮局'}).filter({hasText:'第三章 回家'}).press('Enter');
  await panel.locator('#reader-chapter-title').filter({hasText:'第三章 回家'}).waitFor();
  assert.deepEqual(await layout(panel), {width:420, overflow:false});
  if (process.env.QA_PREVIEW) await panel.screenshot({path:path.join(process.env.QA_PREVIEW,'panel-reader-narrow.png')});
  await press(panel, '#close-reader', 'Escape');
  await panel.locator('#leisure-library').waitFor();
  await press(panel, '#leisure-tab', 'ArrowRight');
  assert.equal(await panel.locator('#learn-tab').getAttribute('aria-selected'), 'true');
  const portrait = await panel.locator('#learn-pet-image').evaluate(async image => {
    await image.decode();
    const frame = image.parentElement;
    const { width, height } = frame.getBoundingClientRect();
    const picture = image.getBoundingClientRect();
    return { width, height, radius: getComputedStyle(frame).borderRadius,
      fit: getComputedStyle(image).objectFit, inset: Math.hypot(picture.width, picture.height) < width };
  });
  assert.deepEqual(portrait, {width:104, height:104, radius:'50%', fit:'contain', inset:true});
  assert.deepEqual(await layout(panel), {width:420, overflow:false});
  await press(panel, '#learn-tab', 'ArrowLeft');
  assert.equal(await panel.locator('#leisure-tab').getAttribute('aria-selected'), 'true');

  await press(panel, '[data-key="discover"]');
  assert.deepEqual(await layout(panel), {width:420, overflow:false});
  await press(panel, '[data-intent="这部剧更新了叫我"]');
  await panel.getByPlaceholder(/剧名/).fill('Community');
  await panel.getByRole('button',{name:'同意并查找剧集'}).press('Enter');
  await panel.getByRole('button',{name:'Community · 1994'}).press('Enter');
  await panel.getByRole('button',{name:'确认并开始关注'}).press('Enter');
  await panel.locator('#discover-jobs').getByText(/Community ·/).first().waitFor();
  if (process.env.QA_PREVIEW) await panel.screenshot({path:path.join(process.env.QA_PREVIEW,'discover-narrow.png')});

  await press(panel, '[data-key="life"]');
  await panel.locator('#add:enabled').waitFor();
  assert.deepEqual(await layout(panel), {width:420, overflow:false});
  await press(panel, '#add');
  await panel.locator('#value').fill('周末喜欢在海边散步');
  await press(panel, '#save');
  await panel.locator('#records').getByText('周末喜欢在海边散步').waitFor();
  await panel.getByRole('button',{name:'查看来源', exact:true}).press('Enter');
  await panel.locator('#records').getByText('手动记录', {exact:false}).first().waitFor();
  await panel.getByRole('button',{name:'纠正', exact:true}).press('Enter');
  await panel.locator('#value').fill('周末喜欢在海边看日落');
  await press(panel, '#save');
  await panel.locator('#records').getByText('周末喜欢在海边看日落').waitFor();
  await panel.getByRole('button',{name:'允许共享', exact:true}).press('Enter');
  await press(panel, '#save');
  await panel.locator('#records').getByText('所有宠物共享', {exact:false}).first().waitFor();
  if (process.env.QA_PREVIEW) await panel.screenshot({path:path.join(process.env.QA_PREVIEW,'life-narrow.png')});
  await panel.getByRole('button',{name:'忘记', exact:true}).press('Enter');
  await press(panel, '#cancel', 'Escape');
  await panel.locator('#editor').waitFor({state:'hidden'});
  await panel.getByRole('button',{name:'忘记', exact:true}).press('Enter');
  await press(panel, '#save');
  await panel.locator('#records').getByText('周末喜欢在海边看日落').waitFor({state:'detached'});

  await press(panel, '.app-rail-more');
  await panel.locator('[data-key="chat"]').waitFor();
  await panel.keyboard.press('Escape');
  assert.equal(await panel.locator('.app-rail-more').getAttribute('aria-expanded'), 'false');
  await panel.keyboard.press('Enter');
  await press(panel, '[data-key="chat"]');
  assert.deepEqual(await layout(panel), {width:420, overflow:false});
  await press(panel, '#memory-panel-btn');
  await panel.locator('#memory-close:focus').waitFor();
  await panel.keyboard.press('Escape');
  await panel.locator('#memory-panel-btn:focus').waitFor();
  await panel.locator('#message-input').fill('我有十分钟，陪我摸会鱼');
  await press(panel, '#message-input');
  await panel.locator('.qa-choice').first().waitFor();
  assert.deepEqual(errors,[]);
});
