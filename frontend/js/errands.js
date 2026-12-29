/* Explicit consent, source previews and a resumable inbox shared by both chat surfaces. */
(() => {
  'use strict';
  const { button, node, note } = QACompanion;
  const api = window.desktopAPI;
  const statuses = { queued: '等待中', running: '外出中', completed: '已带回', failed: '检查失败',
    paused: '已暂停', cancelled: '已结束', exhausted: '次数已用完' };
  const formatDate = s => new Date(s).toLocaleString('zh-CN', {
    month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'
  });
  const pending = job => ['queued','running'].includes(job.status);
  const id = () => crypto.randomUUID();
  function actions(...buttons) {
    const row = node('div', 'qa-actions');
    row.append(...buttons);
    return row;
  }
  function source(title, url) {
    return button(title + ' ↗', () => api.openSource(url), 'qa-link');
  }
  function interval(hours = 6, exploring = false) {
    const select = node('select', '');
    select.setAttribute('aria-label', '检查频率');
    const frequencies = { 0:'只逛这一次', 24:'每日盲盒 · 多找点', 48:'每两天一次', 168:'每周一次 · 少推荐' };
    const options = exploring ? [0,24,48,168].filter(n => !hours || n) : [1,6,12,24,72,168];
    for (const value of options) {
      select.add(new Option(exploring ? frequencies[value] : '每 ' + value + ' 小时检查一次', value, false, value === hours));
    }
    return select;
  }
  function field(placeholder, value, maxLength) {
    const input = node('input', '');
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    input.value = value || '';
    input.maxLength = maxLength;
    return input;
  }

  function targetPrice(field) {
    const value = field.value.trim();
    if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(value) || Number(value) <= 0) throw new Error('请输入有效的人民币目标价。');
    return Math.round(Number(value) * 100);
  }

  function cardFor(job, request) {
    const card = node('section', 'qa-section');
    let version = 0;
    let poll;
    async function replace(operation, body) {
      const myVersion = ++version;
      clearTimeout(poll);
      const result = await request(operation, body, job.id);
      if (myVersion !== version || !card.isConnected) return;
      draw(result);
      if (operation !== 'get') window.dispatchEvent(new Event('qa-errand-change'));
    }
    function draw(task) {
      const previousControl = card.contains(document.activeElement) ? document.activeElement : null;
      card.replaceChildren();
      const watching = task.kind === 'watch';
      const price = task.kind === 'price';
      const running = pending(task);
      const recurring = !!task.interval_hours;
      const label = recurring && task.status === 'queued' && task.last_check_at_utc ? '关注中' : statuses[task.status];
      const heading = node('h4', '', task.title + ' · ');
      const status = node('span', 'qa-status', label || task.status);
      status.dataset.state = task.status;
      heading.tabIndex = -1;
      heading.append(status);
      card.append(heading);
      if (task.message) card.append(node('div', '', task.message));
      const meta = [task.source, task.last_check_at_utc && '上次 ' + formatDate(task.last_check_at_utc),
        task.next_check_at_utc && running && '下次 ' + formatDate(task.next_check_at_utc),
        task.max_calls && '用量 ' + task.calls_used + '/' + task.max_calls].filter(Boolean);
      if (meta.length) card.append(node('small', '', meta.join(' · ')));
      if (price && task.source_url) card.append(source('Steam 商品页 · 目标价 ¥' + (task.threshold_cents / 100).toFixed(2), task.source_url));
      if (watching && task.source_url) card.append(source('TVmaze 剧集页', task.source_url));
      let results = card;
      if (task.kind === 'discover' && task.interval_hours === 24 && task.items?.some(item => !item.disliked)) {
        results = node('details', 'qa-box');
        const round = 'qa_box_' + task.id;
        const checked = task.items[0].checked_at_utc;
        results.open = localStorage.getItem(round) === checked;
        results.append(node('summary', '', '每日盲盒 · ' + formatDate(checked) + ' 的发现'));
        results.ontoggle = () => { if (results.open && results.isConnected) localStorage.setItem(round, checked); };
        card.append(results);
      }
      for (const item of task.items || []) {
        if (item.disliked) continue;
        const section = node('div', 'qa-section');
        section.append(source(item.title, item.url));
        if (item.summary) section.append(node('small', '', String(item.summary).slice(0, 180)));
        const row = actions(node('small', '', [item.source, item.checked_at_utc && formatDate(item.checked_at_utc)].filter(Boolean).join(' · ')));
        if (task.kind === 'discover') row.append(button('不感兴趣', () => replace('feedback', { url: item.url }), 'qa-quiet'));
        section.append(row);
        results.append(section);
      }
      const buttons = actions();
      const change = status => replace('change', {status});
      if (recurring && ['queued', 'paused'].includes(task.status)) {
        const freq = interval(task.interval_hours, task.kind === 'discover');
        const save = button('保存频率', () => replace('change', { interval_hours:Number(freq.value) }), 'qa-quiet');
        save.hidden = true;
        freq.onchange = () => { save.hidden = Number(freq.value) === task.interval_hours; };
        card.append(freq);
        buttons.append(save);
      }
      if (price && ['queued','paused'].includes(task.status)) {
        const edit = node('details', '');
        const limit = field('新目标价（元）', (task.threshold_cents / 100).toFixed(2), 9);
        limit.inputMode = 'decimal';
        edit.append(node('summary', '', '修改目标价'), limit,
          node('small', '', task.status === 'paused' ? '保存后仍保持暂停。' : '保存后立即复查一次，计入原查询上限。'),
          button('保存目标价', () => replace('change', {threshold_cents:targetPrice(limit)}), 'qa-quiet'));
        card.append(edit);
      }
      if (running) buttons.append(button('暂停', () => change('paused'), 'qa-quiet'));
      if (task.status === 'paused' || task.status === 'failed') {
        buttons.append(button(task.status === 'paused' ? '继续' : '重试', () => change('queued')));
      }
      if (running || ['paused','failed','exhausted'].includes(task.status)) {
        buttons.append(button('结束委托', () => change('cancelled'), 'qa-quiet'));
      }
      buttons.append(button('刷新状态', () => replace('get'), 'qa-quiet'));
      card.append(buttons);
      if (task.steps?.length) {
        const trace = node('details', '');
        trace.append(node('summary', '', '执行记录'));
        for (const step of task.steps) trace.append(node('small', '', formatDate(step.at_utc) + ' · ' + step.message));
        card.append(trace);
      }
      if (previousControl) {
        const matchingControl = [...card.querySelectorAll('button:not([hidden]), select, summary')]
          .find(control => control.tagName === previousControl.tagName &&
            control.textContent === previousControl.textContent);
        (matchingControl || heading).focus({ preventScroll: true });
      }
      // Poll just the active request. A scheduled watch is refreshed on its next alert.
      if (running && (!task.last_check_at_utc || task.status === 'running' || Date.parse(task.next_check_at_utc) <= Date.now())) {
        poll = setTimeout(() => {
          if (card.isConnected) replace('get').catch(err => note(card, err.message, true));
        }, 2200);
      }
    }
    draw(job);
    return card;
  }

  function discovery(card, action, request, deliver) {
    const query = field('输入一个兴趣关键词', action.topics?.[0] || action.pet_topic || '', 40);
    const topics = [...new Set([...(action.topics || []), action.pet_topic, '科幻', '悬疑', '治愈'])].filter(Boolean).slice(0, 5);
    const freq = interval(0, true);
    const budget = node('select', '');
    budget.setAttribute('aria-label', '最多查询次数');
    for (const count of [7, 14, 30]) budget.add(new Option('最多查询 ' + count + ' 次后停止', count));
    budget.hidden = true;
    freq.onchange = () => { budget.hidden = Number(freq.value) === 0; };
    const submit = button('同意并出发', async () => {
      const keyword = query.value.trim();
      if (!keyword) { query.focus(); throw new Error('先选一个关键词吧。'); }
      const repeat = Number(freq.value);
      await deliver('discover', { keywords: [keyword], from_interest: !!action.topics?.includes(keyword), ...(repeat ? {interval_hours:repeat, max_calls:Number(budget.value)} : {}) });
    });
    card.append(node('h3', '', '去逛逛'), query,
      actions(...topics.map(topic => button(topic, () => { query.value = topic; }, 'qa-quiet'))),
      freq, budget, node('small', '', '仅将所选词发给 Bangumi，查找动画、书籍、游戏和影视。定期探索首次立即执行，之后遵守「设置」中的安静时段，可随时停止。'), submit);
  }

  function tracking(card, action, request, deliver) {
    const query = field('剧名（优先使用原名）', action.title, 80);
    const matches = node('div', 'qa-options');
    let epoch = 0;
    query.oninput = () => { epoch++; matches.replaceChildren(); };
    const search = button('同意并查找剧集', async () => {
      const title = query.value.trim();
      if (!title) { query.focus(); throw new Error('请填写剧名。'); }
      const key = ++epoch;
      matches.replaceChildren();
      note(card, '正在找匹配的剧集…');
      const { shows } = await request('shows/search', { title, consent: true });
      if (key !== epoch) return;
      note(card, shows.length ? '选择要追的版本。' : '没有匹配结果，试试原名或英文名。');
      for (const show of shows) {
        const name = [show.title, show.year].filter(Boolean).join(' · ');
        matches.append(button(name, () => {
          const freq = interval();
          const submit = button('确认并开始关注', () => deliver('watch', { token: show.token, interval_hours: Number(freq.value) }));
          card.replaceChildren(node('h3', '', '关注 ' + name), source('核对 TVmaze 来源', show.url), freq,
            node('small', '', '首次检查建立基准，之后按 TVmaze 正片播出时间提醒。应用退出时暂停检查，重启后继续。'),
            actions(submit, button('重新选剧', () => {
              card.replaceChildren();
              tracking(card, {title}, request, deliver);
              card.querySelector('input')?.focus();
            }, 'qa-quiet')));
          freq.focus();
        }, 'qa-choice'));
      }
    });
    card.append(node('h3', '', '帮我追剧'), query, node('small', '', '只将剧名发给 TVmaze。播出时间可能与视频平台上架时间不同。'), search, matches);
  }

  function pricing(card, request, deliver) {
    const product = field('Steam 游戏链接或 App ID', '', 260);
    const lookup = button('同意并查价格', async () => {
      const match = product.value.trim().match(/^(?:https:\/\/store\.steampowered\.com\/app\/)?(\d{1,10})(?:\/.*)?$/i);
      if (!match || !Number(match[1]) || Number(match[1]) > 2147483647) throw new Error('请检查游戏链接或 App ID。');
      const item = await request('prices/lookup', {app_id:Number(match[1]), consent:true});
      const limit = field('目标价（元）', '', 9);
      limit.inputMode = 'decimal';
      const freq = interval(24);
      const budget = node('select', '');
      budget.setAttribute('aria-label', '最多查价次数');
      for (const count of [7,14,30]) budget.add(new Option('最多查价 ' + count + ' 次', count));
      const submit = button('确认关注降价', async () => {
        await deliver('price', {token:item.token, threshold_cents:targetPrice(limit),
          interval_hours:Number(freq.value), max_calls:Number(budget.value)});
      });
      card.replaceChildren(source(item.title, item.url), node('small', '', 'Steam 中国区 · ¥' +
        (item.price_cents / 100).toFixed(2) + ' · ' + formatDate(item.checked_at_utc)), limit, freq, budget,
        node('small', '', '复查到价格不高于目标时提醒一次并停止。不会下单。'), submit);
      limit.focus();
    });
    card.append(node('h3', '', '盯一下游戏价格'), product,
      node('small', '', '仅将游戏 ID、固定的中国区和简体中文参数发送给 Steam。支持游戏本体，目标价留在本机。'), lookup);
  }

  function render(card, action) {
    if (!['discover','track','inbox','price'].includes(action.type)) return false;
    if (!api?.errand) {
      note(card, '请在 QAgent 桌面端管理委托。');
      return true;
    }
    const session = api.getConfig().then(config => config.session_id);
    const request = async (operation, body, jobId) => {
      const result = await api.errand(operation, { session: await session, id: jobId, body });
      if ((await api.getConfig()).session_id !== await session) throw new Error('宠物已切换，请重新打开。');
      return result;
    };
    let requestId = id(), previous;
    async function deliver(operation, body) {
      const signature = JSON.stringify(body);
      if (signature !== previous) { previous = signature; requestId = id(); }
      const task = await request(operation, { ...body, consent: true, request_id: requestId });
      card.replaceChildren(cardFor(task, request));
      if (document.activeElement === document.body) card.querySelector('h4')?.focus();
      card.dispatchEvent(new CustomEvent('qa-errand-change', { bubbles: true }));
    }
    if (action.type === 'discover') discovery(card, action, request, deliver);
    else if (action.type === 'price') pricing(card, request, deliver);
    else if (action.type === 'track') tracking(card, action, request, deliver);
    else {
      note(card, '正在读取委托…');
      const list = action.id ? request('get', null, action.id).then(job => [job]) : request('list').then(r => r.errands);
      list.then(jobs => {
        if (!card.isConnected) return;
        card.replaceChildren();
        if (!jobs.length) note(card, '还没有委托。选「去逛逛」找点新鲜事，或让我帮你追一部剧。');
        for (const job of jobs) card.append(cardFor(job, request));
      }).catch(e => note(card, e.message, true));
    }
    return true;
  }
  window.QAErrands = { render };
})();
