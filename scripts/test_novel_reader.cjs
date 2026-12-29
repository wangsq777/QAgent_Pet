// Run with Node and Playwright (Chromium installed): node --test scripts/test_novel_reader.cjs
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const { readFileSync } = require('node:fs');

const url = file => pathToFileURL(path.resolve(__dirname, '..', file)).href;
const book = { book_id: 'test', title: '测试书', content_version: '1.0.0' };
const chapters = [
    { chapter_id: 'a', title: '长章', content: Array.from({ length: 100 }, (_, i) =>
        `第${i + 1}段　${'这段文字将在不同宽度的窗口中自动换行。'.repeat(3)}`).join('\r\n  \n') },
    { chapter_id: 'b', title: '短章', content: '<b>这是一段文字</b>' },
];

test('packaged floating reader resolves the frontend extraResource outside app.asar', () => {
    const { build } = require('../desktop/package.json');
    const markup = readFileSync(path.resolve(__dirname, '../desktop/renderer/novel.html'), 'utf8');
    const src = markup.match(/src="([^"]*novel-reader\.js)"/)[1];
    const resource = build.extraResources.find(entry => entry.from === '../frontend');
    assert.ok(build.files.includes('renderer/**/*'));
    assert.equal(new URL(src, 'file:///Resources/app.asar/renderer/novel.html').pathname,
        `/Resources/${resource.to}/js/novel-reader.js`);
});

function store() {
    const writes = [];
    let progress = null;
    function save(body) {
        writes.push(body);
        if (!progress || Date.parse(progress.last_read_at_utc) < Date.parse(body.client_updated_at_utc)) {
            progress = { ...body, last_chapter_id: body.chapter_id, last_read_at_utc: body.client_updated_at_utc,
                status: body.percent === 1 ? 'completed' : 'reading' };
        }
        return progress;
    }
    return {
        writes, get progress() { return progress; },
        async connect(page) {
            await page.exposeFunction('readerCall', (resource, body) => {
                switch (resource) {
                    case 'leisure/modules': return { modules: [{ module_id: 'builtin.novel' }] };
                    case 'leisure/novels': return { books: [book] };
                    case 'leisure/novels/test/chapters': return { chapters };
                    case 'leisure/novels/test/chapters/a': return chapters[0];
                    case 'leisure/novels/test/chapters/b': return chapters[1];
                    case 'leisure/novels/test/progress': return body ? save(body) : { progress };
                    case 'leisure/novels/test/recap': return {
                        request_id: progress.request_id, message: progress.position ? '已读原文' : '你读到哪里了？',
                        sections: progress.position ? [{ chapter_title: '长章', excerpt: '<b>已阅读</b>' }] : []
                    };
                    default: return { session_id: 'session' };
                }
            });
            await page.addInitScript(() => {
                window.__QAGENT_RUNTIME__ = { apiBase: 'https://reader.test' };
                window.fetch = async (url, opts = {}) => {
                    const resource = new URL(url).pathname.slice('/api/'.length);
                    const data = await window.readerCall(resource, opts.body && JSON.parse(opts.body));
                    return Response.json(data);
                };
                window.desktopAPI = {
                    ensureBackend: async () => ({ ok: true }), ensureSession: async () => ({}),
                    listNovels: () => readerCall('leisure/novels'),
                    listNovelChapters: id => readerCall(`leisure/novels/${id}/chapters`),
                    getNovelChapter: (id, ch) => readerCall(`leisure/novels/${id}/chapters/${ch}`),
                    getNovelProgress: id => readerCall(`leisure/novels/${id}/progress`),
                    getNovelRecap: id => readerCall(`leisure/novels/${id}/recap`),
                    saveNovelProgress: (id, body) => readerCall(`leisure/novels/${id}/progress`, body),
                    openNovelSession: async () => ({ session_id: 'session' }),
                    closeNovelSession: async () => ({}),
                    onOpenNovelBook: fn => { window.openFromChat = fn; },
                    openNovelBook: async id => { window.opened = id; }
                };
            });
        }
    };
}

async function scrollToParagraph(page, position) {
    await page.locator('#reader-content').evaluate((node, i) => {
        node.scrollTop = node.children[i].offsetTop - node.firstElementChild.offsetTop;
    }, position);
    await atParagraph(page, position);
}

async function atParagraph(page, position) {
    await page.waitForFunction(i => {
        const node = document.getElementById('reader-content');
        const p = node.children[i];
        return p && node.clientHeight > 0 && node.scrollHeight > node.clientHeight &&
            Math.abs(p.offsetTop - node.firstElementChild.offsetTop - node.scrollTop) <= 1 &&
            document.getElementById('reader-progress').textContent.includes(`第 ${i + 1} 段`);
    }, position, { timeout: 4000 });
}

test('control center and floating reader share paragraph anchors, not pixel offsets', async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const db = store();
    const errors = [];
    async function open(file, width, height) {
        const page = await browser.newPage({ viewport: { width, height } });
        page.setDefaultTimeout(4000);
        page.on('pageerror', error => errors.push(error.message));
        await db.connect(page);
        await page.goto(file);
        return page;
    }
    const panelUrl = url('frontend/want.html') + '?tab=leisure&book_id=test';
    const panel = await open(panelUrl, 1180, 780);
    await atParagraph(panel, 0);
    assert.equal(db.progress.percent, 0);
    assert.equal(db.progress.status, 'reading');
    await panel.click('#reader-recap');
    await panel.locator('.novel-recap', { hasText: '你读到哪里了' }).waitFor();
    await panel.keyboard.press('Escape');
    await scrollToParagraph(panel, 42);
    await panel.selectOption('#font-size-select', '22');
    await panel.selectOption('#line-height-select', '2.05');
    await atParagraph(panel, 42);
    await panel.click('#desktop-read-btn');
    await panel.waitForFunction(() => window.opened === 'test');
    assert.equal(db.progress.position, 42);
    assert.equal(db.progress.percent, .21);
    const floating = await open(url('desktop/renderer/novel.html'), 420, 560);
    assert.equal(await floating.locator('#novel-reader').isVisible(), false);
    await floating.click('.book-item');
    await atParagraph(floating, 42);
    await floating.click('#reader-recap');
    await floating.locator('.novel-recap h3', { hasText: '长章' }).waitFor();
    assert.match(await floating.locator('.novel-recap section').textContent(), /<b>已阅读<\/b>/);
    await floating.click('.novel-recap button');
    await atParagraph(floating, 42);
    await floating.locator('#novel-font-size').fill('26');
    await atParagraph(floating, 42);
    await scrollToParagraph(floating, 61);
    await floating.evaluate(() => window.dispatchEvent(new Event('blur')));
    await panel.evaluate(() => window.dispatchEvent(new Event('focus')));
    await atParagraph(panel, 61);
    assert.equal(db.progress.position, 61);

    // Return to an already open book via chat, then restart the other renderer.
    await scrollToParagraph(panel, 38);
    await panel.click('#desktop-read-btn');
    await floating.evaluate(() => window.openFromChat('test'));
    await atParagraph(floating, 38);
    const before = db.writes.length;
    await panel.close();
    const restarted = await open(panelUrl, 960, 640);
    await atParagraph(restarted, 38);
    assert.equal(db.writes.length, before, 'restoring should not overwrite a newer position');
    await restarted.click('#next-chapter');
    await restarted.waitForFunction(() => document.getElementById('reader-progress').textContent.startsWith('2 /'));
    assert.equal(db.progress.percent, .5);
    assert.equal(db.progress.status, 'reading');
    assert.equal(await restarted.locator('#reader-content').textContent(), chapters[1].content);
    assert.equal(await restarted.locator('#next-chapter').textContent(), '标记读完');
    await restarted.click('#next-chapter');
    assert.equal(db.progress.status, 'completed');
    await floating.evaluate(() => window.openFromChat('test'));
    await floating.waitForFunction(() => document.getElementById('next-chapter').disabled &&
        document.getElementById('next-chapter').textContent === '已读完');
    await floating.click('#novel-back');
    await floating.locator('[data-progress]', { hasText: '已读完' }).waitFor();
    assert.deepEqual(errors, []);
});
