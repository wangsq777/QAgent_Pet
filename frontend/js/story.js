(() => {
    'use strict';
    initAppShell('want');

    const el = id => document.getElementById(id);
    let roles = {};
    let saves = [];
    let current = null;
    let busy = false;

    function button(text, action) {
        const item = document.createElement('button');
        item.type = 'button';
        item.textContent = text;
        item.addEventListener('click', action);
        return item;
    }

    function append(parent, tag, text) {
        const item = document.createElement(tag);
        item.textContent = text;
        parent.appendChild(item);
        return item;
    }

    async function request(path = '', body) {
        const response = await fetch(API_BASE + '/stories' + path, {
            method: body ? 'POST' : 'GET',
            headers: buildHeaders(body ? { 'Content-Type': 'application/json' } : {}),
            body: body ? JSON.stringify(body) : undefined
        });
        const result = await response.json();
        if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : '无法读取或保存故事');
        return result;
    }

    async function perform(action, interactive = true) {
        if (busy) return;
        busy = true;
        el('error').hidden = true;
        el('actions').setAttribute('aria-busy', 'true');
        el('saved').textContent = interactive ? '正在打开故事…' : '';
        document.querySelectorAll('.story button').forEach(btn => btn.disabled = true);
        try {
            await action();
        } catch (error) {
            el('saved').textContent = '';
            el('message').textContent = error instanceof TypeError ? '未能连接到本地故事库。' : error.message;
            if (!Object.keys(roles).length) el('scene-title').textContent = '邮局暂未开放';
            el('error').hidden = false;
        } finally {
            busy = false;
            el('actions').removeAttribute('aria-busy');
            document.querySelectorAll('.story button').forEach(btn => btn.disabled = false);
            el('new').disabled = !Object.keys(roles).length;
            if (interactive && !el('error').hidden) el('reload').focus();
        }
    }

    function save(path, body) {
        return perform(async () => {
            const saved = await request(path, body);
            saves = [saved, ...saves.filter(item => item.save_id !== saved.save_id)];
            display(saved);
            el('saved').textContent = path.endsWith('/fork') ? '已另存为新分支，原存档已保留。' : '已保存在本机。';
        });
    }

    function archive() {
        el('archive').replaceChildren();
        if (!saves.length) append(el('archive'), 'p', '选好角色后，第一份存档就会出现在这里。').className = 'archive-empty';
        for (const item of saves) {
            const entry = button('', () => display(item));
            entry.setAttribute('aria-current', String(item === current));
            append(entry, 'strong', item.title);
            append(entry, 'span', roles[item.role_id].name + (item.choices.length ? ` · 第 ${item.revision + 1} 幕` : ' · 结局'));
            const date = new Date(item.updated_at_utc);
            append(entry, 'time', date.toLocaleString('zh-CN', { hour12: false })).dateTime = item.updated_at_utc;
            el('archive').appendChild(entry);
        }
    }

    function display(item, focus = true) {
        current = item;
        el('saved').textContent = '';
        el('actions').replaceChildren();
        el('history').replaceChildren();
        el('past').open = false;
        el('past').hidden = !item?.history.length;
        if (!item) {
            el('chapter').textContent = '新故事';
            el('scene-title').textContent = '今晚，你是谁？';
            el('prose').textContent = '雾气漫过码头，两个人同时收到了一封迟到十年的信。选择一个角色，听听那晚发生的事。';
            for (const [roleId, role] of Object.entries(roles)) {
                const start = button(role.name, () => save('', { role_id: roleId }));
                append(start, 'span', role.detail);
                el('actions').appendChild(start);
            }
        } else {
            const route = '/' + encodeURIComponent(item.save_id);
            const stage = item.choices.length ? `第 ${item.revision + 1} 幕` : '结局';
            el('chapter').textContent = roles[item.role_id].name + '　/　' + stage;
            el('scene-title').textContent = item.title;
            el('prose').textContent = item.text;
            for (const choice of item.choices) {
                el('actions').appendChild(button(choice.label, () =>
                    save(route + '/choices', { revision: item.revision, choice_id: choice.choice_id })));
            }
            if (!item.choices.length) {
                el('actions').appendChild(button('换个角色，再听一遍', () => display(null)));
            }
            item.history.forEach((decision, step) => {
                const row = append(el('history'), 'li', `${decision.title} · ${decision.label}`);
                row.appendChild(button('从这里另开分支', () => save(route + '/fork', { step })));
            });
        }
        archive();
        if (focus) el('scene-title').focus();
    }

    function load(interactive = false) {
        return perform(async () => {
            const data = await request();
            roles = data.roles;
            saves = data.saves;
            const selected = saves.find(item => item.save_id === current?.save_id);
            display(selected || saves[0] || null, interactive);
        }, interactive);
    }

    el('new').addEventListener('click', () => display(null));
    el('reload').addEventListener('click', () => load(true));
    load();
})();
