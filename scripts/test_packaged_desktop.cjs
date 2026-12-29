// QAGENT_EXECUTABLE=/path/to/packaged/executable node --test scripts/test_packaged_desktop.cjs
// Requires Playwright. Never connects to an existing QAgent server or real user profile.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

const executablePath = process.env.QAGENT_EXECUTABLE;
test('packaged desktop starts its own backend and restores the pet in a fresh profile',
    {skip: !executablePath, timeout: 85000}, async t => {
    const { _electron } = require('playwright');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-packaged-'));
    const userData = path.join(dir, 'profile');
    fs.mkdirSync(userData);
    const cfg = path.join(userData, 'config.json');
    const read = () => JSON.parse(fs.readFileSync(cfg, 'utf8'));
    fs.writeFileSync(cfg, JSON.stringify({user_id: 'qa_isolated', pet_type: 'cold_cat', dnd: true, autostart: false}));
    const errors = [];
    let app;
    t.after(async () => {
        if (app) await app.close();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    async function page(suffix) {
        for (let i = 0; i < 150; i++) {
            const target = app.windows().find(p => p.url().endsWith(suffix));
            if (target) {
                target.setDefaultTimeout(12000);
                target.on('pageerror', error => errors.push(error.message));
                return target;
            }
            await sleep(100);
        }
        throw Error('Missing packaged page ' + suffix);
    }
    async function start() {
        for (const port of [8080, 10000]) {
            const probe = net.createServer();
            probe.listen(port, '127.0.0.1');
            await once(probe, 'listening');
            await new Promise(resolve => probe.close(resolve));
        }
        app = await _electron.launch({executablePath, args: ['--user-data-dir=' + userData],
            env: {...process.env, HOME: dir, CFFIXED_USER_HOME: dir, PORT:'10000',
                LLM_API_KEY: '', API_KEY: '', EMBEDDING_API_URL: '', QAGENT_LEGACY_DATABASE_PATH: ''},
            cwd: dir, timeout: 16000});
        const pet = await page('/renderer/pet.html');
        const info = await pet.evaluate(() => window.desktopAPI.getRuntimeInfo());
        assert.ok(info.packaged);
        assert.equal(fs.realpathSync(info.data_dir), fs.realpathSync(userData));
        // The renderer is ready before a cold PyInstaller start. Wait for the
        // authenticated session, not just a loaded window or a health response.
        for (let i = 0; i < 180 && (!read().session_id || !read().backend_port); i++) await sleep(100);
        assert.ok(fs.existsSync(path.join(userData, 'qagent_pet.db')),
            JSON.stringify({files:fs.readdirSync(userData), port:read().backend_port, sessionReady:!!read().session_id,
                backend:fs.existsSync(path.join(userData, 'backend_err.log')) ?
                    fs.readFileSync(path.join(userData,'backend_err.log'),'utf8').split('\n').filter(line => /Error|ModuleNotFound/.test(line)).slice(-2) : []}));
        assert.ok(read().session_id);
        assert.equal(read().pet_type, 'cold_cat');
        assert.equal(read().dnd, true);
        assert.equal(await pet.locator('#petBubble').isVisible(), false);
        return pet;
    }
    const first = await start();
    const session = read().session_id;
    await first.evaluate(() => window.desktopAPI.movePet(-60, 30));
    await sleep(650);
    const bounds = read().pet_bounds;
    assert.ok(bounds);
    await first.evaluate(() => window.desktopAPI.toggleChat());
    const chat = await page('/renderer/chat.html');
    await chat.waitForLoadState('domcontentloaded');
    assert.ok(await chat.evaluate(() => !!window.QACompanion && !!window.QAErrands), 'missing packaged chat resources');
    const primary = page => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--qa-primary').trim());
    assert.equal(await primary(chat), '#28543f');
    await chat.locator('.message,.empty-tip').first().waitFor();
    await chat.getByRole('button', {name:'续读', exact:true}).click();
    await chat.locator('.qa-choice').first().click();
    const reader = await page('/renderer/novel.html');
    await reader.waitForFunction(() => !!window.NovelReader);
    assert.equal(await primary(reader), '#28543f');
    await chat.getByText('完整面板').click();
    const panel = await page('/frontend/today.html');
    await panel.getByText('还没有委托。', {exact: false}).first().waitFor();
    assert.equal(await primary(panel), '#28543f');
    await panel.locator('[data-key="discover"]').press('Enter');
    await panel.getByRole('heading', {name:'发现与委托'}).waitFor();
    await panel.locator('[data-key="today"]').press('Enter');
    await panel.locator('a[href="briefing.html"]').click();
    await panel.locator('textarea').first().fill('2026年1月1日，公告发布。');
    await panel.locator('#submit').click();
    await panel.getByText(/公告发布/).last().waitFor();
    await app.close();
    app = null;
    await sleep(1000);
    const second = await start();
    assert.equal(read().session_id, session);
    const win = await app.browserWindow(second);
    const restored = await win.evaluate(w => w.getBounds());
    assert.deepEqual(restored, bounds);
    // Explicit opt-in only. This profile has no cookies from the user's browser.
    if (process.env.QAGENT_PUBLIC_FEED === '1') {
        await second.evaluate(() => window.desktopAPI.openFeedChannel('taobao'));
        await second.evaluate(() => window.desktopAPI.openWebPanel());
        const center = await page('/frontend/today.html');
        await center.locator('[data-key="want"]').click();
        await center.locator('#feed-channel-select').selectOption('taobao');
        await center.locator('webview').first().waitFor({state:'attached'});
        const inspect = () => app.evaluate(async ({webContents}) => {
            const guests = webContents.getAllWebContents().filter(w => /^https:\/\/(?:www\.)?taobao\.com\//.test(w.getURL()));
            return Promise.all(guests.map(async w => {
                const info = await w.executeJavaScript(`({
                  width: innerWidth, height: innerHeight, loaded: document.readyState,
                  browse: !!document.querySelector('input, a[href*="item.taobao.com"]'),
                  prompt: [...document.querySelectorAll("a,button")].some(el => /^打开(手机淘宝|App)$/i.test(el.innerText.trim()) && el.offsetHeight > 0)
                })`);
                return {type:w.getType(), ...info};
            }));
        });
        let views = [];
        for (let i = 0; i < 16; i++) {
            await sleep(650);
            views = await inspect();
            if (views.length >= 2 && views.every(v => v.browse && v.loaded === 'complete')) break;
        }
        t.diagnostic(JSON.stringify(views));
        assert.ok(views.some(v => v.type === 'window' && v.browse), 'No browsable public storefront in the floating window');
        assert.ok(views.some(v => v.type === 'webview' && v.browse), 'No browsable public storefront inside the panel');
    }
    assert.deepEqual(errors, []);
});
