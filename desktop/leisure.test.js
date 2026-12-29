const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createLeisureController } = require('./leisure');

function windowStub() {
  return Object.assign(new EventEmitter(), {
    visible: true, destroyed: false,
    isVisible() { return this.visible; }, isDestroyed() { return this.destroyed; },
    hide() { this.visible = false; },
    show() { this.visible = true; this.emit('show'); },
    close() { this.destroyed = true; this.emit('closed'); }
  });
}

function mediaStub(muted = false) {
  return { audioMuted: muted, isDestroyed: () => false, executeJavaScript: async () => {} };
}

test('hide/recover the same leisure windows, preserving prior mute and closed guests', () => {
  const movie = windowStub(), book = windowStub(), web = windowStub(), unrelated = windowStub();
  const video = mediaStub(), embedded = mediaStub(true), guest = mediaStub();
  const targets = () => [{ win: movie, media: [video] }, { win: book }, { win: web, media: [embedded] }];
  const leisure = createLeisureController({targets});
  leisure.toggle();
  assert.deepEqual([movie.visible, book.visible, web.visible, unrelated.visible], [false, false, false, true]);
  leisure.attachGuest(web, guest);
  assert.ok(video.audioMuted && guest.audioMuted);
  book.close();
  leisure.toggle();
  assert.deepEqual([movie.visible, book.visible, web.visible, video.audioMuted, embedded.audioMuted, guest.audioMuted],
    [true, false, true, false, true, false]);
  leisure.hide();
  movie.show();
  assert.equal(video.audioMuted, false);
});

test('timer is optional, replaceable, works after sleep and never opens a hidden window', () => {
  const pending = new Map(), events = [];
  const clock = { setTimeout(cb, ms) { pending.set(cb, ms); return cb; }, clearTimeout(cb) { pending.delete(cb); } };
  const book = windowStub();
  let now = 0;
  const ctl = createLeisureController({ targets: () => [{ win: book }], publish: e => events.push(e), now: () => now, clock });
  assert.throws(() => ctl.schedule(241));
  assert.throws(() => ctl.schedule(-1));
  ctl.schedule(5);
  ctl.schedule(0);
  assert.equal(pending.size, 0);
  ctl.schedule(1);
  ctl.schedule(10);
  now = 60000;
  ctl.check();
  assert.equal(book.visible, true);
  assert.deepEqual([...pending.values()], [600000]);
  now = 660000;
  ctl.check();
  ctl.check();
  assert.equal(book.visible, false);
  assert.equal(ctl.deadline(), null);
  assert.equal(events.filter(e => e.ended).length, 1);
  ctl.schedule(1);
  now += 60000;
  ctl.check();
  assert.equal(book.visible, false);
});
