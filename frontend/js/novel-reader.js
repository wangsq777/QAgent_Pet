// Both the floating reader (IPC) and the control center (HTTP) use this API.
(function () {
    'use strict';

    function displayPercent(progress) {
        if (progress?.status === 'completed') return 100;
        return Math.min(99, Math.max(0, Math.round((progress?.percent || 0) * 100)));
    }

    function create(api, onProgress = () => {}) {
        const content = document.getElementById('reader-content');
        const title = document.getElementById('reader-chapter-title');
        const label = document.getElementById('reader-progress');
        const select = document.getElementById('chapter-select');
        const prev = document.getElementById('previous-chapter') || document.getElementById('prev-chapter');
        const next = document.getElementById('next-chapter');
        const recap = document.getElementById('reader-recap');
        const dialog = document.createElement('dialog');
        dialog.className = 'novel-recap';
        dialog.setAttribute('aria-labelledby', 'recap-title');
        dialog.innerHTML = '<button type="button">继续阅读</button><h2 id="recap-title">前情回顾</h2><section aria-live="polite"></section>';
        document.body.appendChild(dialog);
        dialog.querySelector('button').addEventListener('click', () => dialog.close());
        let active = null;
        let pending = null;
        let saving = Promise.resolve();
        let saveTimer, refreshTimer;

        function updateControls() {
            const { chapters, index, position, completed, failed } = active;
            const last = index === chapters.length - 1;
            select.value = chapters[index].chapter_id;
            prev.disabled = index === 0;
            recap.disabled = false;
            next.disabled = completed;
            next.textContent = completed ? '已读完' : last ? '标记读完' : '下一章';
            label.textContent = failed ? '进度未保存' :
                `${index + 1} / ${chapters.length} · 第 ${position + 1} 段`;
        }

        // Only align the logical paragraph. A larger viewport may clamp near
        // the end, so a programmatic scroll must never become a new bookmark.
        function align() {
            if (!active || active.loading || !content.clientHeight) return;
            const target = content.children[active.position];
            content.scrollTop = target.offsetTop - content.firstElementChild.offsetTop;
            active.top = content.scrollTop;
            active.width = content.clientWidth;
            active.height = content.clientHeight;
        }

        function firstVisible() {
            const paragraphs = content.children;
            const top = paragraphs[0].offsetTop + content.scrollTop + 1;
            let low = 0, high = paragraphs.length;
            while (low + 1 < high) {
                const middle = (low + high) >> 1;
                if (paragraphs[middle].offsetTop <= top) low = middle;
                else high = middle;
            }
            return low;
        }

        function capture() {
            if (!active || active.loading || !content.clientHeight || content.scrollTop === active.top) return;
            if (active.width !== content.clientWidth || active.height !== content.clientHeight) return align();
            active.top = content.scrollTop;
            const end = active.top > 0 && content.scrollHeight - content.clientHeight - active.top < 2;
            const position = end ? content.childElementCount - 1 : firstVisible();
            if (active.position !== position || active.chapterDone !== end) record(position, end);
        }

        // Timestamp the interaction itself, never a later blur, close or retry.
        function record(position, chapterDone, at = Date.now()) {
            const { book, chapters, index } = active;
            active.position = position;
            active.chapterDone = chapterDone;
            active.completed = chapterDone && index === chapters.length - 1;
            active.time = Math.max(at, active.time + 1);
            const body = {
                chapter_id: chapters[index].chapter_id,
                position,
                percent: (index + (chapterDone ? 1 : position / content.childElementCount)) / chapters.length,
                content_version: book.content_version,
                client_updated_at_utc: new Date(active.time).toISOString(),
                request_id: window.crypto.randomUUID?.() || `read-${active.time}-${Math.random()}`
            };
            active.requestId = body.request_id;
            pending = { bookId: book.book_id, body, view: active };
            updateControls();
            if (!saveTimer) saveTimer = setTimeout(flush, 200);
        }

        function flush() {
            capture();
            clearTimeout(saveTimer);
            saveTimer = null;
            if (!pending) return saving;
            const change = pending;
            pending = null;
            const { bookId, body, view } = change;
            saving = api.saveNovelProgress(bookId, body).then(saved => {
                onProgress(bookId, saved);
                if (view !== active || view.loading) return;
                const savedTime = Date.parse(saved.last_read_at_utc);
                if (savedTime > view.time || (savedTime === view.time && saved.request_id !== body.request_id)) {
                    return resume(saved);
                }
                if (view.failed && body.client_updated_at_utc === new Date(view.time).toISOString()) {
                    view.failed = false;
                    updateControls();
                }
            }).catch(() => {
                if (view !== active || view.loading || Date.parse(body.client_updated_at_utc) !== view.time) return;
                pending = change;
                view.failed = true;
                updateControls();
            });
            return saving;
        }

        async function show(index, progress = null, at = Date.now()) {
            if (!active?.chapters[index]) return;
            dialog.close();
            flush();
            // A late response for an earlier chapter/book cannot replace the new view.
            const { book, chapters } = active;
            const view = active = { book, chapters, index, loading: true, time: 0 };
            select.value = chapters[index].chapter_id;
            prev.disabled = next.disabled = recap.disabled = true;
            label.textContent = '正在加载…';
            content.replaceChildren();
            try {
                const chapter = await api.getNovelChapter(book.book_id, chapters[index].chapter_id);
                if (active !== view) return;
                title.textContent = chapter.title;
                // Paragraph numbers do not depend on wrapping, indentation or empty lines.
                const lines = chapter.content.split(/[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/).filter(line => line.trim());
                if (!lines.length) lines.push('');
                const fragment = document.createDocumentFragment();
                for (const line of lines) {
                    const p = document.createElement('p');
                    p.textContent = line;
                    fragment.appendChild(p);
                }
                content.replaceChildren(fragment);
                view.loading = false;
                view.position = Math.min(lines.length - 1, Math.max(0, progress?.position || 0));
                view.requestId = progress?.request_id;
                view.chapterDone = progress?.percent >= (index + 1) / chapters.length;
                view.completed = progress?.status === 'completed' && index === chapters.length - 1;
                if (progress) view.time = Date.parse(progress.last_read_at_utc) || 0;
                updateControls();
                align();
                if (!progress) {
                    record(0, false, at);
                    await flush();
                }
            } catch (error) {
                if (active !== view) return;
                label.textContent = '加载失败';
                content.textContent = error.message || '加载章节失败';
                prev.disabled = index === 0;
                next.disabled = index === chapters.length - 1;
            }
        }

        function resume(progress, at) {
            const savedIndex = progress?.content_version === active.book.content_version
                ? active.chapters.findIndex(ch => ch.chapter_id === progress.last_chapter_id) : -1;
            return savedIndex < 0 ? show(0, null, at) : show(savedIndex, progress);
        }

        async function refresh() {
            const view = active;
            if (!view || view.loading) return;
            await flush();
            if (active !== view) return;
            try {
                const { progress } = await api.getNovelProgress(view.book.book_id);
                if (active !== view || !progress || Date.parse(progress.last_read_at_utc) <= view.time) return;
                onProgress(view.book.book_id, progress);
                await resume(progress);
            } catch (_) { /* Keep the current chapter readable when offline. */ }
        }

        function onFocus() {
            // The other window sends its final save on blur.
            clearTimeout(refreshTimer);
            refreshTimer = setTimeout(refresh, 200);
        }

        async function showRecap() {
            const view = active;
            const output = dialog.querySelector('section');
            output.textContent = '正在核对本机阅读进度…';
            dialog.showModal();
            try {
                await flush();
                if (active !== view || !dialog.open) return;
                if (view.failed) throw new Error('进度未保存，请稍后再试。');
                const result = await api.getNovelRecap(view.book.book_id);
                if (active !== view || !dialog.open) return;
                if (result.sections.length && result.request_id !== view.requestId) {
                    throw new Error('另一个窗口已更改阅读位置。请先确认当前进度，再回顾前情。');
                }
                output.replaceChildren();
                const add = (tag, value) => {
                    const node = document.createElement(tag);
                    node.textContent = value;
                    output.appendChild(node);
                };
                add('p', result.message);
                for (const section of result.sections) {
                    add('h3', section.chapter_title);
                    add('p', section.excerpt);
                }
            } catch (error) {
                if (active === view && dialog.open) output.textContent = error.message || '暂时无法回顾前情';
            }
        }

        recap.addEventListener('click', showRecap);
        content.addEventListener('scroll', capture);
        new ResizeObserver(align).observe(content);
        window.addEventListener('blur', flush);
        window.addEventListener('pagehide', flush);
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', () => document.hidden ? flush() : onFocus());
        select.addEventListener('change', () => show(select.selectedIndex));
        prev.addEventListener('click', () => turn(-1));
        next.addEventListener('click', () => {
            if (active.index < active.chapters.length - 1) return turn(1);
            record(content.childElementCount - 1, true);
            align();
            flush();
        });

        function close() {
            dialog.close();
            const saved = flush();
            active = null;
            prev.disabled = next.disabled = select.disabled = recap.disabled = true;
            clearTimeout(refreshTimer);
            content.replaceChildren();
            return saved;
        }

        function open(book, chapters, progress, openedAt) {
            if (!chapters.length) throw new Error('这本书暂无章节');
            select.disabled = false;
            select.replaceChildren(...chapters.map((ch, i) => new Option(`${i + 1}. ${ch.title}`, ch.chapter_id)));
            active = { book, chapters, loading: true };
            return resume(progress, openedAt);
        }

        async function turn(direction) {
            const view = active;
            if (!view || view.loading || dialog.open || !view.chapters[view.index + direction]) return;
            // A short chapter has no scroll event. Explicitly advancing from
            // its end confirms it was read. Jumping via the directory does not.
            if (direction > 0 && !view.chapterDone && content.scrollHeight <= content.clientHeight + 1) {
                record(content.childElementCount - 1, true);
                await flush();
                if (active !== view) return;
            }
            return show(view.index + direction, null, Math.max(Date.now(), view.time + 1));
        }

        return { open, close, flush, refresh, align, turn };
    }

    window.NovelReader = { create, displayPercent };
})();
