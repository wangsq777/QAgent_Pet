(() => {
  'use strict';
  initAppShell('life');
  const $ = id => document.getElementById(id);
  const { node } = QACompanion;
  const session = localStorage.getItem('qagent_session_id');
  const user = getUserId();
  const diaryKey = 'qagent_diary:' + user + ':' + session;
  const base = API_BASE + '/sessions/' + encodeURIComponent(session) + '/life';
  const categories = { all: '全部', likes: '喜好', wishes: '愿望', ongoing: '进行中',
    people: '重要的人', memories: '共同回忆', profile: '其他资料' };
  const sources = { message: '聊天原话', manual: '手动记录', visit: '已保存的串门摘要',
    shared: '其他会话共享的资料', prior: '原始会话' };
  const subject = { likes: 'interest', wishes: 'wish', ongoing: 'ongoing_topic',
    people: 'person', memories: 'experience' };
  const hints = { wishes: '记下一个想实现的愿望。', likes: '可以记下喜欢和不喜欢的事。',
    ongoing: '把想坚持的事记在这里，阅读进度可以单独展开。', people: '把重要的人和你们的关系记在这里。',
    memories: '可以记下共同经历，也可以在串门结束时保存回忆。' };
  const petType = localStorage.getItem('qagent_pet_type');
  const avatar = localStorage.getItem('qagent_custom_avatar') || '';
  $('avatar').src = petType === 'custom' && /^data:image\//.test(avatar)
    ? avatar : 'images/' + (['hot_dog','cold_cat','mouse'].includes(petType) ? petType + '.png' : 'custom_pet.svg');
  $('diary').checked = localStorage.getItem(diaryKey) === 'on';
  let category = 'all', items = [], cursor = null, pet, revision = 0, submit, opener;
  const current = () => user === getUserId() && session === localStorage.getItem('qagent_session_id');
  function checkSession() {
    if (current()) return true;
    $('layout').hidden = true;
    $('editor').close();
    location.reload();
    return false;
  }
  const status = (message = '', error = false) => {
    $('status').textContent = message;
    $('status').classList.toggle('error', error);
  };
  function date(value, time = false) {
    const d = new Date(value);
    return Number.isNaN(+d) ? '' : (time ? d.toLocaleString('zh-CN') : d.toLocaleDateString('zh-CN'));
  }
  async function request(path, body) {
    if (!checkSession()) throw new Error('当前宠物已切换');
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', cache: 'no-store',
      headers: buildHeaders(body ? { 'Content-Type': 'application/json' } : {}),
      ...(body && {body: JSON.stringify(body)})
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))).detail;
      throw new Error(typeof detail === 'string' ? detail : '未能读取私人空间，请重试。');
    }
    return response.json();
  }

  function command(label, fn) {
    const btn = node('button', '', label);
    btn.type = 'button';
    btn.onclick = async () => {
      if (!checkSession()) return;
      try {
        const result = fn(btn);
        if (result?.then) {
          btn.disabled = true;
          await result;
        }
      } catch (e) { status(e.message, true); }
      finally { btn.disabled = false; }
    };
    return btn;
  }
  function dialog({title, text, explain, action, adding = false, danger = false, max = 4000}, handler) {
    opener = document.activeElement;
    $('heading').textContent = title;
    $('subject-row').hidden = !adding;
    $('subject').value = subject[category] || 'interest';
    $('value-row').hidden = text == null;
    $('value').required = text != null;
    $('value').maxLength = max;
    $('value').value = text || '';
    $('save').textContent = action;
    $('save').classList.toggle('danger', danger);
    $('explain').textContent = explain;
    $('editor-error').textContent = '';
    submit = handler;
    $('editor').showModal();
    if (adding) $('subject').focus();
    else if (text != null) $('value').focus();
    else $('cancel').focus();
  }
  $('form').onsubmit = async event => {
    event.preventDefault();
    if (!checkSession() || $('save').disabled) return;
    const value = $('value').value.trim();
    if ($('value').required && !value) {
      $('editor-error').textContent = '请先填写内容。';
      return;
    }
    $('save').disabled = $('cancel').disabled = true;
    const trigger = opener;
    try {
      await submit(value);
      $('editor').close();
      if (await refresh()) {
        status('已更新私人空间。');
        if (!trigger?.isConnected && document.activeElement === document.body) $('memory-title').focus();
      }
    } catch (e) { $('editor-error').textContent = e.message; }
    finally { $('save').disabled = $('cancel').disabled = false; }
  };
  $('editor').oncancel = event => { if ($('save').disabled) event.preventDefault(); };
  $('cancel').onclick = () => $('editor').close();
  $('editor').onclose = () => { $('value').value = ''; submit = opener = null; };

  const disclosure = '这条记忆可在聊天中使用。启用模型或向量服务后，相关内容可能发送到已配置的服务。';
  $('add').onclick = () => dialog({
    title: '记一件事', text: '', action: '仅记给当前宠物', adding: true, max: 1000, explain: disclosure
  }, async value => {
    await request('/memories', { subject: $('subject').value, value });
    $('search').value = '';
    category = 'all';
  });

  async function showSources(el, id, btn) {
    if (!el.hidden) {
      el.hidden = true;
      btn.textContent = '查看来源';
      btn.setAttribute('aria-expanded', 'false');
      return;
    }
    const data = await request('/sources/' + encodeURIComponent(id));
    if (!checkSession()) return;
    el.replaceChildren();
    for (const source of data.sources) {
      const label = sources[source.type] || '记忆来源';
      el.append(node('p', '', [label, source.at && date(source.at, true), source.evidence].filter(Boolean).join(' · ')));
    }
    if (!el.childElementCount) el.textContent = '这条旧记录没有可显示的来源。';
    btn.textContent = '收起来源';
    btn.setAttribute('aria-expanded', 'true');
    el.hidden = false;
  }
  function memory(item) {
    const el = node('article', '');
    const shared = item.scope === 'user';
    const meta = node('small', 'record-meta');
    const recorded = node('time', '', date(item.valid_from));
    if (recorded.textContent) recorded.dateTime = item.valid_from;
    meta.append(node('span', '', categories[item.category]),
      node('span', shared ? 'shared' : '', shared ? '所有宠物共享' : '仅当前宠物'), recorded);
    el.append(meta, node('p', 'record', item.content));
    const evidence = node('div', 'sources');
    evidence.id = 'source-' + item.memory_id;
    evidence.hidden = true;
    const actions = node('div', 'actions');
    const patch = changes => API.memoryAction(session, item.memory_id, 'PATCH', changes);
    const source = command('查看来源', btn => showSources(evidence, item.memory_id, btn));
    source.setAttribute('aria-expanded', 'false');
    source.setAttribute('aria-controls', evidence.id);
    actions.append(source);
    actions.append(command('纠正', () => dialog({ title: '纠正记忆', text: item.value, action: '保存修改',
      explain: (item.scope === 'user' ? '所有宠物都会看到改动。' : '') + disclosure }, value => patch({ value }))));
    if (item.shareable) {
      const label = shared ? '撤回共享' : '允许共享';
      actions.append(command(label, () => dialog({ title: label, action: label, explain: shared
        ? '改为仅当前宠物可见。其他宠物之后无法再使用这条记忆。' : '你的其他宠物也能在聊天和推荐中使用这条记忆。'
      }, () => patch({ scope: shared ? 'pet' : 'user' }))));
    }
    const forget = command('忘记', () => dialog({
      title: '忘记这条记忆？', action: '确认忘记', danger: true,
      explain: '之后的推荐和日记不再使用这条记忆。原始聊天记录仍保留，其他共享这条记忆的宠物也会忘记。'
    }, () => API.memoryAction(session, item.memory_id, 'DELETE')));
    forget.classList.add('danger');
    actions.append(forget);
    el.append(actions, evidence);
    return el;
  }
  function renderRecords() {
    const q = $('search').value.trim().toLocaleLowerCase();
    const visible = items.filter(item => (category === 'all' || category === item.category) &&
      item.content.toLocaleLowerCase().includes(q));
    $('records').replaceChildren(...visible.map(memory));
    if (!visible.length) {
      const empty = node('div', 'empty');
      empty.append(node('p', '', q ? '没有匹配的记忆。' :
        (hints[category] || '这里还没有记忆。可以从一件想记住的小事开始。')));
      if (q) empty.append(command('清除搜索', () => { $('search').value = ''; renderRecords(); $('search').focus(); }));
      $('records').append(empty);
    }
    for (const btn of $('filters').children) btn.setAttribute('aria-pressed', String(btn.dataset.key === category));
    $('more').hidden = !cursor;
  }
  for (const [key, label] of Object.entries(categories)) {
    const btn = command(label, () => { category = key; renderRecords(); });
    btn.dataset.key = key;
    $('filters').append(btn);
  }

  function renderDiary(rows) {
    $('entries').replaceChildren(node('p', 'hint', $('diary').checked
      ? '按最近的有效对话和已保存的串门整理，最多显示 7 天。关闭后不再生成。'
      : '开启后，按真实对话和已保存的串门在本机整理，不发送给模型。'));
    if (!$('diary').checked) return;
    if (!rows.length) $('entries').append(node('p', '', '还没有可写进日记的互动。'));
    for (const row of rows) {
      const article = node('article', '');
      const details = node('details', '');
      details.append(node('summary', '', '查看依据 · ' + row.sources.length));
      for (const source of row.sources) {
        details.append(node('p', 'hint', date(source.at, true) + ' · ' +
          (source.type === 'chat' ? '你说过「' + source.evidence + '」' : source.evidence)));
      }
      const remove = command('删除日记', () => dialog({
        title: '删除 ' + row.date + ' 的日记？', action: '确认删除日记', danger: true,
        explain: '这篇日记的内容不会再次写入。原始聊天、串门和记忆会保留，之后的新互动可以生成新日记。'
      }, () => request('/diary/remove', { day: row.date, source_ids: row.sources.map(s => s.id) })));
      article.append(node('time', '', row.date), node('p', '', row.text), details, remove);
      $('entries').append(article);
    }
  }

  async function refresh(append = false) {
    if (!session) {
      status('请先在广场选择一只宠物。');
      $('status').append(Object.assign(node('a', '', '去广场'), {href:'index.html'}));
      return;
    }
    const ticket = ++revision;
    status('正在读取…');
    try {
      const data = await request(append ? '?before=' + cursor : '?diary=' + $('diary').checked);
      if (ticket !== revision || !checkSession()) return;
      items = append ? items.concat(data.items) : data.items;
      cursor = data.next_cursor;
      if (!append) {
        pet = data.pet;
        $('who').textContent = '当前桌宠 · ' + pet.name;
        $('who').hidden = false;
        $('topic').textContent = pet.name + ' 想聊聊' + pet.topic;
        $('question').textContent = pet.invitation;
        $('invite').hidden = localStorage.getItem('qagent_dnd_mode') === 'true';
        renderDiary(data.diary);
      }
      renderRecords();
      $('layout').hidden = false;
      $('add').disabled = false;
      status();
      return true;
    } catch (e) {
      if (ticket !== revision) return;
      $('layout').hidden = true;
      $('add').disabled = true;
      status(e.message, true);
      $('status').append(command('重试', () => refresh()));
    }
  }

  $('answer').onclick = () => dialog({
    title: pet.invitation, action: '发送到聊天', text: '关于' + pet.topic + '，', max: 2000,
    explain: '这会发送一条聊天消息。开启模型后，消息和相关记忆会发送到所配置的模型服务。'
  }, async value => {
    const result = await API.chat(session, value);
    if (!checkSession()) return;
    $('reply').replaceChildren(node('p', '', result.reply), Object.assign(node('a', '', '继续聊天 ↗'), {href: 'chat.html'}));
    if (result.action) QACompanion.render($('reply'), result.action);
  });
  $('progress').ontoggle = async () => {
    $('books').replaceChildren();
    if (!$('progress').open || !checkSession()) return;
    $('books').textContent = '正在读取阅读进度…';
    try {
      const response = await fetch(API_BASE + '/leisure/recent-reading', {headers: buildHeaders(), cache: 'no-store'});
      if (!response.ok) throw new Error('暂时读不到阅读进度。');
      const {books} = await response.json();
      if (!$('progress').open || !checkSession()) return;
      $('books').replaceChildren();
      for (const book of books) {
        const link = node('a', '', book.title);
        link.href = 'want.html?tab=leisure&book_id=' + encodeURIComponent(book.book_id);
        link.append(node('small', '', book.chapter_title + ' · 第 ' + (book.position + 1) + ' 段'));
        $('books').append(link);
      }
      if (!books.length) $('books').append(node('p', 'hint', '还没有阅读记录。'));
    } catch (e) { if ($('progress').open) $('books').textContent = e.message; }
  };
  $('diary').onchange = () => {
    localStorage.setItem(diaryKey, $('diary').checked ? 'on' : 'off');
    $('entries').replaceChildren();
    refresh();
  };
  $('search').oninput = renderRecords;
  $('refresh').onclick = () => refresh();
  $('more').onclick = () => refresh(true);
  window.addEventListener('storage', e => {
    if (!checkSession()) return;
    if (e.key === diaryKey) { $('diary').checked = e.newValue === 'on'; refresh(); }
    if (e.key === 'qagent_dnd_mode') $('invite').hidden = e.newValue === 'true';
  });
  window.addEventListener('pageshow', e => { if (e.persisted && checkSession()) refresh(); });
  window.addEventListener('focus', () => { if (checkSession() && !$('editor').open) refresh(); });
  window.addEventListener('qa-dnd-change', event => {
    $('invite').hidden = !pet || event.detail.enabled;
  });
  refresh();
})();
