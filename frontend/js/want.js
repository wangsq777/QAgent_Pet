(function () {
    'use strict';

    const PETS = {
        hot_dog: { name: 'Hot Dog', image: 'images/hot_dog.png' },
        cold_cat: { name: 'Cold Cat', image: 'images/cold_cat.png' },
        mouse: { name: '鼠鼠', image: 'images/mouse.png' }
    };
    const READER_SETTINGS_KEY = 'qagent_reader_settings';
    const DEFAULT_READER_SETTINGS = { fontSize: '18', lineHeight: '1.85', theme: 'paper' };
    const state = {
        petId: 'hot_dog',
        books: [],
        libraryStatus: '正在加载书架…',
        libraryFailed: false,
        progressByBook: new Map(),
        opening: 0,
        book: null,
        query: '',
        leisureSession: null,
        embeddedBrowserCard: null,
        embeddedBrowserView: null,
        readerSettings: loadReaderSettings()
    };

    const reader = NovelReader.create(API, (bookId, progress) => {
        const current = state.progressByBook.get(bookId);
        if (!current || Date.parse(progress.last_read_at_utc) >= Date.parse(current.last_read_at_utc)) {
            state.progressByBook.set(bookId, progress);
        }
    });

    function loadReaderSettings() {
        try {
            const saved = JSON.parse(localStorage.getItem(READER_SETTINGS_KEY) || '{}');
            return {
                fontSize: ['16', '18', '20', '22'].includes(String(saved.fontSize)) ? String(saved.fontSize) : DEFAULT_READER_SETTINGS.fontSize,
                lineHeight: ['1.65', '1.85', '2.05'].includes(String(saved.lineHeight)) ? String(saved.lineHeight) : DEFAULT_READER_SETTINGS.lineHeight,
                theme: ['light', 'paper', 'dark'].includes(saved.theme) ? saved.theme : DEFAULT_READER_SETTINGS.theme
            };
        } catch (error) {
            return { ...DEFAULT_READER_SETTINGS };
        }
    }

    function applyReaderSettings() {
        const panel = document.getElementById('novel-reader');
        panel.dataset.theme = state.readerSettings.theme;
        panel.style.setProperty('--reader-font-size', `${state.readerSettings.fontSize}px`);
        panel.style.setProperty('--reader-line-height', state.readerSettings.lineHeight);
        document.getElementById('font-size-select').value = state.readerSettings.fontSize;
        document.getElementById('line-height-select').value = state.readerSettings.lineHeight;
        document.querySelectorAll('[data-reader-theme]').forEach(button => {
            const active = button.dataset.readerTheme === state.readerSettings.theme;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        reader.align();
        localStorage.setItem(READER_SETTINGS_KEY, JSON.stringify(state.readerSettings));
    }

    function currentPet() {
        const type = localStorage.getItem('qagent_pet_type') || 'hot_dog';
        if (type === 'custom') {
            const id = localStorage.getItem('qagent_custom_pet_id');
            const name = localStorage.getItem('qagent_custom_pet_name') || '我的宠物';
            const image = localStorage.getItem('qagent_custom_avatar') || 'images/custom_pet.svg';
            if (id) return { id, name, image };
        }
        return { id: PETS[type] ? type : 'hot_dog', ...(PETS[type] || PETS.hot_dog) };
    }

    function setPet(pet) {
        state.petId = pet.id;
        document.getElementById('want-pet-name').textContent = pet.name;
        document.getElementById('want-pet-avatar').src = pet.image;
        document.getElementById('learn-pet-image').src = pet.image;
        document.querySelectorAll('.pet-option').forEach(button => {
            const active = button.dataset.petId === pet.id;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
    }

    function renderPetOptions() {
        const options = document.getElementById('pet-options');
        const choices = Object.entries(PETS).map(([id, pet]) => ({ id, ...pet }));
        const selected = currentPet();
        if (!PETS[selected.id]) choices.unshift(selected);
        choices.forEach(pet => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'pet-option';
            button.dataset.petId = pet.id;
            const image = document.createElement('img');
            image.src = pet.image; image.alt = '';
            const label = document.createElement('span');
            label.textContent = pet.name;
            button.append(image, label);
            button.addEventListener('click', () => setPet(pet));
            options.appendChild(button);
        });
        setPet(selected);
    }

    function selectTab(name, fromUser = false) {
        const selected = name === 'learn' ? 'learn' : 'leisure';
        if (selected === 'learn') {
            reader.flush();
            closeEmbeddedBrowser();
        } else if (state.book) reader.refresh();

        document.querySelectorAll('.want-tab').forEach(button => {
            const active = button.dataset.tab === selected;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
            button.tabIndex = active ? 0 : -1;
        });
        document.getElementById('learn-panel').hidden = selected !== 'learn';
        document.getElementById('leisure-panel').hidden = selected !== 'leisure';
        document.title = selected === 'learn' ? '陪我学 · QAgent' : '休闲 · QAgent';
        const currentUrl = new URL(location.href);
        currentUrl.searchParams.set('tab', selected);
        if (fromUser && selected === 'learn') currentUrl.searchParams.delete('book_id');
        history.replaceState(null, '', currentUrl);
    }

    // 串门入口与聊天页顶栏按钮共用同一套前置条件:至少创建过一只自定义宠物。
    async function initVisitEntry() {
        const card = document.getElementById('visit-entry-card');
        if (!card) return;
        let hasCustomPets = false;
        try {
            const data = await API.listCustomPets();
            hasCustomPets = (data.pets || []).length >= 1;
        } catch (error) {
            hasCustomPets = false;
        }
        if (hasCustomPets) {
            card.addEventListener('click', () => {
                window.location.href = 'chat.html?ui=4&visit=open';
            });
        } else {
            document.getElementById('visit-entry-desc').textContent = '先在广场创建一只自定义宠物，就能邀请它来串门';
            card.addEventListener('click', () => {
                window.location.href = 'index.html?ui=4';
            });
        }
    }

    async function loadLibrary() {
        try {
            const [modules, books] = await Promise.all([API.leisureModules(), API.listLeisureNovels()]);
            state.books = books.books || [];
            if (!(modules.modules || []).some(item => item.module_id === 'builtin.novel')) {
                throw new Error('小说模块当前不可用');
            }
            const progressEntries = await Promise.all(state.books.map(async book => {
                try {
                    const response = await API.getNovelProgress(book.book_id);
                    return [book.book_id, response.progress || null];
                } catch (error) {
                    return [book.book_id, null];
                }
            }));
            state.libraryStatus = '';
            state.libraryFailed = false;
            state.progressByBook = new Map(progressEntries);
            renderLibrary();
        } catch (error) {
            state.libraryStatus = error.message || '书架加载失败';
            state.libraryFailed = true;
            renderLibrary();
        }
    }

    function escapeHtml(value) {
        const element = document.createElement('div');
        element.textContent = value == null ? '' : String(value);
        return element.innerHTML;
    }

    function feedback(message = '', failed = false, id = 'leisure-feedback') {
        const element = document.getElementById(id);
        element.hidden = !message;
        element.classList.toggle('failed', failed);
        element.textContent = message;
    }

    function setReading(reading) {
        document.getElementById('leisure-library').hidden = reading;
        document.getElementById('leisure-actions').hidden = reading;
        document.getElementById('novel-reader').hidden = !reading;
        if (reading) hideVideoInput();
    }

    function hideVideoInput() {
        document.getElementById('bili-video-bar').hidden = true;
        document.getElementById('play-bili-video-btn').setAttribute('aria-expanded', 'false');
    }

    function showEmpty(list, message, actionLabel, action) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        const copy = document.createElement('p');
        copy.textContent = message;
        empty.append(copy);
        if (actionLabel) {
            const button = document.createElement('button');
            button.className = 'ghost-command';
            button.type = 'button';
            button.textContent = actionLabel;
            button.addEventListener('click', action);
            empty.append(button);
        }
        list.append(empty);
    }

    function resetSearch() {
        state.query = '';
        document.getElementById('workspace-query').value = '';
        document.getElementById('clear-book-search').hidden = true;
        renderLibrary();
    }

    function renderLibrary() {
        const list = document.getElementById('book-list');
        const status = document.getElementById('leisure-status');
        const recent = document.getElementById('recent-book-list');
        list.replaceChildren();
        recent.replaceChildren();
        const recentSection = document.getElementById('recent-books');
        recentSection.hidden = true;
        if (state.libraryStatus) {
            status.textContent = state.libraryStatus;
            if (state.libraryFailed) showEmpty(list, '暂时无法读取书架。', '重新加载', async () => {
                state.libraryStatus = '正在加载书架…';
                state.libraryFailed = false;
                renderLibrary();
                await loadLibrary();
                document.getElementById('bookshelf-heading').focus();
            });
            return;
        }
        if (!state.books.length) {
            showEmpty(list, '还没有书籍。导入 TXT、EPUB 或 DOCX 后可以在这里续读。');
            status.textContent = '空书架';
            return;
        }
        const sortedBooks = [...state.books].sort((first, second) => {
            const firstTime = Date.parse(state.progressByBook.get(first.book_id)?.last_read_at_utc || '') || 0;
            const secondTime = Date.parse(state.progressByBook.get(second.book_id)?.last_read_at_utc || '') || 0;
            return secondTime - firstTime || String(first.title).localeCompare(String(second.title), 'zh-CN');
        });
        const started = sortedBooks.filter(book => state.progressByBook.get(book.book_id)?.last_read_at_utc);
        for (const book of started.slice(0, 4)) {
            const progress = state.progressByBook.get(book.book_id);
            const button = document.createElement('button');
            button.type = 'button';
            const title = document.createElement('strong');
            title.textContent = book.title;
            const label = document.createElement('small');
            label.textContent = readingStatus(progress);
            button.append(title, label);
            button.addEventListener('click', () => openBook(book));
            recent.append(button);
        }
        recentSection.hidden = !started.length || Boolean(state.query);
        const query = state.query.toLowerCase();
        const matches = sortedBooks.filter(book => `${book.title} ${book.author || ''} ${book.description || ''}`.toLowerCase().includes(query));
        matches.forEach(renderBook);
        if (!matches.length) showEmpty(list, '没有匹配的书籍。试试缩短书名或换个关键词。');
        status.textContent = state.query ? `${matches.length} 本匹配书籍` : `${sortedBooks.length} 本书籍`;
    }

    function readingStatus(progress) {
        const percent = NovelReader.displayPercent(progress);
        if (percent >= 100) return '已读完';
        if (!progress) return '还没开始';
        if (progress.position >= 0) return `第 ${progress.position + 1} 段 · ${percent}%`;
        return percent > 0 ? `已读 ${percent}%` : '阅读中';
    }

    function canDesktopRead() {
        return Boolean(window.desktopAPI && typeof window.desktopAPI.openNovelBook === 'function');
    }

    function canDesktopFeed() {
        return Boolean(window.desktopAPI && typeof window.desktopAPI.resolveEmbeddedFeedTarget === 'function');
    }

    function closeEmbeddedBrowser() {
        if (state.embeddedBrowserCard) state.embeddedBrowserCard.remove();
        state.embeddedBrowserCard = null;
        state.embeddedBrowserView = null;
    }

    function showEmbeddedBrowser(target) {
        // Electron 的 webview guest 销毁是异步的。切换链接时复用现有 guest，
        // 避免旧 guest 的原生表面还未销毁就与新 guest 重叠，造成 Codex 页面空白遮挡。
        if (state.embeddedBrowserCard && state.embeddedBrowserView && state.embeddedBrowserView.isConnected) {
            const title = state.embeddedBrowserCard.querySelector('.embedded-browser-toolbar strong');
            const status = state.embeddedBrowserCard.querySelector('.embedded-browser-status');
            if (title) title.textContent = target.name || '网页';
            if (status) status.textContent = '正在加载…';
            state.embeddedBrowserView.setAttribute('src', target.url);
            state.embeddedBrowserCard.scrollIntoView({ block: 'start' });
            return;
        }

        const card = document.createElement('article');
        card.className = 'embedded-browser-message';

        const browser = document.createElement('div');
        browser.className = 'embedded-browser';
        const toolbar = document.createElement('div');
        toolbar.className = 'embedded-browser-toolbar';
        const title = document.createElement('strong');
        title.textContent = target.name || '网页';
        const status = document.createElement('span');
        status.className = 'embedded-browser-status';
        status.setAttribute('role', 'status');
        status.textContent = '正在加载…';
        const controls = document.createElement('div');
        controls.className = 'embedded-browser-controls';
        const makeButton = (label, name) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'icon-command';
            button.textContent = label;
            button.title = name;
            button.setAttribute('aria-label', name);
            return button;
        };
        const back = makeButton('←', '后退');
        const forward = makeButton('→', '前进');
        const reload = makeButton('↻', '刷新');
        const close = makeButton('×', '关闭网页');
        controls.append(back, forward, reload, close);
        toolbar.append(title, status, controls);
        title.tabIndex = -1;

        const view = document.createElement('webview');
        view.className = 'embedded-browser-view';
        view.setAttribute('partition', 'persist:feed');
        view.setAttribute('src', target.url);
        view.setAttribute('allowpopups', 'false');
        if (target.userAgent) view.setAttribute('useragent', target.userAgent);

        const updateNavButtons = () => {
            try {
                back.disabled = !view.canGoBack();
                forward.disabled = !view.canGoForward();
            } catch (error) {
                back.disabled = true;
                forward.disabled = true;
            }
        };
        back.addEventListener('click', () => { if (view.canGoBack()) view.goBack(); });
        forward.addEventListener('click', () => { if (view.canGoForward()) view.goForward(); });
        reload.addEventListener('click', () => view.reload());
        close.addEventListener('click', () => {
            closeEmbeddedBrowser();
            document.getElementById('feed-channel-select').focus();
        });
        view.addEventListener('did-start-loading', () => { status.textContent = '正在加载…'; });
        view.addEventListener('dom-ready', () => { status.textContent = '已就绪'; updateNavButtons(); });
        view.addEventListener('did-stop-loading', updateNavButtons);
        view.addEventListener('did-navigate', updateNavButtons);
        view.addEventListener('did-navigate-in-page', updateNavButtons);
        view.addEventListener('did-fail-load', event => {
            if (!event.isMainFrame) return;
            status.textContent = '网页加载失败，请稍后重试';
        });

        const viewWrap = document.createElement('div');
        viewWrap.className = 'embedded-browser-view-wrap';
        viewWrap.appendChild(view);

        browser.append(toolbar, viewWrap);
        card.appendChild(browser);
        document.getElementById('leisure-browser').appendChild(card);
        state.embeddedBrowserCard = card;
        state.embeddedBrowserView = view;
        card.scrollIntoView({ block: 'start' });
        title.focus({ preventScroll: true });
    }

    async function openEmbeddedFeed(request) {
        const result = await window.desktopAPI.resolveEmbeddedFeedTarget(request);
        if (!result?.ok) throw new Error(result?.error || '网页打开失败，请重试。');
        if (state.leisureSession) await closeReader();
        if (document.getElementById('leisure-panel').hidden) return;
        showEmbeddedBrowser(result);
        feedback();
    }

    async function readOnDesktop(book) {
        const active = state.book ? 'reader-feedback' : 'leisure-feedback';
        try {
            await reader.flush();
            await window.desktopAPI.openNovelBook(book.book_id);
            feedback(`《${book.title}》已在桌面阅读窗打开`, false, active);
        } catch (error) {
            feedback(error.message || '未能打开桌面阅读窗', true, active);
        }
    }

    function renderBook(book) {
        const progress = state.progressByBook.get(book.book_id);
        const progressText = readingStatus(progress);
        const isImported = book.content_source === 'user';
        const desktopBtn = canDesktopRead() ? '<button type="button" data-desktop>桌面阅读</button>' : '';
        const item = document.createElement('article');
        item.className = 'book-item';
        item.innerHTML = `<button class="book-open" type="button" data-read>
            <span class="book-cover" aria-hidden="true">阅</span>
            <span><strong>${escapeHtml(book.title)}</strong>${book.description ? `<span class="book-description">${escapeHtml(book.description)}</span>` : ''}<small>${escapeHtml(book.author || '本地资料')} · ${progressText}</small></span>
        </button><div class="book-actions">${desktopBtn}${isImported ? '<button type="button" class="danger-command" data-delete>删除</button>' : ''}</div>`;
        item.querySelector('[data-read]').dataset.bookId = book.book_id;
        item.querySelector('[data-read]').addEventListener('click', () => openBook(book));
        const desktopReadBtn = item.querySelector('[data-desktop]');
        if (desktopReadBtn) {
            desktopReadBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                readOnDesktop(book);
            });
        }
        const deleteBtn = item.querySelector('[data-delete]');
        if (deleteBtn) {
            deleteBtn.addEventListener('click', async (event) => {
                event.stopPropagation();
                if (!confirm(`删除《${book.title}》？导入的进度会一并清除。`)) return;
                try {
                    await API.deleteNovel(book.book_id);
                    state.books = state.books.filter(b => b.book_id !== book.book_id);
                    state.progressByBook.delete(book.book_id);
                    renderLibrary();
                    document.getElementById('bookshelf-heading').focus();
                    feedback(`已删除《${book.title}》`);
                } catch (error) {
                    feedback(error.message || '删除失败', true);
                }
            });
        }
        document.getElementById('book-list').appendChild(item);
    }

    async function openBook(book) {
        const opening = ++state.opening;
        const openedAt = Date.now();
        try {
            closeEmbeddedBrowser();
            if (state.leisureSession) await closeReader(false);
            if (opening !== state.opening) return;
            feedback(`正在打开《${book.title}》…`);
            const [chapters, progress, session] = await Promise.all([
                API.listNovelChapters(book.book_id),
                API.getNovelProgress(book.book_id),
                API.openLeisureSession('builtin.novel', book.book_id)
            ]);
            if (opening !== state.opening) {
                if (session?.session_id) await API.closeLeisureSession(session.session_id);
                return;
            }
            state.book = book;
            state.leisureSession = session;
            document.getElementById('reader-book-title').textContent = book.title;
            document.getElementById('desktop-read-btn').hidden = !canDesktopRead();
            setReading(true);
            feedback();
            await reader.open(book, chapters.chapters, progress.progress, openedAt);
            if (opening !== state.opening || document.getElementById('leisure-panel').hidden) return;
            document.getElementById('novel-reader').scrollIntoView({ block: 'start' });
            document.getElementById('reader-chapter-title').focus({ preventScroll: true });
        } catch (error) {
            if (opening !== state.opening) return;
            if (state.book === book) await closeReader();
            feedback(error.message || '无法打开这本书，请重试。', true);
        }
    }

    async function closeReader(cancelOpening = true) {
        if (cancelOpening) ++state.opening;
        const session = state.leisureSession;
        state.leisureSession = null;
        state.book = null;
        const save = reader.close();
        setReading(false);
        feedback('', false, 'reader-feedback');
        if (session?.session_id) {
            try { await API.closeLeisureSession(session.session_id); } catch (_) { /* keep browsing */ }
        }
        await save;
        renderLibrary();
    }

    async function returnToShelf() {
        const bookId = state.book?.book_id;
        const closing = closeReader();
        const heading = document.getElementById('bookshelf-heading');
        heading.focus();
        await closing;
        if (document.activeElement !== heading) return;
        const target = Array.from(document.querySelectorAll('[data-read]'))
            .find(button => button.dataset.bookId === bookId);
        target?.focus();
    }

    function bindTabs() {
        const tabs = Array.from(document.querySelectorAll('.want-tab'));
        tabs.forEach(button => button.addEventListener('click', () => selectTab(button.dataset.tab, true)));
        document.querySelector('.want-tabs').addEventListener('keydown', event => {
            const index = tabs.indexOf(event.target);
            if (index === -1) return;
            const next = {
                ArrowLeft: (index - 1 + tabs.length) % tabs.length,
                ArrowRight: (index + 1) % tabs.length,
                Home: 0,
                End: tabs.length - 1
            }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const tab = tabs[next];
            selectTab(tab.dataset.tab, true);
            tab.focus();
        });
    }

    function bindSearch() {
        const composer = document.getElementById('workspace-composer');
        const query = document.getElementById('workspace-query');
        const clear = document.getElementById('clear-book-search');
        composer.addEventListener('submit', event => {
            event.preventDefault();
            state.query = query.value.trim();
            clear.hidden = !state.query;
            renderLibrary();
        });
        clear.addEventListener('click', () => {
            resetSearch();
            query.focus();
        });
        query.addEventListener('search', () => {
            if (!query.value && state.query) resetSearch();
        });
    }

    function bindBrowser() {
        if (!canDesktopFeed()) return;
        document.getElementById('leisure-web').hidden = false;
        const feedSelect = document.getElementById('feed-channel-select');
        const playBili = document.getElementById('play-bili-video-btn');
        const biliBar = document.getElementById('bili-video-bar');
        const biliInput = document.getElementById('bili-video-input');
        const biliGo = document.getElementById('bili-video-go');

        playBili.hidden = false;
        feedSelect.addEventListener('change', async () => {
            if (!feedSelect.value) return;
            feedSelect.disabled = true;
            feedback('正在打开网页…');
            try {
                await openEmbeddedFeed({ type: 'channel', channel: feedSelect.value });
            } catch (error) {
                feedback(error.message || '网页打开失败', true);
            } finally {
                feedSelect.disabled = false;
                feedSelect.value = '';
            }
        });
        playBili.addEventListener('click', () => {
            if (biliBar.hidden) {
                biliBar.hidden = false;
                playBili.setAttribute('aria-expanded', 'true');
                biliInput.focus();
            } else hideVideoInput();
        });
        const play = async () => {
            const value = biliInput.value.trim();
            if (!value) {
                biliInput.focus();
                return;
            }
            biliGo.disabled = true;
            feedback('正在解析链接…');
            try {
                await openEmbeddedFeed({ type: 'video', input: value });
                biliInput.value = '';
                hideVideoInput();
            } catch (error) {
                feedback(error.message || '链接解析失败', true);
            } finally {
                biliGo.disabled = false;
            }
        };
        biliGo.addEventListener('click', play);
        biliInput.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.isComposing && !biliGo.disabled) play();
            if (event.key === 'Escape' && !event.isComposing) {
                hideVideoInput();
                playBili.focus();
            }
        });
    }

    function bindEvents() {
        bindTabs();
        bindSearch();
        bindBrowser();
        document.getElementById('start-learning').addEventListener('click', () => {
            window.location.href = `learn.html?pet_id=${encodeURIComponent(state.petId)}`;
        });
        const importBtn = document.getElementById('import-novel-btn');
        const fileInput = document.getElementById('novel-file-input');
        importBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async () => {
            const [file] = fileInput.files;
            fileInput.value = '';
            if (!file) return;
            importBtn.disabled = true;
            feedback('正在导入…');
            try {
                const result = await API.importNovel(file);
                await loadLibrary();
                resetSearch();
                feedback(`已导入《${result.book.title}》（${result.book.chapter_count} 章）`);
            } catch (error) {
                feedback(error.message || '导入失败', true);
            } finally {
                importBtn.disabled = false;
            }
        });
        document.getElementById('close-reader').addEventListener('click', returnToShelf);
        document.getElementById('novel-reader').addEventListener('keydown', event => {
            if (event.key === 'Escape' && !event.isComposing && !document.querySelector('.novel-recap[open]')) returnToShelf();
        });
        document.getElementById('desktop-read-btn').addEventListener('click', () => {
            if (state.book) readOnDesktop(state.book);
        });
        document.getElementById('font-size-select').addEventListener('change', event => {
            state.readerSettings.fontSize = event.target.value;
            applyReaderSettings();
        });
        document.getElementById('line-height-select').addEventListener('change', event => {
            state.readerSettings.lineHeight = event.target.value;
            applyReaderSettings();
        });
        document.querySelectorAll('[data-reader-theme]').forEach(button => button.addEventListener('click', () => {
            state.readerSettings.theme = button.dataset.readerTheme;
            applyReaderSettings();
        }));
    }

    function init() {
        initAppShell('want');
        renderPetOptions();
        bindEvents();
        applyReaderSettings();
        const params = new URLSearchParams(location.search);
        const bookId = params.get('book_id');
        selectTab(bookId ? 'leisure' : params.get('tab'));
        loadLibrary().then(() => {
            if (!bookId || state.opening) return;
            const book = state.books.find(item => item.book_id === bookId);
            if (book) return openBook(book);
            feedback(state.libraryStatus || '当前书架中未找到这本书。', true);
        });
        initVisitEntry();
    }

    init();
})();
