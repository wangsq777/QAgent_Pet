const messagesEl = document.getElementById('messages');
const form = document.getElementById('chatForm');
const input = document.getElementById('messageInput');
const sendBtn = document.getElementById('sendBtn');
const thinking = document.getElementById('thinking');
const dndToggle = document.getElementById('dndToggle');
const openWeb = document.getElementById('openWeb');
const petTitle = document.getElementById('petTitle');
const petImage = document.getElementById('chatPetImage');
let petImageVersion = 0;

const PET_NAMES = {
  hot_dog: 'Hot Dog',
  cold_cat: 'Cold Cat',
  mouse: '鼠鼠'
};

function messageElement(role, content, extraClass = '') {
  const item = document.createElement('div');
  item.className = `message ${role} ${extraClass}`.trim();
  item.textContent = content;
  return item;
}

function showChatStatus(title, detail, loading = false) {
  const status = document.createElement('div');
  status.className = loading ? 'chat-status' : 'empty-tip';
  const heading = document.createElement('strong');
  heading.textContent = title;
  status.append(heading, detail);
  messagesEl.replaceChildren(status);
}

function renderMessages(messages) {
  messagesEl.innerHTML = '';
  if (!messages.length) {
    showChatStatus('想聊点什么？', '也可以从下方接着读书，或请我去逛逛。');
    return;
  }

  const fragment = document.createDocumentFragment();
  messages.slice(-30).forEach((message) => {
    const role = message.role === 'user' ? 'user' : 'assistant';
    fragment.appendChild(messageElement(role, message.content || '', message.is_proactive ? 'proactive' : ''));
  });
  messagesEl.appendChild(fragment);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function appendMessage(role, content, extraClass = '') {
  messagesEl.querySelector('.empty-tip, .chat-status')?.remove();
  messagesEl.appendChild(messageElement(role, content, extraClass));
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function syncHeader(config) {
  config ||= await window.desktopAPI.getConfig();
  petTitle.textContent = PET_NAMES[config.pet_type] || 'QAgent Pet';
  dndToggle.textContent = config.dnd ? '勿扰：开' : '勿扰：关';
  dndToggle.setAttribute('aria-pressed', String(Boolean(config.dnd)));
  const version = ++petImageVersion;
  try {
    const path = (await window.desktopAPI.getPetImage()).replace(/\\/g, '/');
    if (version !== petImageVersion) return;
    const safePath = encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F');
    petImage.src = `file://${path.startsWith('/') ? '' : '/'}${safePath}`;
    petImage.hidden = false;
  } catch (_) {
    if (version === petImageVersion) petImage.hidden = true;
  }
}

let chatVersion = 0;
async function loadMessages() {
  const version = ++chatVersion;
  showChatStatus('正在连接桌宠…', '', true);
  try {
    await window.desktopAPI.ensureBackend();
    await window.desktopAPI.ensureSession();
    await syncHeader();
    const data = await window.desktopAPI.getMessages();
    if (version === chatVersion) renderMessages(data.messages || []);
  } catch (error) {
    if (version !== chatVersion) return;
    appendMessage('assistant', `连接失败：${error.message}`, 'error');
  }
}

function setLoading(loading) {
  thinking.hidden = !loading;
  input.disabled = loading;
  sendBtn.disabled = loading;
}

async function sendMessage(content) {
  if (sendBtn.disabled) return;
  const version = chatVersion;
  appendMessage('user', content);
  setLoading(true);
  try {
    const { session_id } = await window.desktopAPI.getConfig();
    if (version !== chatVersion) return;
    const result = await window.desktopAPI.chat(content, session_id);
    if (version !== chatVersion || (await window.desktopAPI.getConfig()).session_id !== session_id) return;
    if (result?.reply) appendMessage('assistant', result.reply);
    QACompanion.render(messagesEl, result?.action);
    if (result?.daily_share?.content) appendMessage('assistant', result.daily_share.content, 'proactive');
    await window.desktopAPI.notifyChatDone();
  } catch (error) {
    if (version === chatVersion) appendMessage('assistant', `发送失败：${error.message}`, 'error');
  } finally {
    setLoading(false);
    input.focus();
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const content = input.value.trim();
  if (!content) return;
  input.value = '';
  sendMessage(content);
});

input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});

dndToggle.addEventListener('click', async () => {
  dndToggle.disabled = true;
  try {
    const config = await window.desktopAPI.getConfig();
    await syncHeader(await window.desktopAPI.setConfig({ dnd: !config.dnd }));
  } catch (error) {
    appendMessage('assistant', `勿扰设置保存失败：${error.message}`, 'error');
  } finally {
    dndToggle.disabled = false;
  }
});

openWeb.addEventListener('click', () => window.desktopAPI.openWebPanel());

window.desktopAPI.onProactiveEvent(async (event) => {
  appendMessage('assistant', event.full_message || '我来看看你。', 'proactive');
  try { await window.desktopAPI.proactiveOpened(event.event_id, event.claim_token); } catch (error) {}
  if (event.message_context?.kind === 'errand') {
    QACompanion.render(messagesEl, { type:'inbox', id:event.message_context.errand_id });
    return;
  }
  const actions = document.createElement('div');
  actions.className = 'proactive-actions';
  [['知道了', 'acknowledge'], ['晚点提醒', 'snooze_10m'], ['完成', 'complete'], ['不再提醒', 'dismiss']].forEach(([label, action]) => {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = label;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await window.desktopAPI.proactiveAction(event.event_id, action, event.claim_token); actions.remove(); }
      catch (error) { button.disabled = false; appendMessage('assistant', `操作失败：${error.message}`, 'error'); }
    });
    actions.appendChild(button);
  });
  if (event.source_type === 'learning_nudge' && event.message_context?.learning_session_id) {
    const resume = document.createElement('button');
    resume.textContent = '继续学习';
    resume.onclick = () => window.desktopAPI.openLearning(event.message_context)
      .catch(error => appendMessage('assistant', error.message));
    actions.prepend(resume);
  }
  // 天气事件：消息下加「看看怎么穿」，点击就地渲染次日穿衣建议（400 缺城市时展示后端提示）
  if (event.message_context?.kind === 'weather_outfit') {
    const outfitButton = document.createElement('button');
    outfitButton.type = 'button'; outfitButton.textContent = '看看怎么穿';
    outfitButton.addEventListener('click', async () => {
      outfitButton.disabled = true;
      try {
        const advice = await window.desktopAPI.outfitAdvice(event.message_context.city || '');
        const w = advice.weather || {};
        const precip = w.precip_probability ? `，降水概率${w.precip_probability}%` : '';
        appendMessage('assistant', `明天${advice.city} ${w.text || ''}，${w.temp_min}~${w.temp_max}°C${precip}。${advice.advice}`);
        outfitButton.remove();
      } catch (error) {
        outfitButton.disabled = false;
        appendMessage('assistant', error.message || '穿衣建议查询失败');
      }
    });
    actions.appendChild(outfitButton);
  }
  messagesEl.appendChild(actions);
  messagesEl.scrollTop = messagesEl.scrollHeight;
});

QACompanion.bind(messagesEl, sendMessage);
window.desktopAPI.onFocusComposer(() => input.focus());
window.desktopAPI.onConfigUpdated(syncHeader);
window.desktopAPI.onPetRefresh(loadMessages);

loadMessages();
