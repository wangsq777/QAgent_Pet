// node --test scripts/test_desktop_state.cjs
// Exercise the real Electron handlers with virtual screens, config, timers,
// IPC and requests. Never load Electron, open a URL or touch login settings.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../desktop');
const code = name => readFileSync(path.join(root, name), 'utf8');
const primary = { workArea: { x: 0, y: 26, width: 1440, height: 860 } };
const left = { workArea: { x: -1280, y: 0, width: 1280, height: 800 } };

class FakeWindow extends EventEmitter {
    constructor(options) {
        super();
        this.options = options;
        this.bounds = { x: 1160, y: 120, width: options.width, height: options.height };
        this.events = [];
        this.webContents = Object.assign(new EventEmitter(), {
            ua: 'desktop-test', isDestroyed: () => false,
            getUserAgent() { return this.ua; }, setUserAgent(ua) { this.ua = ua; },
            setWindowOpenHandler() {}, loadURL: async url => { this.url = url; },
            send: (channel, data) => this.events.push({ channel, data })
        });
    }
    setAlwaysOnTop() {}
    loadFile() {}
    loadURL(url) { return this.webContents.loadURL(url); }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    focus() {}
    show() { this.visible = true; this.whenShown = this.getBounds(); }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; this.emit('move'); }
    setPosition(x, y) { this.setBounds({ ...this.bounds, x, y }); }
}

async function desktop(files = new Map(), displays = [primary, left]) {
    const handlers = new Map(), timers = new Set(), requestedLogin = [], partitions = [];
    const screen = Object.assign(new EventEmitter(), {
        getAllDisplays: () => displays, getPrimaryDisplay: () => primary
    });
    let ready;
    const electron = {
        screen, BrowserWindow: FakeWindow, powerMonitor: new EventEmitter(),
        ipcMain: { on() {}, handle: (channel, fn) => handlers.set(channel, fn) },
        session: { fromPartition(name) {
            partitions.push(name);
            return { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
        } },
        app: Object.assign(new EventEmitter(), {
            commandLine: { appendSwitch() {} }, userAgentFallback: 'desktop-test',
            getPath: () => '/virtual', setName() {}, whenReady: () => ({ then(fn) { ready = fn; } }),
            setLoginItemSettings: options => requestedLogin.push({ ...options })
        }),
        globalShortcut: { register() {} }, Menu: { buildFromTemplate: menu => menu }
    };
    const fs = {
        mkdirSync() {}, readFileSync: file => files.get(file),
        writeFileSync: (file, data) => files.set(file, data),
        renameSync(file, next) { files.set(next, files.get(file)); files.delete(file); }
    };
    const modules = {
        fs, electron, path, url: require('node:url'), https: {}, crypto: {}, child_process: {},
        './leisure': require('../desktop/leisure'), './errands': require('../desktop/errands')
    };
    const env = {
        __dirname: root, URL, process: { env: {} }, require: name => modules[name],
        setTimeout: fn => { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn)
    };
    const state = vm.runInNewContext(code('main.js') + `
        ;({ get pet() { return petWindow; }, get feed() { return feedWindow; },
            custom(list) { customPetList = list; }, enableClaims() { backendBaseUrl = 'mock'; } })
    `, env);
    // The rest of the real ready callback registers handlers and restores preferences.
    env.createTray = () => {};
    env.startCoreApp = () => env.createPetWindow();
    env.requestJson = async () => ({ errands: [] });
    await ready();
    const local = { senderFrame: { url: pathToFileURL(path.join(root, 'renderer/pet.html')).href } };
    return {
        state, files, displays, screen, env, requestedLogin, partitions,
        menu: text => env.buildAppMenu().flatMap(item => item.submenu || [item]).find(item => item.label === text),
        invoke: (key, ...args) => handlers.get(key)(local, ...args),
        navigate: (key, ...args) => handlers.get(key)({ sender: state.feed.webContents }, ...args),
        flush() { for (const fn of [...timers]) { timers.delete(fn); fn(); } }
    };
}

test('restore a negative-coordinate pet before showing and recover after removing the left screen', async () => {
    const initial = await desktop();
    initial.state.pet.setPosition(-900, 220);
    initial.state.pet.setPosition(-782, 260);
    initial.flush();
    const restarted = await desktop(initial.files);
    assert.deepEqual(restarted.state.pet.whenShown, { x: -782, y: 260, width: 152, height: 176 });
    restarted.state.pet.visible = false;
    restarted.displays.pop();
    restarted.screen.emit('display-removed', {}, left);
    assert.equal(restarted.state.pet.getBounds().x, 0);
    assert.equal(restarted.state.pet.isVisible(), false);
    restarted.flush();
    const single = await desktop(initial.files, [primary]);
    assert.equal(single.state.pet.whenShown.x, 0);
    single.state.pet.setPosition(3150, 1990);
    single.screen.emit('display-metrics-changed');
    assert.deepEqual(single.state.pet.getBounds(), { x: 1288, y: 710, width: 152, height: 176 });
});

test('DND and autostart intent survive restart, including suppression of an in-flight reminder', async () => {
    const initial = await desktop();
    await initial.invoke('app:set-autostart', true);
    initial.menu('开启勿扰模式').click();
    const run = await desktop(initial.files);
    assert.deepEqual(run.requestedLogin, [{ openAtLogin: true, openAsHidden: true }]);
    assert.equal(run.env.readConfig().dnd, true);
    run.state.enableClaims();
    let claims = 0, release;
    run.env.patchConfig({ session_id: 'session-dog' });
    run.env.requestJson = async url => {
        if (url.endsWith('/claim')) {
            ++claims;
            return new Promise(resolve => { release = resolve; });
        }
        return { errands: [] };
    };
    await run.env.claimProactiveEvent();
    assert.equal(claims, 0);
    run.menu('关闭勿扰模式').click();
    const request = run.env.claimProactiveEvent();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(claims, 1);
    run.menu('开启勿扰模式').click();
    release({ event: { bubble_text: '提醒', rendered_message: '仅测试的私人内容' } });
    await request;
    assert.equal(run.state.pet.events.some(event => event.channel === 'proactive-event'), false);
});

test('rapid switches cannot attach a delayed custom session to the final preset pet', async () => {
    const run = await desktop();
    run.state.custom([{ pet_id: 'custom_11223344', pet_name: '阿狸', pet_type: 'fox' }]);
    const requested = [];
    let release;
    run.env.requestJson = async (url, { body } = {}) => {
        if (url !== '/api/sessions') return { errands: [] };
        requested.push(body.custom_pet_id || body.pet_type);
        if (body.pet_type === 'custom') return new Promise(resolve => { release = resolve; });
        return { ...body, session_id: 'session-cat' };
    };
    const first = run.menu('阿狸').click();
    const last = run.menu('cold_cat').click();
    release({ session_id: 'old', pet_type: 'custom', custom_pet_id: 'custom_11223344' });
    await Promise.all([first, last]);
    assert.deepEqual(requested, ['custom_11223344', 'cold_cat']);
    const restored = await desktop(run.files);
    const cfg = await restored.env.ensureSession();
    assert.deepEqual([cfg.pet_type, cfg.custom_pet_id, cfg.custom_pet_raw_type, cfg.session_id],
        ['cold_cat', null, null, 'session-cat']);
    assert.ok(restored.menu('cold_cat').checked);
});

test('tray, floating navigation and panel resolve desktop Taobao, with simulated prompt filtering', async () => {
    const run = await desktop();
    const url = 'https://www.taobao.com';
    run.menu('淘宝').click();
    const win = run.state.feed;
    assert.equal(win.url, url);
    assert.deepEqual([win.bounds.width, win.bounds.height], [960, 700]);
    assert.equal(win.options.webPreferences.partition, 'persist:feed');
    assert.deepEqual(run.partitions, ['persist:feed']);
    run.menu('小红书').click();
    assert.notEqual(win.webContents.ua, 'desktop-test');
    const button = text => ({
        textContent: text, style: { setProperty() {} }, dataset: {}, offsetWidth: 90, offsetHeight: 32,
        matches: () => true, addEventListener(name, fn) { this[name] = fn; }
    });
    const elements = [button('打开手机淘宝'), button('打开 App'), button('扫码登录'), button('购物车')];
    const preload = vm.runInNewContext(code('feed_preload.js') +
        ";({ nav: makeNavButton(NAV_SITES.find(item => item.name === '淘宝')), sweepAppPrompts })", {
        require: () => ({ ipcRenderer: { invoke: run.navigate } }),
        document: { readyState: 'loading', addEventListener() {}, createElement: button, querySelectorAll: () => elements },
        getComputedStyle: () => ({ position: 'static' })
    });
    await preload.nav.click();
    assert.deepEqual([win.url, win.webContents.ua, win.bounds.width], [url, 'desktop-test', 960]);
    const panel = await run.invoke('feed:embedded-target', { type: 'channel', channel: 'taobao' });
    assert.deepEqual([panel.ok, panel.url, panel.userAgent], [true, url, 'desktop-test']);
    preload.sweepAppPrompts();
    assert.deepEqual(elements.map(node => node.style.display), ['none', 'none', undefined, undefined]);
});

test('desktop bubble uses the safe topic only, clears on pet change and remains hidden in DND', async () => {
    const nodes = {};
    const node = id => nodes[id] ||= {
        textContent: '', hidden: true, classList: { toggle() {} }, addEventListener() {}, matches: () => false
    };
    let cfg = { session_id: 'old', dnd: false };
    let receive, change, task;
    const api = {
        onProactiveEvent(handler) { receive = handler; },
        onConfigUpdated(handler) { change = handler; },
        onErrandState(handler) { task = handler; },
        onPetRefresh() {}, onBackendError() {}, onLeisureTimer() {},
        getPetImage: async () => 'test.png', getPetStatus: async () => ({ status_label: '闲逛' }),
        getConfig: async () => cfg, proactiveDelivered: async () => {},
        // Park startup after binding events. All state changes are supplied explicitly.
        ensureBackend: () => new Promise(() => {})
    };
    vm.runInNewContext(code('renderer/pet.js'), {
        document: { getElementById: node }, window: { desktopAPI: api, addEventListener() {} },
        setTimeout() {}, clearTimeout() {}
    });
    change(cfg);
    const event = { bubble_text: '提醒', rendered_message: '虚构体检时间', message_context: { detail: '虚构住址' } };
    await receive(event);
    assert.deepEqual([nodes.petBubble.hidden, nodes.petBubble.textContent], [false, '提醒']);
    change(cfg = { session_id: 'new', dnd: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(nodes.petBubble.hidden);
    task({ session_id: 'old', phase: 'returned' });
    assert.equal(nodes.petMood.textContent, '闲逛');
    change(cfg = { ...cfg, dnd: true });
    await receive(event);
    assert.ok(nodes.petBubble.hidden);
    assert.ok(Object.values(nodes).every(item => !item.textContent.includes('虚构')));
});

test('pet task state reflects real work, waiting, results, cancellation and quiet mode', async () => {
    const run = await desktop();
    run.env.patchConfig({session_id: 'dog'});
    const status = async task => {
        run.env.requestJson = async () => ({errands: [task]});
        await run.env.trackErrandState();
        const last = run.state.pet.events.at(-1);
        assert.equal(last.channel, 'errand-state');
        assert.equal(last.data.session_id, 'dog');
        return last.data.phase;
    };
    assert.equal(await status({status: 'running'}), 'away');
    assert.equal(await status({status: 'queued', next_check_at_utc: new Date(Date.now() + 60000).toISOString()}), 'waiting');
    assert.equal(await status({status: 'completed', last_check_at_utc: new Date().toISOString(), items: [{}]}), 'returned');
    assert.equal(await status({status: 'cancelled'}), '');
    assert.equal(await status({status: 'failed'}), '');
    run.env.patchConfig({dnd: true});
    assert.equal(await status({status: 'running'}), '');
});

test('desktop commands reject stale sessions and unknown channel or book identifiers', async () => {
    const run = await desktop();
    run.env.patchConfig({session_id: 'current'});
    await assert.rejects(run.invoke('api:chat', 'test', 'stale'), /宠物已切换/);
    await assert.rejects(run.invoke('app:open-feed-channel', 'constructor'), /未知频道/);
    await assert.rejects(run.invoke('app:open-novel-book', '../outside'), /书籍编号无效/);
});
