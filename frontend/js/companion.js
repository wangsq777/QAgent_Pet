/* Shared by the Electron quick chat and the control centre. All labels are plain text. */
(() => {
  'use strict';
  const desktop = window.desktopAPI;
  const node = (tag, cls, text) => {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  function button(label, handler, cls = 'qa-button') {
    const el = node('button', cls, label);
    el.type = 'button';
    el.addEventListener('click', async () => {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return;
      el.setAttribute('aria-disabled', 'true');
      try { await handler(); }
      catch (error) {
        if (el.isConnected) note(el.closest('.qa-card') || el.parentElement, error.message || '操作未完成，请重试。', true);
      }
      finally { el.removeAttribute('aria-disabled'); }
    });
    return el;
  }
  function note(root, message, failed = false) {
    let hint = root.querySelector(':scope > .qa-note');
    if (!hint) {
      hint = node('div', 'qa-note');
      hint.setAttribute('role', 'status');
      root.append(hint);
    }
    hint.classList.toggle('qa-error', failed);
    hint.textContent = message;
  }

  async function launch(option) {
    if (!desktop) throw new Error('请在桌面端打开。');
    if (option.type === 'story') {
      if (desktop.openStory) return desktop.openStory();
      window.location.href = 'story.html';
      return;
    }
    if (option.type === 'reader' && option.book_id) return desktop.openNovelBook(option.book_id);
    if (option.type === 'shelf') return desktop.openNovel();
    if (option.type === 'feed') return desktop.openFeedChannel(option.site);
    throw new Error('无法打开此内容。');
  }

  function renderChoices(card, action) {
    const timed = action.type === 'leisure';
    const timer = node('input', '');
    timer.type = 'checkbox';
    timer.checked = timed;
    const list = node('div', 'qa-options');
    card.append(list);
    const choices = [...(action.options || [])];
    if (timed) choices.push({ type: 'story', label: '玩一段互动故事', detail: '离线可玩，随时存档' });
    for (const option of choices) {
      const item = button('', async () => {
        if (timed && timer.checked) await desktop.leisureTimer(action.minutes);
        try { await launch(option); }
        catch (e) {
          if (timed && timer.checked) await desktop.leisureTimer(0);
          throw e;
        }
        note(card, option.type === 'feed' ? '再次显示时，部分网页播放器需手动继续播放。' : '已打开' + option.label);
      }, 'qa-choice');
      const copy = node('span', 'qa-copy');
      copy.append(node('b', '', option.label));
      if (option.detail) copy.append(node('small', '', option.detail));
      item.append(copy, node('span', 'qa-arrow', '↗'));
      list.append(item);
    }
    if (timed) {
      const label = node('label', 'qa-check');
      label.append(timer, document.createTextNode('开始后 ' + action.minutes + ' 分钟提醒并收起娱乐窗口'));
      card.append(label);
    }
    const first = action.options?.[0];
    if (action.type === 'reader' && action.auto_open && action.options.length === 1 && first?.type === 'reader') {
      launch(first).catch(error => note(card, error.message, true));
    }
  }

  function render(container, action) {
    if (!action || !container) return;
    const card = node('section', 'qa-card');
    if (action.type === 'reader' || action.type === 'leisure') renderChoices(card, action);
    else if (action.type === 'planner' || action.type === 'briefing') {
      const plan = action.type === 'planner';
      card.append(button(plan ? '生活计划' : '事件时间线', () => {
        if (desktop?.openPlanner) return plan ? desktop.openPlanner() : desktop.openBriefing();
        location.href = plan ? 'planner.html' : 'briefing.html';
      }));
    }
    else if (action.type === 'setup') {
      card.append(node('small', '', '使用模型时，消息和相关记忆会发送到你配置的服务。可以跳过设置，继续读书、摸鱼或管理委托。'),
        button('设置 AI 服务', () => desktop.openSetup()));
    } else if (!window.QAErrands?.render(card, action)) return;
    container.append(card);
    container.scrollTop = container.scrollHeight;
  }

  function bind(container, submit) {
    const shortcuts = node('div', 'qa-shortcuts');
    const commands = [
      ['续读', '继续看上次的小说'], ['摸鱼', '我有十分钟，陪我摸会鱼'],
      ['去逛逛', '去看看有什么好玩的'], ['追剧', '这部剧更新了叫我']
    ];
    for (const [name, phrase] of commands) {
      const chip = button(name, () => submit(phrase), 'qa-chip');
      chip.title = phrase;
      shortcuts.append(chip);
    }
    shortcuts.append(button('我的委托', () => render(container, { type: 'inbox' }), 'qa-chip qa-inbox'));
    const stop = button('', () => desktop.leisureTimer(0), 'qa-chip qa-timer');
    stop.hidden = true;
    shortcuts.append(stop);
    document.querySelector('.input-area').prepend(shortcuts);
    desktop?.getRuntimeInfo?.().then(info => {
      if (!info.configured) return;
      const host = new URL(info.llm_base_url).hostname;
      shortcuts.append(node('small', 'qa-privacy', '智能聊天会把消息和相关记忆发送到 ' + host + '。'));
    }).catch(() => {});
    function display(deadline) {
      stop.hidden = !deadline;
      if (deadline) stop.textContent = new Date(deadline).toLocaleTimeString('zh-CN', {hour:'2-digit', minute:'2-digit'}) + ' 收起 · 取消计时';
    }
    desktop?.onLeisureTimer?.(state => display(state.deadline));
    desktop?.leisureTimer?.().then(display).catch(() => {});
  }
  window.QACompanion = { bind, render, button, node, note };
})();
