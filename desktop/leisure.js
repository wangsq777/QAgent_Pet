'use strict';

// Keep the clock in the main process. A hidden renderer can be throttled or replaced.
function createLeisureController({ targets, publish, now = Date.now, clock = globalThis }) {
  const hidden = new Map();
  let deadline = null;
  let timer = null;

  function pause(contents, muted) {
    if (contents.isDestroyed()) return;
    muted.set(contents, contents.audioMuted);
    contents.audioMuted = true;
    // Muting webContents covers cross-origin frames where pause() is unavailable.
    contents.executeJavaScript('document.querySelectorAll("audio,video").forEach(m => m.pause())').catch(() => {});
  }

  function release(win) {
    const muted = hidden.get(win);
    if (!muted) return;
    hidden.delete(win);
    for (const [contents, previous] of muted) {
      if (!contents.isDestroyed()) contents.audioMuted = previous;
    }
  }

  function hide() {
    const visible = targets().filter(({ win }) => win && !win.isDestroyed() && win.isVisible());
    for (const { win, media = [] } of visible) {
      const muted = new Map();
      for (const contents of media) pause(contents, muted);
      hidden.set(win, muted);
      const onClosed = () => { hidden.delete(win); };
      win.once('closed', onClosed);
      win.once('show', () => {
        win.removeListener('closed', onClosed);
        release(win);
      });
      win.hide();
    }
    return visible.length;
  }

  function toggle() {
    if (hide()) return;
    const available = new Set(targets().map(t => t.win));
    for (const win of Array.from(hidden.keys())) {
      if (!win.isDestroyed() && available.has(win)) win.show();
      else release(win);
    }
  }

  function schedule(minutes) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 240) throw new Error('休息时间应为 1 到 240 分钟');
    clock.clearTimeout(timer);
    deadline = minutes ? now() + minutes * 60000 : null;
    if (deadline) timer = clock.setTimeout(check, minutes * 60000);
    publish({ deadline, ended: false });
    return deadline;
  }

  function check() {
    if (deadline === null || now() < deadline) return;
    clock.clearTimeout(timer);
    deadline = null;
    hide();
    publish({ deadline, ended: true });
  }

  return { toggle, hide, schedule, check, deadline: () => deadline,
    attachGuest(win, guest) {
      const muted = hidden.get(win);
      if (muted) pause(guest, muted);
    }
  };
}

module.exports = { createLeisureController };
