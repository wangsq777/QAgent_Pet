(function () {
  'use strict';

  const BG_OPACITY_KEY = 'qagent_novel_bg_opacity';
  const TEXT_OPACITY_KEY = 'qagent_novel_text_opacity';
  const FONT_SIZE_KEY = 'qagent_novel_font_size';
  const TEXT_COLOR_KEY = 'qagent_novel_text_rgb';
  const state = {
    books: [],
    book: null,
    opening: 0,
    session: null
  };

  const els = {
    shell: document.querySelector('.novel-shell'),
    bookTitle: document.getElementById('novel-book-title'),
    operation: document.getElementById('novel-operation'),
    library: document.getElementById('novel-library'),
    libraryStatus: document.getElementById('novel-library-status'),
    bookList: document.getElementById('novel-book-list'),
    reader: document.getElementById('novel-reader'),
    readerContent: document.getElementById('reader-content'),
    backBtn: document.getElementById('novel-back'),
    importBtn: document.getElementById('novel-import'),
    closeBtn: document.getElementById('novel-close'),
    bgOpacityInput: document.getElementById('novel-bg-opacity'),
    textOpacityInput: document.getElementById('novel-text-opacity'),
    fontSizeInput: document.getElementById('novel-font-size'),
    swatches: document.querySelectorAll('.swatch')
  };

  const reader = NovelReader.create(window.desktopAPI);

  function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = value == null ? '' : String(value);
    return div.innerHTML;
  }

  // 背景与文字透明度分离:直接改 CSS 变量,窗口本身保持不透明,
  // 避免 setOpacity 把文字一起变淡。
  function setBgOpacity(value) {
    const v = Math.max(0.05, Math.min(0.95, Number(value) || 0.55));
    if (els.bgOpacityInput) els.bgOpacityInput.value = String(v);
    els.shell.style.setProperty('--panel-alpha', String(v));
    try { localStorage.setItem(BG_OPACITY_KEY, String(v)); } catch (_) {}
  }

  function setTextOpacity(value) {
    const v = Math.max(0.2, Math.min(1, Number(value) || 0.92));
    if (els.textOpacityInput) els.textOpacityInput.value = String(v);
    els.shell.style.setProperty('--text-alpha', String(v));
    try { localStorage.setItem(TEXT_OPACITY_KEY, String(v)); } catch (_) {}
  }

  function setFontSize(value) {
    const px = Math.max(13, Math.min(26, Math.round(Number(value) || 15)));
    if (els.fontSizeInput) els.fontSizeInput.value = String(px);
    els.shell.style.setProperty('--reader-font-size', `${px}px`);
    reader.align();
    try { localStorage.setItem(FONT_SIZE_KEY, String(px)); } catch (_) {}
  }

  function setTextColor(rgb) {
    const valid = /^\d{1,3},\s?\d{1,3},\s?\d{1,3}$/.test(rgb || '');
    if (!valid) return;
    els.shell.style.setProperty('--text-rgb', rgb);
    els.swatches.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.textRgb === rgb)));
    try { localStorage.setItem(TEXT_COLOR_KEY, rgb); } catch (_) {}
  }

  function restoreReadingPrefs() {
    let bg = 0.55;
    let text = 0.92;
    let fontSize = 15;
    let color = '245,245,250';
    try {
      const savedBg = parseFloat(localStorage.getItem(BG_OPACITY_KEY) || '');
      const savedText = parseFloat(localStorage.getItem(TEXT_OPACITY_KEY) || '');
      const savedSize = parseInt(localStorage.getItem(FONT_SIZE_KEY) || '', 10);
      const savedColor = localStorage.getItem(TEXT_COLOR_KEY);
      if (Number.isFinite(savedBg)) bg = savedBg;
      if (Number.isFinite(savedText)) text = savedText;
      if (Number.isFinite(savedSize)) fontSize = savedSize;
      if (savedColor) color = savedColor;
    } catch (_) {}
    setBgOpacity(bg);
    setTextOpacity(text);
    setFontSize(fontSize);
    setTextColor(color);
  }

  async function ensureBackend() {
    try {
      const result = await window.desktopAPI.ensureBackend();
      if (!result.ok) throw new Error(result.error || '后端启动失败');
      await window.desktopAPI.ensureSession();
      return true;
    } catch (error) {
      setLibraryStatus(error.message || '连接失败，请稍后重试', 'error');
      return false;
    }
  }

  function setLibraryStatus(text, status = '') {
    els.libraryStatus.dataset.state = status;
    els.libraryStatus.textContent = text;
  }

  function reportOperation(text, status = '') {
    els.operation.dataset.state = status;
    els.operation.textContent = text;
    els.operation.hidden = !text;
  }

  async function loadLibrary() {
    setLibraryStatus('正在加载…');
    els.bookList.replaceChildren();
    try {
      const response = await window.desktopAPI.listNovels();
      state.books = response.books || [];
      renderLibrary();
    } catch (error) {
      setLibraryStatus(error.message || '书架加载失败', 'error');
    }
  }

  function renderLibrary() {
    els.bookList.replaceChildren();
    if (!state.books.length) {
      setLibraryStatus('', 'empty');
      const heading = document.createElement('strong');
      heading.textContent = '书架暂时是空的';
      els.libraryStatus.append(heading, '点「导入」添加 TXT、EPUB 或 DOCX 小说。');
      return;
    }
    setLibraryStatus(`${state.books.length} 本读物`);
    for (const book of state.books) {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.className = 'book-item';
      button.type = 'button';
      button.dataset.bookId = book.book_id;
      button.innerHTML = `
        <span class="book-cover" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 5c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V4c-4-1-7-1-10 1Zm0 0v14"/>
          </svg>
        </span>
        <span class="book-info">
          <strong>${escapeHtml(book.title)}</strong>
          <small>${escapeHtml(book.author)}</small>
          <span class="book-description">${escapeHtml(book.description)}</span>
          <span class="book-progress">
            <span class="bar" aria-hidden="true"><span style="width:0%"></span></span>
            <small data-progress></small>
          </span>
        </span>
        <span class="book-indicator" aria-hidden="true">›</span>`;
      button.addEventListener('click', () => openBook(book));
      li.appendChild(button);
      els.bookList.appendChild(li);
      window.desktopAPI.getNovelProgress(book.book_id)
        .then(res => {
          const progress = res.progress;
          const percent = NovelReader.displayPercent(progress);
          const bar = li.querySelector('.book-progress .bar span');
          const text = li.querySelector('[data-progress]');
          if (bar) bar.style.width = `${percent}%`;
          if (text) text.textContent = percent >= 100 ? '已读完' : percent > 0 ? `已读 ${percent}%` : progress ? '阅读中' : '未读';
        })
        .catch(() => {});
    }
  }

  async function openBook(book) {
    const opening = ++state.opening;
    const openedAt = Date.now();
    try {
      setLibraryStatus('正在打开…');
      if (state.book) await Promise.all([reader.close(), closeSessionIfAny()]);
      if (opening !== state.opening) return;
      const [chaptersRes, progressRes, session] = await Promise.all([
        window.desktopAPI.listNovelChapters(book.book_id),
        window.desktopAPI.getNovelProgress(book.book_id),
        window.desktopAPI.openNovelSession(book.book_id)
      ]);
      if (opening !== state.opening) return;
      state.book = book;
      state.session = session;
      els.library.hidden = true;
      els.reader.hidden = false;
      els.backBtn.hidden = false;
      els.bookTitle.textContent = book.title;
      els.readerContent.focus({ preventScroll: true });
      await reader.open(book, chaptersRes.chapters, progressRes.progress, openedAt);
    } catch (error) {
      if (opening !== state.opening) return;
      state.book = null;
      closeSessionIfAny();
      revealLibrary();
      focusBook(book.book_id);
      setLibraryStatus(error.message || '打开失败', 'error');
    }
  }

  async function closeSessionIfAny() {
    if (state.session && state.session.session_id) {
      const { session_id } = state.session;
      state.session = null;
      try { await window.desktopAPI.closeNovelSession(session_id); } catch (_) {}
    }
  }

  async function openBookById(bookId) {
    if (!bookId) return;
    if (!state.books.some(book => book.book_id === bookId)) {
      const ok = await ensureBackend();
      if (!ok) return;
      await loadLibrary();
    }
    const book = state.books.find(item => item.book_id === bookId);
    if (!book) {
      // 书籍可能属于另一个账号(归属隔离),桌宠端不可见
      ++state.opening;
      state.book = null;
      await Promise.all([reader.close(), closeSessionIfAny()]);
      revealLibrary();
      setLibraryStatus('请先用当前桌面账号导入这本书。', 'error');
      return;
    }
    if (state.book && state.book.book_id === book.book_id && !els.reader.hidden) {
      await reader.refresh();
      return;
    }
    await openBook(book);
  }

  async function showLibrary() {
    const opening = ++state.opening;
    const bookId = state.book?.book_id;
    state.book = null;
    await Promise.all([reader.close(), closeSessionIfAny()]);
    if (opening !== state.opening) return;
    revealLibrary();
    await loadLibrary();
    if (opening === state.opening) focusBook(bookId);
  }

  function revealLibrary() {
    els.reader.hidden = true;
    els.library.hidden = false;
    els.backBtn.hidden = true;
    els.bookTitle.textContent = '书架';
  }

  function focusBook(bookId) {
    const bookButton = Array.from(els.bookList.querySelectorAll('.book-item'))
      .find(button => button.dataset.bookId === bookId);
    (bookButton || els.importBtn).focus();
  }

  async function importNovel() {
    els.importBtn.disabled = true;
    reportOperation('正在导入…');
    try {
      const result = await window.desktopAPI.importNovel();
      if (result?.canceled) return reportOperation('');
      reportOperation(result?.book ? `已导入《${result.book.title}》 · ${result.book.chapter_count} 章` : '导入完成');
      await loadLibrary();
    } catch (error) {
      reportOperation(error.message || '导入失败', 'error');
    } finally {
      els.importBtn.disabled = false;
    }
  }

  function bindEvents() {
    els.backBtn.addEventListener('click', showLibrary);
    els.closeBtn.addEventListener('click', () => {
      reader.flush();
      closeSessionIfAny();
      if (window.desktopAPI.hideNovel) window.desktopAPI.hideNovel();
    });
    els.importBtn.addEventListener('click', importNovel);
    els.bgOpacityInput.addEventListener('input', () => setBgOpacity(els.bgOpacityInput.value));
    els.textOpacityInput.addEventListener('input', () => setTextOpacity(els.textOpacityInput.value));
    els.fontSizeInput.addEventListener('input', () => setFontSize(els.fontSizeInput.value));
    els.swatches.forEach(btn => btn.addEventListener('click', () => setTextColor(btn.dataset.textRgb)));

    // 左右键切章时不抢占字号等滑块自身的方向键操作。
    window.addEventListener('keydown', event => {
      if (els.reader.hidden || event.target.matches('input, select')) return;
      if (event.key === 'ArrowLeft') reader.turn(-1);
      if (event.key === 'ArrowRight') reader.turn(1);
    });
  }

  async function init() {
    restoreReadingPrefs();
    bindEvents();
    if (window.desktopAPI.onOpenNovelBook) {
      window.desktopAPI.onOpenNovelBook((bookId) => { openBookById(bookId); });
    }
    const ok = await ensureBackend();
    if (ok) await loadLibrary();
  }

  init();
})();
