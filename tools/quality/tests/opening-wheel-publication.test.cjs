'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const controller = import('../../../dsh-markpilot/src-cm6/opening-wheel-publication.js');

function element(parentElement, overflowY = 'visible', clientHeight = 28, scrollHeight = clientHeight) {
  return {nodeType: 1, parentElement, overflowY, clientHeight, scrollHeight};
}

async function fixture() {
  let now = 0, serial = 0, published = 0;
  const frames = new Map(), tasks = new Map(), listeners = new Map();
  const target = Object.assign(element(null, 'auto', 736, 66838), {
    scrollTop: 0,
    addEventListener(type, fn, options) {
      assert.equal(options.passive, true);
      listeners.set(type, {fn, capture: !!options.capture});
    },
    removeEventListener(type, fn, capture) {
      const registered = listeners.get(type);
      if (registered?.fn === fn && registered.capture === !!capture) listeners.delete(type);
    },
  });
  const text = element(element(target));
  const win = {
    performance: {now: () => now},
    getComputedStyle: el => ({overflowY: el.overflowY}),
    requestAnimationFrame(fn) {frames.set(++serial, fn); return serial;},
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout(fn, wait) {tasks.set(++serial, {fn, due: now + wait}); return serial;},
    clearTimeout: id => tasks.delete(id),
  };
  const {openingWheelPublication} = await controller;
  const gate = openingWheelPublication({win, scrollDOM: target});
  function emit(type, properties) {
    const event = {isTrusted: true, defaultPrevented: false, target: type === 'wheel' ? text : target,
      deltaMode: 0, deltaX: 0, deltaY: 180, buttons: 0, ...properties};
    listeners.get(type)?.fn(event);
    return event;
  }
  return {
    target, text, gate, frames, tasks, listeners,
    wheel: properties => emit('wheel', properties),
    scroll(top, properties) {target.scrollTop = top; emit('scroll', properties);},
    at(time) {now = time;},
    publish() {gate.publish(() => published++);},
    count: () => published,
    frame() {
      assert.equal(frames.size, 1);
      const [[id, fn]] = frames; frames.delete(id); fn(now);
    },
    timer() {
      assert(tasks.size);
      const [id, task] = [...tasks].sort((a, b) => a[1].due - b[1].due)[0];
      tasks.delete(id); now = Math.max(now, task.due); task.fn();
    },
    clean() {assert.equal(listeners.size + frames.size + tasks.size, 0);},
  };
}

test('ordinary source wheel waits for owned movement, its frame and the following task', async () => {
  const h = await fixture();
  h.wheel(); h.at(20); h.publish();
  assert.equal(h.count(), 0);
  assert.equal([...h.tasks.values()][0].due, 160);
  h.scroll(180, {target: h.text});
  h.scroll(180, {isTrusted: false});
  h.scroll(0);
  assert.equal(h.frames.size, 0);
  h.scroll(180); h.scroll(200);
  assert.equal(h.frames.size, 1);
  h.frame(); assert.equal(h.count(), 0);
  h.timer(); assert.equal(h.count(), 1); h.clean();
});

test('publication during the post-frame task gap reuses that task, and later publication is immediate', async () => {
  for (const afterTask of [false, true]) {
    const h = await fixture();
    h.wheel(); h.at(16); h.scroll(180); h.frame();
    if (afterTask) h.timer();
    h.at(40); h.publish();
    assert.equal(h.frames.size, 0);
    assert.equal(h.count(), Number(afterTask));
    if (!afterTask) h.timer();
    assert.equal(h.count(), 1); h.clean();
  }
});

test('an upward scroll inside the document only releases on actual upward movement', async () => {
  const h = await fixture(); h.target.scrollTop = 360;
  h.wheel({deltaY: -180}); h.at(90); h.wheel({deltaY: 180}); h.publish();
  assert.equal(h.count(), 0);
  assert.equal([...h.tasks.values()][0].due, 160);
  h.scroll(540); assert.equal(h.frames.size, 0);
  h.scroll(180); h.frame(); h.timer(); assert.equal(h.count(), 1); h.clean();
});

test('modifiers, buttons, horizontal, non-pixel, untrusted and canceled wheel keep publication synchronous', async () => {
  for (const input of [{ctrlKey: true}, {metaKey: true}, {altKey: true}, {shiftKey: true}, {buttons: 1},
    {deltaX: 10}, {deltaMode: 1}, {deltaY: 0}, {isTrusted: false}, {defaultPrevented: true}]) {
    const h = await fixture();
    h.wheel(input); h.publish(); assert.equal(h.count(), 1); h.clean();
  }
  const h = await fixture(), event = h.wheel();
  event.defaultPrevented = true;
  h.publish(); assert.equal(h.count(), 1); h.clean();
});

test('top, bottom and non-scrollable documents do not consume an opening scroll', async () => {
  for (const [top, dy, height] of [[0, -180, 66838], [66102, 180, 66838], [0, 180, 736]]) {
    const h = await fixture();
    h.target.scrollHeight = height; h.target.scrollTop = top;
    h.wheel({deltaY: dy}); h.publish(); assert.equal(h.count(), 1); h.clean();
  }
  const h = await fixture();
  h.wheel({deltaY: -180}); h.wheel();
  h.publish(); assert.equal(h.count(), 0);
  h.scroll(180); h.frame(); h.timer(); assert.equal(h.count(), 1); h.clean();
});

test('inner scrollable elements retain their wheel, while non-scrolling content leaves the wheel to the editor', async () => {
  for (const [overflow, height, innerOwns] of [
    ['auto', 410, true], ['scroll', 410, true], ['overlay', 410, true],
    ['auto', 180, false], ['visible', 410, false], ['hidden', 410, false],
  ]) {
    const h = await fixture();
    const inner = element(h.text, overflow, 180, height);
    h.wheel({target: element(element(inner))}); h.publish();
    assert.equal(h.count(), Number(innerOwns), overflow + '/' + height);
    if (!innerOwns) {h.scroll(180); h.frame(); h.timer();}
    assert.equal(h.count(), 1); h.clean();
  }
});

test('no wheel and an expired ticket publish immediately; a motionless active ticket has a fixed deadline', async () => {
  for (const state of ['none', 'expired', 'active']) {
    const h = await fixture();
    if (state !== 'none') h.wheel();
    h.at(state === 'expired' ? 165 : 45); h.publish();
    if (state === 'active') {
      assert.equal(h.count(), 0);
      assert.deepEqual([...h.tasks.values()].map(e => e.due), [160]); h.timer();
    }
    assert.equal(h.count(), 1); h.clean();
  }
});

test('command flush publishes exactly once, while edit or destruction cancels the opening callback', async () => {
  for (const choice of ['flush', 'cancel']) {
    const h = await fixture();
    h.wheel(); h.publish(); h.scroll(180); h.frame();
    const stale = [...h.tasks.values()].map(x => x.fn);
    h.gate[choice](); h.clean();
    for (const fn of stale) fn();
    assert.equal(h.count(), Number(choice === 'flush')); h.clean();
  }
});

