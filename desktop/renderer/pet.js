const petImage = document.getElementById('petImage');
const petButton = document.getElementById('petButton');
const petBubble = document.getElementById('petBubble');
const petMood = document.getElementById('petMood');
const petShell = document.getElementById('petShell');
const backendHint = document.getElementById('backendHint');

// 五态动画:pet.css 为 pet-shell 的 state-* class 各定义一组纯 CSS 动画,
// 状态切换=class 变化,动画名随 class 变化天然重启,无需 JS 重启逻辑。
const PET_STATE_CLASSES = ['state-idle', 'state-happy', 'state-lonely', 'state-sleepy', 'state-studying'];

function resolvePetState(status) {
  const raw = `${status?.status || ''} ${status?.status_label || ''}`.toLowerCase();
  if (raw.includes('study')) return 'studying';
  if (raw.includes('lonely')) return 'lonely';
  if (raw.includes('sleep')) return 'sleepy';
  if (raw.includes('happy')) return 'happy';
  return 'idle';
}

function applyPetState(status) {
  const state = resolvePetState(status);
  for (const name of PET_STATE_CLASSES) {
    petShell.classList.toggle(name, name === `state-${state}`);
  }
}

const BUBBLE_HIDE_MS = 6000;
const REFRESH_MS = 60 * 1000;
const MIN_BUBBLE_INTERVAL_MS = 20 * 60 * 1000;
let bubbleTimer = null;
let currentConfig = null;
let dragState = null;
let clickMoved = false;
let currentProactive = null;
let baseMood = '待机';

function showTask(phase) {
  petShell.classList.toggle('is-away', phase === 'away');
  petShell.classList.toggle('is-waiting', phase === 'waiting');
  petShell.classList.toggle('is-back', phase === 'returned');
  petMood.textContent = phase === 'away' ? '外出中' : phase === 'returned' ? '回来啦' : phase === 'waiting' ? '等消息' : baseMood;
}

function todayKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).reduce((result, item) => {
    if (item.type !== 'literal') result[item.type] = item.value;
    return result;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function setHint(message) {
  if (!message) {
    backendHint.hidden = true;
    backendHint.textContent = '';
    return;
  }
  backendHint.textContent = message;
  backendHint.hidden = false;
}

function twoCharTopic(status) {
  const now = new Date();
  const hour = now.getHours();
  if (status?.status === 'studying') return '陪学';
  if (status?.status === 'lonely') return '想你';
  if (status?.status === 'sleepy' || hour >= 23 || hour < 7) return '困了';
  if (status?.status === 'happy') return '开心';

  const lastAt = status?.last_interaction_at ? new Date(status.last_interaction_at) : null;
  if (lastAt && !Number.isNaN(lastAt.getTime())) {
    const minutes = Math.floor((Date.now() - lastAt.getTime()) / 60000);
    if (minutes >= 180) return '找你';
    if (minutes >= 60) return '等待';
  }

  if (hour >= 8 && hour <= 11) return '早呀';
  if (hour >= 19 && hour <= 22) return '想你';
  return '无聊';
}

function showBubble(text, event = null) {
  currentProactive = event;
  if (!text || currentConfig?.dnd) return;
  petBubble.textContent = text.slice(0, 2);
  petBubble.hidden = false;
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => {
    petBubble.hidden = true;
  }, BUBBLE_HIDE_MS);
}

async function refreshPetImage() {
  try {
    const imagePath = await window.desktopAPI.getPetImage();
    petImage.src = `file:///${imagePath.replace(/\\/g, '/')}`;
  } catch (error) {
    petImage.alt = 'QAgent Pet';
  }
}

async function refreshStatus({ allowBubble = false } = {}) {
  try {
    currentConfig = await window.desktopAPI.getConfig();
    const status = await window.desktopAPI.getPetStatus();
    baseMood = status?.status_label || '待机';
    if (!petShell.matches('.is-away,.is-back,.is-waiting')) petMood.textContent = baseMood;
    applyPetState(status);

    if (currentConfig?.dnd) {
      petBubble.hidden = true;
      return;
    }

    const now = Date.now();
    const canShowByTime = !currentConfig.last_bubble_at || now - currentConfig.last_bubble_at > MIN_BUBBLE_INTERVAL_MS;
    if (allowBubble && canShowByTime) {
      showBubble(twoCharTopic(status));
      await window.desktopAPI.setConfig({ last_bubble_at: now });
      currentConfig = await window.desktopAPI.getConfig();
    }
  } catch (error) {
    setHint(`连接失败：${error.message}`);
  }
}

async function maybeProactiveGreeting() {
  currentConfig = await window.desktopAPI.getConfig();
  if (currentConfig.dnd || !(await window.desktopAPI.getRuntimeInfo()).configured) return;
  if (currentConfig.last_proactive_date === todayKey()) return;

  try {
    await window.desktopAPI.shareDaily();
    await window.desktopAPI.setConfig({
      last_proactive_date: todayKey(),
      last_bubble_at: Date.now()
    });
    showBubble('找你');
    window.desktopAPI.notifyChatDone();
  } catch (error) {
    // 主动问候失败不影响桌宠常驻，只静默等待用户主动聊天。
  }
}

async function init() {
  petButton.addEventListener('pointerdown', (event) => {
    // 只有主键(左键)才进入拖拽;右键会弹原生菜单,菜单吞掉 pointerup
    // 会导致 dragState 残留、窗口跟着鼠标走。
    if (event.button !== 0) return;
    clickMoved = false;
    dragState = { x: event.screenX, y: event.screenY };
    petButton.setPointerCapture(event.pointerId);
  });
  petButton.addEventListener('pointermove', async (event) => {
    if (!dragState) return;
    const dx = event.screenX - dragState.x;
    const dy = event.screenY - dragState.y;
    if (Math.abs(dx) + Math.abs(dy) < 2) return;
    clickMoved = true;
    dragState = { x: event.screenX, y: event.screenY };
    await window.desktopAPI.movePet(dx, dy);
  });
  petButton.addEventListener('pointerup', (event) => {
    if (event.button !== 0) return;
    dragState = null;
    try { petButton.releasePointerCapture(event.pointerId); } catch (error) {}
    if (!clickMoved) window.desktopAPI.toggleChat();
  });
  // 右键菜单弹出或窗口失焦时,强制结束拖拽状态(兜底,防 pointerup 丢失)
  petButton.addEventListener('contextmenu', () => { dragState = null; });
  window.addEventListener('blur', () => { dragState = null; });
  petBubble.addEventListener('click', async () => {
    const event = currentProactive;
    if (event?.source_type === 'learning_nudge' && event.message_context?.learning_session_id) {
      try {
        await window.desktopAPI.openLearning(event.message_context);
        try { await window.desktopAPI.proactiveOpened(event.event_id, event.claim_token); } catch (_) {}
      } catch (error) { setHint(error.message); }
    } else {
      window.desktopAPI.toggleChat();
    }
  });

  window.desktopAPI.onProactiveEvent(async (event) => {
    showBubble(event.bubble_text || '提醒', event);
    try { await window.desktopAPI.proactiveDelivered(event.event_id, event.claim_token); } catch (error) {}
  });

  window.desktopAPI.onErrandState(({ session_id, phase }) => {
    if (session_id === currentConfig?.session_id) showTask(currentConfig.dnd ? '' : phase);
  });
  window.desktopAPI.onLeisureTimer(({ ended, silent }) => {
    if (ended && !silent) showBubble('到点');
  });

  window.desktopAPI.onConfigUpdated((config) => {
    if (currentConfig?.session_id !== config.session_id || config.dnd) {
      showTask('');
      petBubble.hidden = true;
      currentProactive = null;
    }
    currentConfig = config;
    refreshPetImage();
    refreshStatus({ allowBubble: false });
  });
  window.desktopAPI.onPetRefresh(() => refreshStatus({ allowBubble: true }));
  window.desktopAPI.onBackendError((message) => setHint(message));

  setHint('正在连接后端...');
  const backend = await window.desktopAPI.ensureBackend();
  if (!backend.ok) {
    setHint(backend.error || '后端启动失败');
    return;
  }

  await window.desktopAPI.ensureSession();
  setHint('');
  await refreshPetImage();
  await refreshStatus({ allowBubble: true });
  maybeProactiveGreeting();
  setInterval(() => refreshStatus({ allowBubble: true }), REFRESH_MS);
}

init().catch((error) => {
  setHint(`启动失败：${error.message}`);
});
