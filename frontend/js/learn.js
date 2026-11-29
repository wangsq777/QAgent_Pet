/**
 * 陪我学：开源项目导读页面逻辑
 *
 * 状态机：input -> analyzing -> outline -> teach -> complete
 * 支持 URL 参数 pet_id（必填）和 session_id（可选，刷新恢复）
 */

(function () {
    'use strict';

    // ============ 宠物展示工具（与 app.js 保持一致的 emoji/头像逻辑） ============

    const PET_EMOJIS = {
        'hot_dog': '🐕', 'cold_cat': '🐱', 'mouse': '🐹',
        'dog': '🐕', 'cat': '🐱', 'hamster': '🐹',
        'panda': '🐼', 'tiger': '🐯', 'lion': '🦁', 'snake': '🐍',
        'cheetah': '🐆', 'deer': '🦌', 'lamb': '🐑', 'pig': '🐷',
        'horse': '🐴', 'rabbit': '🐰', 'bird': '🐦', 'fox': '🦊', 'bear': '🐻'
    };

    const PRESET_IMAGES = {
        'hot_dog': 'images/hot_dog.png', 'cold_cat': 'images/cold_cat.png', 'mouse': 'images/mouse.png',
        'dog': 'images/hot_dog.png', 'cat': 'images/cold_cat.png', 'hamster': 'images/mouse.png',
        'panda': 'images/panda.png', 'tiger': 'images/tiger.png', 'lion': 'images/lion.png',
        'snake': 'images/snake.png', 'cheetah': 'images/cheetah.png', 'deer': 'images/deer.png',
        'lamb': 'images/lamb.png', 'pig': 'images/pig.png', 'horse': 'images/horse.png'
    };

    const PRESET_PET_IDS = new Set(['hot_dog', 'cold_cat', 'mouse']);
    const PRESET_NAMES = { 'hot_dog': 'Hot Dog', 'cold_cat': 'Cold Cat', 'mouse': '鼠鼠' };


    function getPetEmoji(petType) {
        return PET_EMOJIS[petType] || '🐾';
    }

    function getPetPresetImage(petType) {
        return PRESET_IMAGES[petType] || '';
    }

    /**
     * 解析当前要陪伴的宠物信息（依据 pet_id 判断预置/自定义）。
     * 返回 { petId, isCustom, petName, emoji, avatarUrl, rawPetType }
     */
    function resolveCompanionPet(petId) {
        const isCustom = !PRESET_PET_IDS.has(petId);
        let petName = '我的宠物';
        let rawPetType = petId;
        let avatarUrl = '';

        if (isCustom && localStorage.getItem('qagent_custom_pet_id') === petId) {
            petName = localStorage.getItem('qagent_custom_pet_name') || '我的宠物';
            avatarUrl = localStorage.getItem('qagent_custom_avatar') || '';
            try {
                const stored = localStorage.getItem('qagent_custom_pet');
                if (stored) rawPetType = JSON.parse(stored).pet_type || petId;
            } catch (e) { /* ignore */ }
        } else if (!isCustom) {
            petName = PRESET_NAMES[petId] || '宠物';
            rawPetType = petId;
        }

        const emoji = getPetEmoji(rawPetType);
        // 自定义宠物优先用自定义头像，其次按 rawPetType 查预置图，最后 emoji
        if (isCustom && avatarUrl) {
            return { petId, isCustom, petName, emoji, avatarUrl, rawPetType };
        }
        const presetImg = getPetPresetImage(isCustom ? rawPetType : petId);
        return { petId, isCustom, petName, emoji, avatarUrl: presetImg, rawPetType };
    }

    function renderCompanion(pet) {
        const avatar = document.getElementById('companion-avatar');
        const nameEl = document.getElementById('companion-name');

        nameEl.textContent = pet.petName;
        if (pet.avatarUrl) {
            const img = document.createElement('img');
            img.alt = pet.petName;
            img.onerror = () => img.replaceWith(pet.emoji);
            img.src = pet.avatarUrl;
            avatar.replaceChildren(img);
        } else {
            avatar.textContent = pet.emoji;
        }
        const typeEl = document.getElementById('companion-type');
        if (typeEl) typeEl.textContent = pet.isCustom ? '自定义陪学伙伴' : '预置陪学伙伴';
    }

    function setCompanionStatus(text) {
        const el = document.getElementById('companion-status');
        if (el) el.textContent = text;
    }

    function setCompanionComment(text) {
        const el = document.getElementById('companion-comment-text');
        if (el) el.textContent = text || '';
    }

    // ============ 极简 Markdown 渲染（用于 teacher_content） ============

    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text == null ? '' : String(text);
        return div.innerHTML;
    }

    function escapeAttr(text) {
        return escapeHtml(text).replace(/"/g, '&quot;');
    }

    /**
     * 将 markdown 文本渲染为 HTML。支持：标题、段落、无序/有序列表、
     * 行内代码、代码块、粗体、链接。对原始文本先按行转义，避免 XSS。
     */
    function renderMarkdown(md) {
        if (!md) return '';
        const lines = String(md).replace(/\r\n/g, '\n').split('\n');
        const out = [];
        let i = 0;
        let inUl = false, inOl = false;

        function closeLists() {
            if (inUl) { out.push('</ul>'); inUl = false; }
            if (inOl) { out.push('</ol>'); inOl = false; }
        }

        function inline(text) {
            // 行内代码先占位，避免后续转义影响
            const codes = [];
            let s = text.replace(/`([^`]+)`/g, (_, c) => {
                codes.push(c);
                return `\`CODE${codes.length - 1}\``;
            });
            s = escapeHtml(s);
            // 粗体
            s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
            // 学习引用只链接到本次固定版本中实际读取的行。
            s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, u) => {
                if (locateCitation(u)) {
                    return `<a href="${escapeAttr(u)}" target="_blank" rel="noopener noreferrer">${t}</a>`;
                }
                return t;
            });
            // 还原行内代码
            s = s.replace(/`CODE(\d+)`/g, (_, n) => `<code>${escapeHtml(codes[+n])}</code>`);
            return s;
        }

        while (i < lines.length) {
            const line = lines[i];

            // 代码块
            const fence = line.match(/^```(\w*)\s*$/);
            if (fence) {
                closeLists();
                const buf = [];
                i++;
                while (i < lines.length && !/^```\s*$/.test(lines[i])) {
                    buf.push(lines[i]);
                    i++;
                }
                i++; // 跳过结束 ```
                out.push(`<pre><code>${escapeHtml(buf.join('\n'))}</code></pre>`);
                continue;
            }

            // 标题
            const h = line.match(/^(#{1,6})\s+(.*)$/);
            if (h) {
                closeLists();
                const level = h[1].length;
                out.push(`<h${level}>${inline(h[2])}</h${level}>`);
                i++;
                continue;
            }

            // 有序列表
            const ol = line.match(/^\s*\d+\.\s+(.*)$/);
            if (ol) {
                if (!inOl) { closeLists(); out.push('<ol>'); inOl = true; }
                out.push(`<li>${inline(ol[1])}</li>`);
                i++;
                continue;
            }

            // 无序列表
            const ul = line.match(/^\s*[-*+]\s+(.*)$/);
            if (ul) {
                if (!inUl) { closeLists(); out.push('<ul>'); inUl = true; }
                out.push(`<li>${inline(ul[1])}</li>`);
                i++;
                continue;
            }

            // 空行
            if (line.trim() === '') {
                closeLists();
                i++;
                continue;
            }

            // 普通段落
            closeLists();
            out.push(`<p>${inline(line)}</p>`);
            i++;
        }
        closeLists();
        return out.join('\n');
    }

    // ============ 页面状态管理 ============

    const state = {
        generation: 0,
        mode: 'overview',
        revision: '',
        files: [],
        checkpoint: {},
        partialLesson: '',
        pendingTurn: null,
        petId: null,
        pet: null,
        sessionId: null,
        githubUrl: '',
        repoFullName: '',
        outline: [],          // [{chapter_id, title, learning_goal, focus_paths}]
        currentChapter: 1,
        totalChapters: 0,
        rewardedChapters: [],
        status: 'active',     // active / paused / completed
        activeChapterId: null,
        chapterMessages: {},  // { chapterId: [ {role, target, content} ] }
        busy: false
    };

    const STATES = ['state-input', 'state-analyzing', 'state-outline', 'state-teach', 'state-complete'];

    function showState(name) {
        STATES.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = (id === name) ? '' : 'none';
        });
    }

    function setLoading(on) {
        const el = document.getElementById('loading');
        if (el) el.style.display = on ? '' : 'none';
    }

    function setFooter(visible) {
        const el = document.getElementById('learn-footer');
        if (el) el.style.display = visible ? '' : 'none';
    }

    function setProgressText(current, total) {
        const el = document.getElementById('learn-chapter-progress');
        if (!el) return;
        if (total && total > 0) {
            el.style.display = '';
            el.textContent = `第 ${current} / ${total} 章`;
        } else {
            el.style.display = 'none';
        }
    }

    function setRepoName(name) {
        const el = document.getElementById('learn-repo-name');
        if (el) el.textContent = name || '陪我学';
        state.repoFullName = name || '';
    }

    function setPauseBtn(visible) {
        const el = document.getElementById('pause-btn');
        if (el) el.style.display = visible ? '' : 'none';
    }

    function toast(msg) {
        alert(msg);
    }

    // ============ 初始化 ============

    function parseQuery() {
        const params = new URLSearchParams(window.location.search);
        return {
            petId: params.get('pet_id') || '',
            sessionId: params.get('session_id') || ''
        };
    }

    function init() {
        const { petId, sessionId } = parseQuery();
        if (!petId) {
            toast('缺少宠物参数，请从宠物选择页进入');
            setTimeout(() => window.location.href = 'index.html', 1500);
            return;
        }
        state.petId = petId;
        state.pet = resolveCompanionPet(petId);
        renderCompanion(state.pet);

        bindEvents();

        if (sessionId) {
            state.sessionId = sessionId;
            recoverSession(sessionId);
        } else {
            showState('state-input');
            setCompanionStatus(`${state.pet.petName} 准备好陪你学啦～`);
            loadHistory();
        }
    }

    // ============ 历史学习记录 ============

    function formatHistoryTime(iso) {
        if (!iso) return '';
        // 后端返回 "YYYY-MM-DD HH:MM:SS"（无时区），补 T 按本地时间解析，兼容各浏览器
        const d = new Date(String(iso).replace(' ', 'T'));
        if (isNaN(d.getTime())) return '';
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    async function loadHistory() {
        if (typeof window.API.getLearningSessions !== 'function') return;
        const section = document.getElementById('history-section');
        const list = document.getElementById('history-list');
        if (!section || !list) return;
        try {
            const res = await window.API.getLearningSessions();
            const sessions = (res && res.sessions) || [];
            if (!sessions.length) return;
            const badgeMap = { active: '进行中', paused: '已暂停', completed: '已完成' };
            list.innerHTML = '';
            sessions.forEach(s => {
                const card = document.createElement('div');
                card.className = 'history-item';
                const badge = badgeMap[s.status] || s.status || '';
                const when = formatHistoryTime(s.created_at);
                card.innerHTML = `
                    <div class="history-main">
                        <h4>${escapeHtml(s.repo_full_name || '未知项目')}</h4>
                        <p>第 ${s.current_chapter || 1}/${s.total_chapters || '?'} 章 · ${escapeHtml(badge)}${when ? ' · ' + escapeHtml(when) : ''}</p>
                    </div>
                    <span class="history-go">继续 ›</span>`;
                card.addEventListener('click', () => {
                    window.location.href = `learn.html?pet_id=${encodeURIComponent(s.pet_id)}&session_id=${encodeURIComponent(s.session_id)}`;
                });
                list.appendChild(card);
            });
            section.style.display = '';
        } catch (e) {
            // 历史加载失败不阻塞主流程，静默隐藏
        }
    }

    function bindEvents() {
        document.getElementById('back-btn').addEventListener('click', goBack);
        document.getElementById('analyze-btn').addEventListener('click', onAnalyze);
        document.getElementById('github-url-input').addEventListener('keydown', e => {
            if (e.key === 'Enter') onAnalyze();
        });
        document.getElementById('start-learn-btn').addEventListener('click', onStartLearn);
        document.getElementById('regenerate-btn').addEventListener('click', onAnalyze);
        document.getElementById('next-chapter-btn').addEventListener('click', onNextChapter);
        for (const action of ['ask', 'hint', 'detail', 'answer', 'verify']) {
            document.getElementById(action + '-btn').addEventListener('click', () => onAsk(action));
        }
        document.getElementById('retry-lesson').addEventListener('click', teachCurrentChapter);
        document.getElementById('state-teach').addEventListener('click', event => {
            const link = event.target.closest('a[href]');
            const position = link && locateCitation(link.href);
            if (position) changePosition(position.path, position.line);
        });
        const file = document.getElementById('source-file');
        file.addEventListener('change', () => changePosition(file.value, 1));
        document.getElementById('source-line').addEventListener('change', e => changePosition(file.value, e.target.value));
        document.getElementById('pause-btn').addEventListener('click', onPause);
        document.getElementById('back-chat-btn').addEventListener('click', goBack);
        document.getElementById('restart-btn').addEventListener('click', onRestart);
        document.getElementById('question-input').addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.isComposing) onAsk(state.mode === 'trace' ? 'answer' : 'ask');
        });
    }

    function goBack() {
        if (confirm('返回将离开当前学习页面，进度已自动保存。确定返回吗？')) {
            window.location.href = 'want.html?ui=3&tab=learn';
        }
    }

    // ============ 流程：分析项目 ============

    async function onAnalyze() {
        const input = document.getElementById('github-url-input');
        const url = (input.value || '').trim();
        if (!url) { toast('请输入 GitHub 仓库地址'); return; }
        if (!/^https?:\/\/github\.com\//i.test(url)) {
            toast('请输入 github.com 开头公开仓库地址');
            return;
        }
        state.githubUrl = url;
        setBusy(true);
        showState('state-analyzing');
        setCompanionStatus('正在分析项目，稍等一下下～');

        try {
            state.mode = document.querySelector('input[name="study-mode"]:checked').value;
            const outline = await window.API.analyzeLearningRepo(state.petId, url, state.mode);
            applyOutline(outline);
            renderOutline();
            showState('state-outline');
            setCompanionStatus(`${state.pet.petName} 看完大纲啦，确认一下就开始学吧`);
        } catch (e) {
            toast(e.message || '分析项目失败');
            showState('state-input');
            setCompanionStatus('分析失败了，再试试看？');
        } finally {
            setBusy(false);
        }
    }

    function applyOutline(outline) {
        state.outline = (outline && outline.chapters) ? outline.chapters : [];
        state.revision = outline.revision;
        state.totalChapters = state.outline.length;
        state.repoFullName = outline.repo_full_name || outline.repo_name || '';
        const summaryEl = document.getElementById('outline-summary');
        if (summaryEl) {
            summaryEl.textContent = outline.project_summary || outline.description || '';
        }
    }

    function renderOutline() {
        const list = document.getElementById('outline-list');
        if (!list) return;
        list.innerHTML = '';
        setRepoName(state.repoFullName);
        state.outline.forEach((ch, idx) => {
            const card = document.createElement('div');
            card.className = 'outline-item';
            const focus = (ch.focus_paths || []).slice(0, 4).join('、');
            card.innerHTML = `
                <div class="num">${idx + 1}</div>
                <div class="info">
                    <h4>${escapeHtml(ch.title || '')}</h4>
                    <p>${escapeHtml(ch.learning_goal || '')}</p>
                    ${focus ? `<div class="focus-paths">关注：${escapeHtml(focus)}</div>` : ''}
                </div>`;
            list.appendChild(card);
        });
    }

    // ============ 流程：开始学习 ============

    async function onStartLearn() {
        if (state.busy) return;
        setBusy(true);
        setCompanionStatus('正在创建学习会话…');
        try {
            const res = await window.API.createLearningSession(state.petId, state.githubUrl, state.outline, state.revision, state.mode);
            state.sessionId = res.learning_session_id;
            state.currentChapter = res.current_chapter || 1;
            state.rewardedChapters = [];
            state.status = 'active';
            // 把 session_id 写进 URL：刷新/误关页面后可凭链接恢复现场
            try {
                const url = new URL(window.location.href);
                url.searchParams.set('session_id', state.sessionId);
                window.history.replaceState(null, '', url.toString());
            } catch (e) { /* file:// 等场景下忽略 */ }
            await teachCurrentChapter();
        } catch (e) {
            toast(e.message || '创建学习会话失败');
            showState('state-outline');
            setCompanionStatus('创建失败了，再试试？');
        } finally {
            setBusy(false);
        }
    }

    // ============ 流程：章节教学 ============

    function sourceUrl(file, line) {
        // Use the same RFC 3986 path encoding as the backend citation builder.
        const path = file.path.split('/').map(part => encodeURIComponent(part)
            .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
        return `https://github.com/${state.repoFullName}/blob/${state.revision}/${path}#L${line}`;
    }

    function locateCitation(url) {
        const match = /#L(\d+)(?:-L(\d+))?$/.exec(url);
        if (!match) return null;
        const start = Number(match[1]), end = Number(match[2] || match[1]);
        const file = state.files.find(f => sourceUrl(f, start) + (match[2] ? '-L' + end : '') === url);
        if (!file || start < 1 || end < start || end > sourceLines(file).length) return null;
        return {path: file.path, line: start};
    }

    function sourceLines(file) {
        const lines = file.content.replace(/\r\n?/g, '\n').split('\n');
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
        return lines;
    }

    function displaySource(path, line) {
        const file = state.files.find(f => f.path === path);
        const reader = document.getElementById('source-reader');
        reader.hidden = !file;
        if (!file) return;
        const lines = sourceLines(file);
        line = Math.min(lines.length, Math.max(1, Number.parseInt(line, 10) || 1));
        const field = document.getElementById('source-line');
        field.value = line;
        field.max = lines.length;
        document.getElementById('source-file').value = path;
        document.getElementById('source-link').href = sourceUrl(file, line);
        document.getElementById('source-code').textContent = lines.slice(line - 1, line + 15)
            .map((code, index) => `${line + index}  ${code}`).join('\n');
        return line;
    }

    async function changePosition(path, line) {
        if (state.busy) return;
        const previous = state.checkpoint;
        const validLine = displaySource(path, line);
        if (!validLine) return;
        setBusy(true);
        try {
            await window.API.saveReadingPosition(state.sessionId, state.activeChapterId, path, validLine);
            state.checkpoint = {...previous, focus_path: path, focus_line: validLine};
        } catch (error) {
            displaySource(previous.focus_path, previous.focus_line);
            toast(error.message);
        } finally {
            setBusy(false);
        }
    }

    function renderCheckpoint() {
        const cp = state.checkpoint;
        const parts = [];
        if (cp.last_question) parts.push(`上次的问题：${cp.last_question}`);
        if (cp.next_step) parts.push(`下一步：${cp.next_step}`);
        setCompanionComment(parts.join('\n') || '读到哪里，我会替你记住。');
    }

    async function teachCurrentChapter() {
        const chapterId = state.currentChapter;
        const chapter = state.outline.find(c => c.chapter_id === chapterId);
        if (!chapter) return showComplete();
        const sessionId = state.sessionId;
        const generation = ++state.generation;
        const active = () => state.generation === generation;
        state.activeChapterId = chapterId;
        state.files = [];
        state.checkpoint = {};
        state.partialLesson = '';
        document.getElementById('source-reader').hidden = true;
        document.getElementById('retry-lesson').hidden = true;
        document.getElementById('answer-btn').hidden = state.mode !== 'trace';
        setPauseBtn(true);
        setFooter(true);
        setProgressText(chapterId, state.totalChapters);
        showState('state-teach');
        updateNextBtnLabel();
        const history = state.chapterMessages[chapterId] || [];
        const lesson = history.find(m => m.role === 'teacher' && !m.target);
        const content = document.getElementById('teacher-content');
        const render = text => renderTeacherContent(chapter.title, chapter.learning_goal, text);
        render(lesson?.content || '');
        renderQaList(chapterId);
        setCompanionStatus('正在打开本章源码…');
        renderCheckpoint();
        setBusy(true);
        try {
            const opened = await window.API.openLearningChapter(sessionId, chapterId);
            if (!active()) return;
            state.revision = opened.revision;
            state.files = opened.files;
            state.checkpoint = opened.checkpoint;
            const select = document.getElementById('source-file');
            select.replaceChildren(...state.files.map(f => new Option(f.path, f.path)));
            displaySource(state.checkpoint.focus_path, state.checkpoint.focus_line);
            renderCheckpoint();
            renderQaList(chapterId);
            if (lesson) render(lesson.content);
            const status = state.files.length ? '可以选中代码追问，也可以直接输入问题。' : '本章没有可引用的源码片段。';
            setCompanionStatus(lesson && !lesson.metadata?.revision ? '这是以前保存的导读，追问会参考本次取得的源码。' : status);
        } catch (error) {
            setCompanionStatus(error.message);
            document.getElementById('retry-lesson').hidden = false;
            return;
        } finally {
            if (active()) setBusy(false);
        }
        if (lesson) return;
        // The reader is interactive while the opening streams. Ignore responses from a chapter already left.
        const failed = message => {
            if (!active()) return;
            setCompanionStatus(message);
            document.getElementById('retry-lesson').hidden = false;
        };
        let finished = false;
        window.API.streamTeachLearningChapter(sessionId, chapterId, {
            onTeacherDelta: text => {
                if (!active()) return;
                state.partialLesson += text;
                content.textContent = state.partialLesson;
            },
            onTeacherDone: text => {
                if (!active()) return;
                finished = true;
                state.partialLesson = '';
                pushQa(chapterId, {role: 'teacher', target: null, content: text, metadata: {revision: state.revision}});
                render(text);
            },
            onError: message => { finished = true; failed(message); },
        }).then(() => { if (!finished) failed('导读中断，可以重新加载。'); }).catch(e => failed(e.message));
    }

    function updateNextBtnLabel() {
        const btn = document.getElementById('next-chapter-btn');
        if (!btn) return;
        const isLast = state.currentChapter >= state.totalChapters;
        btn.textContent = isLast ? '完成本章并结束学习' : '完成本章，下一章';
    }

    function renderTeacherContent(title, goal, content) {
        const titleEl = document.getElementById('chapter-title');
        const goalEl = document.getElementById('chapter-goal');
        const contentEl = document.getElementById('teacher-content');
        if (titleEl) titleEl.textContent = title || '';
        if (goalEl) goalEl.textContent = goal ? `🎯 ${goal}` : '';
        if (!contentEl) return;
        contentEl.innerHTML = renderMarkdown(content || '');
    }

    async function onAsk(action) {
        if (state.busy || !state.activeChapterId) return;
        const input = document.getElementById('question-input');
        const typed = input.value.trim();
        const defaults = {hint: '给我一个关于当前任务的提示', detail: '详细解释这里的运行过程', verify: '逐跳核验刚才讲到的调用链'};
        const question = typed || defaults[action];
        if (!question) { input.focus(); return; }
        const selection = window.getSelection();
        const relevant = selection?.anchorNode && document.querySelector('.teach-content-area').contains(selection.anchorNode);
        const passage = (relevant && selection.toString() || state.partialLesson.slice(-1500)).slice(0, 1500);
        const chapterId = state.activeChapterId;
        const signature = JSON.stringify([state.sessionId, chapterId, state.checkpoint.focus_path,
            state.checkpoint.focus_line, action, question]);
        if (state.pendingTurn?.signature !== signature) {
            state.pendingTurn = {signature, id: crypto.randomUUID(), passage};
        }
        setBusy(true);
        setCompanionStatus(action === 'verify' ? '正在逐跳核对源码…' : `${state.pet.petName} 正在读这段代码…`);
        try {
            const res = await window.API.askLearningQuestion(state.sessionId, 'pet', question, chapterId, action,
                state.pendingTurn.passage, state.pendingTurn.id);
            state.pendingTurn = null;
            pushQa(chapterId, {role: 'user', target: 'pet', content: question});
            pushQa(chapterId, {role: 'pet', target: 'pet', content: res.answer, metadata: res.metadata});
            renderQaList(chapterId);
            input.value = '';
            Object.assign(state.checkpoint, {last_question: res.last_question, next_step: res.next_step});
            renderCheckpoint();
            setCompanionStatus('可以继续追问或查看下一段源码。');
        } catch (error) {
            setCompanionStatus(error.message || '回答失败，请重试');
        } finally {
            setBusy(false);
        }
    }

    function pushQa(chapterId, msg) {
        if (!state.chapterMessages[chapterId]) state.chapterMessages[chapterId] = [];
        state.chapterMessages[chapterId].push(msg);
    }

    function renderQaList(chapterId) {
        const list = document.getElementById('qa-list');
        list.replaceChildren();
        for (const m of state.chapterMessages[chapterId] || []) {
            if (!m.target && m.role !== 'user') continue;
            const item = document.createElement('div');
            item.className = 'qa-item';
            const label = document.createElement('div');
            label.className = 'qa-tag';
            const practice = {assisted: '提示后答对', independent: '独立答对', attempted: '已尝试'};
            const badge = practice[m.metadata?.practice];
            if (badge && m.metadata.exercise) label.title = m.metadata.exercise;
            label.textContent = m.role === 'user' ? '我' : [state.pet.petName, badge].filter(Boolean).join(' · ');
            const body = document.createElement('div');
            body.className = 'qa-answer';
            if (m.role === 'user') body.textContent = m.content;
            else body.innerHTML = renderMarkdown(m.content);
            item.append(label, body);
            list.append(item);
        }
        list.scrollTop = list.scrollHeight;
    }

    // ============ 流程：下一章 / 完成 ============

    async function onNextChapter() {
        if (state.busy || !state.activeChapterId) return;
        const chapterId = state.activeChapterId;
        setBusy(true);
        setCompanionStatus('记录进度中…');
        try {
            const res = await window.API.completeLearningChapter(state.sessionId, chapterId);
            if (res.intimacy_change > 0) {
                setCompanionStatus(`亲密 +${res.intimacy_change}！${state.pet.petName} 很开心`);
            }
            const next = res.next_chapter || (chapterId + 1);
            if (next > state.totalChapters || res.all_chapters_rewarded) {
                await finishSession();
            } else {
                state.currentChapter = next;
                await teachCurrentChapter();
            }
        } catch (e) {
            toast(e.message || '完成章节失败');
            setCompanionStatus('出错了，可重试');
        } finally {
            setBusy(false);
        }
    }

    async function finishSession() {
        setBusy(true);
        setCompanionStatus('结算学习奖励中…');
        try {
            const res = await window.API.completeLearningSession(state.sessionId);
            const desc = document.getElementById('complete-desc');
            if (desc) {
                const gain = res.intimacy_change || 0;
                desc.textContent = `恭喜你读完了整个项目「${state.repoFullName}」！${gain > 0 ? `共获得亲密 +${gain}，${state.pet.petName} 和你更亲近了～` : ''}`;
            }
            setCompanionComment('学完啦！主人好厉害！');
            setCompanionStatus('学习完成 🎉');
            setProgressText(state.totalChapters, state.totalChapters);
            state.generation++;
            showComplete();
        } catch (e) {
            toast(e.message || '结算学习奖励失败');
        } finally {
            setBusy(false);
        }
    }

    function showComplete() {
        const list = document.getElementById('practice-summary');
        const progress = new Map();
        for (const [chapterId, messages] of Object.entries(state.chapterMessages)) {
            const chapter = state.outline.find(c => c.chapter_id === Number(chapterId));
            for (const m of messages) {
                if (!m.metadata?.practice) continue;
                const goal = m.metadata.exercise || chapter?.learning_goal;
                progress.set(`第${chapterId}章 · ${goal}`, m.metadata.practice);
            }
        }
        const labels = {assisted: '提示后答对', independent: '独立答对', attempted: '已尝试'};
        list.replaceChildren();
        for (const [goal, grade] of progress) {
            const item = document.createElement('li');
            item.textContent = `${goal}（${labels[grade]}）`;
            list.append(item);
        }
        list.hidden = !progress.size;
        setFooter(false);
        setPauseBtn(false);
        showState('state-complete');
    }

    // ============ 流程：暂停 / 返回 ============

    async function onPause() {
        if (!state.sessionId) { goBack(); return; }
        if (state.busy) return;
        if (!confirm('暂停学习后可稍后继续，确定现在暂停并返回吗？')) return;
        setBusy(true);
        try {
            await window.API.pauseLearningSession(state.sessionId);
            state.status = 'paused';
            window.location.href = 'chat.html';
        } catch (e) {
            toast(e.message || '暂停失败，请重试');
        } finally {
            setBusy(false);
        }
    }

    function onRestart() {
        state.generation++;
        state.sessionId = null;
        const url = new URL(window.location.href);
        url.searchParams.delete('session_id');
        window.history.replaceState(null, '', url.toString());
        state.outline = [];
        state.currentChapter = 1;
        state.totalChapters = 0;
        state.rewardedChapters = [];
        state.chapterMessages = {};
        state.activeChapterId = null;
        state.githubUrl = '';
        const input = document.getElementById('github-url-input');
        if (input) input.value = '';
        setRepoName('陪我学');
        setProgressText(0, 0);
        setFooter(false);
        setPauseBtn(false);
        setCompanionComment('还没开始学习哦');
        setCompanionStatus(`${state.pet.petName} 准备好陪你学新的项目啦～`);
        showState('state-input');
    }

    // ============ 刷新恢复 ============

    async function recoverSession(sessionId) {
        showState('state-analyzing');
        setCompanionStatus('正在恢复学习进度…');
        try {
            const detail = await window.API.getLearningSession(sessionId);
            state.sessionId = sessionId;
            state.outline = detail.outline || [];
            state.totalChapters = state.outline.length;
            state.currentChapter = detail.current_chapter || 1;
            state.rewardedChapters = detail.rewarded_chapters || [];
            state.mode = detail.study_mode || 'overview';
            state.revision = detail.revision;
            state.petId = detail.pet_id;
            state.pet = resolveCompanionPet(detail.pet_id);
            state.pet.petName = detail.pet_name || state.pet.petName;
            renderCompanion(state.pet);
            state.status = detail.status || 'active';
            state.githubUrl = detail.github_url || '';
            setRepoName(detail.repo_full_name || '');
            setProgressText(state.currentChapter, state.totalChapters);

            // 重建每章消息列表
            (detail.messages || []).forEach(m => {
                const cid = m.chapter_id;
                if (cid == null) return;
                if (!state.chapterMessages[cid]) state.chapterMessages[cid] = [];
                state.chapterMessages[cid].push({
                    role: m.role,
                    target: m.target,
                    metadata: m.metadata,
                    content: m.content
                });
            });

            if (state.status === 'completed') {
                showComplete();
                setCompanionComment('之前已经学完啦～');
                setCompanionStatus('学习已完成 🎉');
                return;
            }
            await teachCurrentChapter();
        } catch (e) {
            toast(e.message || '恢复学习进度失败');
            showState('state-input');
            setCompanionStatus('恢复失败，重新开始吧～');
        }
    }

    function setBusy(on) {
        state.busy = on;
        setLoading(on && !state.activeChapterId);
        // 禁用主要操作按钮，防止重复点击
        const ids = ['analyze-btn', 'start-learn-btn', 'regenerate-btn', 'next-chapter-btn',
                     'ask-btn', 'answer-btn', 'detail-btn', 'verify-btn', 'hint-btn', 'pause-btn',
                     'source-file', 'source-line', 'retry-lesson', 'question-input'];
        ids.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.disabled = on;
        });
    }

    // ============ 启动 ============

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
