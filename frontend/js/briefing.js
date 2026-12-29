(() => {
  'use strict';
  initAppShell('discover');
  const { node, note } = QACompanion;
  const $ = id => document.getElementById(id);
  const form = $('briefing-form'), results = $('results'), materials = $('materials');
  const session = localStorage.getItem('qagent_session_id');
  const endpoint = API_BASE + '/sessions/' + encodeURIComponent(session) + '/briefing';
  const labels = {
    record: '普通记载 · 待核实', rumor: '传闻或未证实', response: '回应或澄清',
    confirmed_by_source: '原文称已证实', consistent: '多份材料一致', conflict: '说法冲突'
  };
  let version = 0;

  function reset() {
    version++;
    $('permission').hidden = !$('url').value.trim();
    $('add').hidden = materials.children.length >= 4;
    $('example').hidden = !!$('url').value || [...materials.querySelectorAll('input, textarea')].some(el => el.value);
    results.replaceChildren();
    note(results, '输入词条链接或粘贴一份材料即可开始。若有不同来源，可对照同一天的说法。');
  }

  function addMaterial(source = '', text = '') {
    const row = node('div', 'material');
    const name = node('input', '');
    name.placeholder = '来源名称（如活动公告）';
    name.setAttribute('aria-label', '来源名称');
    name.maxLength = 80;
    name.value = source;
    const content = node('textarea', '');
    content.maxLength = 12000;
    content.placeholder = '例如：2026年5月2日，主办方宣布音乐节如期举行。';
    content.setAttribute('aria-label', '材料原文');
    content.value = text;
    row.append(name, content);
    if (materials.children.length) {
      const remove = node('button', 'qa-link', '移除此份材料');
      remove.type = 'button';
      remove.onclick = () => {
        const previous = row.previousElementSibling;
        row.remove();
        reset();
        previous.querySelector('input').focus();
      };
      row.append(remove);
    }
    materials.append(row);
    reset();
    return name;
  }

  function render(data) {
    results.replaceChildren();
    for (const message of data.warnings) results.append(node('small', 'qa-note qa-error', message));
    for (const source of data.sources) {
      if (!source.url?.startsWith('https://zh.wikipedia.org/wiki/')) continue;
      const link = node('a', '', source.name);
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const info = node('small', '');
      info.append(link, ' · 读取于 ' + new Date(source.checked_at_utc).toLocaleString('zh-CN'));
      results.append(info);
    }
    if (!data.events.length) {
      results.append(node('small', '', '未找到可排序的原句。请粘贴含完整日期（如 2026年5月2日 或 2026-05-02）的材料。'));
      return;
    }
    results.append(node('small', '', '标签依据原文措辞。仅对照同日、表述接近的说法。原文称已证实或多份材料一致，仍需核对原始出处。'));
    const list = node('ol', 'evidence');
    for (const item of data.events) {
      const row = node('li', '');
      const tags = node('div', 'labels');
      const date = node('time', '', item.date);
      date.dateTime = item.date;
      tags.append(date, node('span', item.kind, labels[item.kind]));
      if (item.comparison) tags.append(node('span', item.comparison, labels[item.comparison]));
      row.append(tags, node('blockquote', '', item.quote), node('small', '', '来源 · ' + item.source.name));
      list.append(row);
    }
    results.append(list);
  }

  $('url').oninput = () => { $('consent').checked = false; };
  $('add').onclick = () => addMaterial().focus();
  $('example').onclick = () => {
    materials.replaceChildren();
    addMaterial('虚构示例 · 论坛', '2026年5月4日，春日音乐节开幕。\n2026年5月2日，网传春日音乐节取消。');
    addMaterial('虚构示例 · 活动公告', '2026年5月2日，主办方否认春日音乐节取消。\n2026年5月4日，主办方确认春日音乐节开幕。');
    materials.querySelector('input').focus();
  };
  addMaterial();
  form.oninput = reset;
  form.onsubmit = async event => {
    event.preventDefault();
    if ($('submit').disabled) return;
    const url = $('url').value.trim();
    const consent = !!url && $('consent').checked;
    const docs = [...materials.children].map((row, index) => ({
      source: row.querySelector('input').value.trim() || '材料 ' + (index + 1),
      text: row.querySelector('textarea').value.trim()
    }));
    if (!session || session !== localStorage.getItem('qagent_session_id')) {
      note(results, '请先在「桌宠」选择伙伴，再重新打开时间线。', true);
      $('results-title').focus();
      return;
    }
    if (url && !consent) {
      note(results, '请先勾选本次读取授权，或清空链接仅整理粘贴内容。', true);
      $('consent').focus();
      return;
    }
    const sent = ++version;
    $('consent').checked = false;
    $('submit').disabled = true;
    results.replaceChildren();
    note(results, url ? '正在读取词条并整理…' : '正在整理材料…');
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: buildHeaders({'Content-Type':'application/json'}),
        body: JSON.stringify({url, consent, materials: docs.filter(item => item.text)})
      });
      const data = await response.json();
      if (sent !== version) return;
      if (session !== localStorage.getItem('qagent_session_id')) throw new Error('宠物已切换，请刷新。');
      if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '请检查材料和链接。');
      render(data);
    } catch (error) {
      if (sent === version) note(results, error instanceof TypeError ? '未能连接到本地服务，请重试。' : error.message, true);
    } finally {
      $('submit').disabled = false;
      if (sent === version && [document.body, $('submit')].includes(document.activeElement)) $('results-title').focus();
    }
  };
})();
