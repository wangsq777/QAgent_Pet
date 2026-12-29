(() => {
    'use strict';
    initAppShell('today');
    const { node, note, render } = QACompanion;
    const sessionId = localStorage.getItem('qagent_session_id');
    const inbox = document.getElementById('inbox');
    const choices = document.getElementById('choices');
    const panel = document.getElementById('choice-panel');
    const recent = document.getElementById('recent');
    const actions = [...document.querySelectorAll('[data-intent]')];
    const pet = localStorage.getItem('qagent_pet_type');
    const now = new Date();
    const date = document.getElementById('date');
    date.textContent = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' }) +
        ' · ' + now.toLocaleDateString('zh-CN', { weekday: 'long' });
    date.dateTime = now.toLocaleDateString('sv-SE');

    const hour = now.getHours();
    const greeting = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
    document.getElementById('salutation').textContent = greeting + '，';
    if (navigator.platform.includes('Mac')) document.getElementById('shortcut').textContent = '⌘ + Shift + Space';
    const avatar = localStorage.getItem('qagent_custom_avatar') || '';
    const companion = document.getElementById('companion');
    if (pet === 'custom') {
        companion.src = /^data:image\//.test(avatar) ? avatar : 'images/custom_pet.svg';
    } else if (['hot_dog', 'cold_cat', 'mouse', 'panda', 'tiger', 'lion', 'snake', 'cheetah', 'deer',
        'lamb', 'horse', 'pig'].includes(pet)) {
        companion.src = 'images/' + pet + '.png';
    }

    let opener;
    let pendingRefresh = false;
    let lastBooks;
    let recentRequest = 0;

    function refreshInbox() {
        if (inbox.contains(document.activeElement)) {
            pendingRefresh = true;
            return;
        }
        pendingRefresh = false;
        const content = node('div', 'inbox-content');
        inbox.replaceChildren(content);
        QAErrands.render(content, { type: 'inbox' });
    }

    function closeChoices(refocus = true) {
        if (panel.hidden) return;
        panel.hidden = true;
        choices.replaceChildren();
        opener?.setAttribute('aria-expanded', 'false');
        if (refocus) opener?.focus({ preventScroll: true });
    }

    async function refreshBooks() {
        const request = ++recentRequest;
        try {
            const response = await fetch(API_BASE + '/leisure/recent-reading', { headers: buildHeaders() });
            if (!response.ok) throw new Error('暂时无法读取最近进度。');
            const { books } = await response.json();
            const signature = JSON.stringify(books);
            if (request !== recentRequest || signature === lastBooks) return;
            lastBooks = signature;
            recent.replaceChildren();
            if (!books.length) {
                note(recent, '打开或导入一本书，阅读进度会留在这里。');
                return;
            }
            for (const book of books) {
                const link = node('a', '');
                link.href = 'want.html?tab=leisure&book_id=' + encodeURIComponent(book.book_id);
                const percent = Math.floor(book.percent * 100);
                const progress = node('progress', '');
                progress.value = percent;
                progress.max = 100;
                progress.setAttribute('aria-label', '阅读进度');
                link.append(node('strong', '', book.title), node('small', '', book.chapter_title + ' · 第 ' +
                    (book.position + 1) + ' 段 · ' + percent + '%'), progress);
                recent.append(link);
            }
        } catch (error) {
            if (request !== recentRequest) return;
            lastBooks = undefined;
            recent.replaceChildren();
            note(recent, error instanceof TypeError ? '无法连接本地服务，请稍后再试。' : error.message, true);
        }
    }

    for (const item of actions) {
        item.addEventListener('click', async () => {
            opener?.setAttribute('aria-expanded', 'false');
            opener = item;
            item.setAttribute('aria-expanded', 'true');
            panel.hidden = false;
            choices.replaceChildren();
            choices.setAttribute('aria-busy', 'true');
            note(choices, '正在准备…');
            actions.forEach(button => { button.disabled = true; });
            try {
                const result = await API.chat(sessionId, item.dataset.intent);
                if (panel.hidden) return;
                choices.replaceChildren();
                if (result.action) render(choices, result.action);
                else note(choices, result.reply);
            } catch (error) {
                if (!panel.hidden) note(choices, error.message, true);
            } finally {
                choices.removeAttribute('aria-busy');
                actions.forEach(button => { button.disabled = false; });
                if (panel.hidden && document.activeElement === document.body) item.focus();
                else if (!panel.hidden && [document.body, item].includes(document.activeElement)) choices.focus();
            }
        });
    }
    document.getElementById('close-choices').onclick = () => closeChoices();
    panel.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing) closeChoices();
    });
    document.getElementById('reload').onclick = refreshInbox;
    inbox.addEventListener('focusout', () => {
        if (pendingRefresh) requestAnimationFrame(() => { if (pendingRefresh) refreshInbox(); });
    });
    window.addEventListener('qa-errand-change', event => {
        if (event.target instanceof Node && choices.contains(event.target)) closeChoices(choices.contains(document.activeElement));
        refreshInbox();
    });
    window.addEventListener('focus', refreshBooks);
    window.desktopAPI?.onProactiveEvent?.(refreshInbox);
    refreshInbox();
    refreshBooks();
})();
