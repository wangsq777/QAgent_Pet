'use strict';

// The renderer only names an operation. It cannot supply a host, an API path,
// credentials or another session's id to a privileged request.
function createErrandBridge({ current, request, open }) {
  async function call(operation, input = {}) {
    const { session_id } = current();
    if (!session_id || input.session !== session_id) throw new Error('宠物已切换，请刷新后再试。');
    const base = '/api/sessions/' + encodeURIComponent(session_id) + '/errands';
    const { id, body } = input;
    if (operation === 'list') return request(base);
    if (['discover', 'watch', 'shows/search', 'price', 'prices/lookup'].includes(operation)) {
      return request(base + '/' + operation, { method:'POST', body });
    }
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(id)) throw new Error('委托编号无效');
    if (operation === 'get') return request(base + '/' + id);
    if (operation === 'change') return request(base + '/' + id, { method:'PATCH', body });
    if (operation === 'feedback') return request(base + '/' + id + '/feedback', { method:'POST', body });
    throw new Error('不支持该操作');
  }

  function source(raw) {
    const url = new URL(raw);
    const valid = (url.hostname === 'bgm.tv' && /^\/subject\/\d+\/?$/.test(url.pathname))
      || (url.hostname === 'store.steampowered.com' && /^\/app\/\d+\/$/.test(url.pathname))
      || (url.hostname === 'www.tvmaze.com' && /^\/(shows|episodes)\/\d+(\/[^/]*)?\/?$/.test(url.pathname));
    if (!valid || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) {
      throw new Error('此来源不可打开。');
    }
    return open(url.href);
  }
  return { call, source };
}
module.exports = { createErrandBridge };
