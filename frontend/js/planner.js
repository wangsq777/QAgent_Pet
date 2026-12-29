(() => {
  'use strict';
  initAppShell('today');
  const { node, button, note } = QACompanion;
  const $ = key => document.getElementById(key);
  const session = localStorage.getItem('qagent_session_id');
  const base = API_BASE + '/sessions/' + encodeURIComponent(session);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const ideas = $('ideas');
  const submit = $('plan-submit');
  let version = 0;
  const day = offset => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
  };
  $('day').min = day(0);
  $('day').value = day(7);
  $('kind').onchange = () => {
    const outing = $('kind').value === 'outing';
    $('weather').hidden = !outing;
    $('day').value = day(outing ? (6 - new Date().getDay()) : 7);
    $('allow').checked = false;
    $('allow').onchange();
  };
  $('allow').onchange = () => {
    $('city').disabled = !$('allow').checked;
    $('city').required = $('allow').checked;
  };
  function reset() {
    version++;
    ideas.replaceChildren();
    note(ideas, '从本地灵感库按日期、预算和喜好筛选。金额为规划预留，不代表商家报价或库存。');
  }
  reset();
  $('plan').oninput = reset;
  async function post(path, body) {
    if (session !== localStorage.getItem('qagent_session_id')) throw new Error('宠物已切换，请刷新。');
    const response = await fetch(base + path, { method:'POST', headers:buildHeaders({'Content-Type':'application/json'}), body:JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '请检查日期和预算。');
    return data;
  }
  function option(item, target) {
    const group = node('section', 'plan-option');
    group.append(node('h3', '', item.title), node('div', '', item.detail),
      node('small', '', '预留 ¥' + item.allowance + ' · ' + item.prepare_by + ' 前准备' +
        (item.matches ? ' · 符合兴趣' : '') + (item.outdoors ? ' · 户外' : '')));
    const reminder = new Date(item.prepare_by + 'T09:00:00');
    if (reminder > new Date()) {
      const save = button('当天 09:00 提醒我准备', async () => {
        await post('/schedules', {content:'为 ' + target + ' 准备「' + item.title + '」', timezone, scheduled_at_utc:reminder.toISOString()});
        const confirmation = node('small', '', '已添加 ' + item.prepare_by + ' 09:00 的提醒。');
        confirmation.tabIndex = -1;
        save.replaceWith(confirmation);
        if (document.activeElement === document.body) confirmation.focus();
      }, 'qa-quiet');
      group.append(save);
    }
    return group;
  }
  $('plan').onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    reset();
    if (!session) {
      note(ideas, '请先在「桌宠」选择伙伴，再生成备选方案。', true);
      $('ideas-title').focus();
      return;
    }
    const sent = version;
    const target = $('day').value;
    const weather = !$('weather').hidden && $('allow').checked;
    note(ideas, '正在比较方案…');
    submit.disabled = true;
    try {
      const data = await post('/plans', {kind:$('kind').value, day:target, budget:Number($('budget').value),
        interest:$('interest').value, timezone, weather, city:weather ? $('city').value.trim() : ''});
      if (sent !== version) return;
      ideas.replaceChildren();
      const w = data.weather;
      if (w) ideas.append(node('small', '', w.source + ' · ' + w.city + ' ' + target + ' ' + w.text + ' · 最高 ' + w.high +
        '℃ · 降水概率 ' + w.rain + '% · 查询于 ' + new Date(w.checked_at_utc).toLocaleString('zh-CN')));
      if (data.warning) ideas.append(node('small', 'qa-note qa-error', data.warning));
      for (const item of data.items) ideas.append(option(item, target));
      if (data.items.length) ideas.append(node('small', '', '依据本地灵感库和你的条件估算，未核验商家价格、库存或场地开放时间。'));
      else ideas.append(node('small', 'qa-note', '当前条件下没有合适的方案。可以调整预算或日期再试一次。'));
    } catch (error) {
      if (sent === version) note(ideas, error instanceof TypeError ? '未能连接到本地服务，请重试。' : error.message, true);
    } finally {
      submit.disabled = false;
      if (sent === version && [document.body, submit].includes(document.activeElement)) $('ideas-title').focus();
    }
  };
})();
