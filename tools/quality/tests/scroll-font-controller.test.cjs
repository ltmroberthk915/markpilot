'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../../dsh-markpilot/src-cm6/scroll-fonts.js'),
  import('../../../dsh-markpilot/renderer/vendor/codemirror/view.js'),
  import('../../../dsh-markpilot/node_modules/@codemirror/state/dist/index.js'),
]);
const prefix = 'Heading\n| kind | math |\n|---|---|\n| ⚠ ⟹ | $→$ |\n\n';
const longText = prefix + 'x'.repeat(51000);

async function controller(t, initialText = longText) {
  const [{ scrollFontPreparation }, { ViewPlugin }, { EditorState, StateField }] = await modules;
  for (const [key, value] of Object.entries({
    navigator: { platform: 'Win32' }, Worker: class {}, OffscreenCanvas: class {},
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key]; });
  }
  const table = { from: prefix.indexOf('|'), to: prefix.indexOf('\n\n') };
  const math = { from: prefix.indexOf('$'), to: prefix.lastIndexOf('$') + 1 };
  const regionIndexField = StateField.define({
    create: () => ({ byKind: new Map([['table', [table]], ['math', [math]]]) }),
    update: value => value,
  });
  const markdownContext = StateField.define({create: () => ({blocks: []}), update: value => value});
  const state = EditorState.create({doc: initialText, extensions: [regionIndexField, markdownContext]});
  const handlers = new Map(), timers = new Map(), workers = [];
  const h = {time: 0, top: 0, reads: 0, composingCell: false, family: 'Georgia, serif', timers, workers, handlers};
  const surface = {
    get scrollTop() { h.reads++; return h.top; },
    contains: target => target === surface,
    addEventListener(name, callback, options) { handlers.set(name, {callback, capture: !!options.capture}); },
    removeEventListener(name, callback, capture = false) {
      const entry = handlers.get(name);
      if (entry?.callback === callback && entry.capture === capture) handlers.delete(name);
    },
  };
  let lastTimer = 0;
  const win = {
    location: {href: 'file:///markpilot/renderer/index.html'}, navigator: {language: 'en'},
    performance: {now: () => h.time},
    getComputedStyle: () => ({fontStyle:'normal', fontWeight:'400', fontSize:'14px', fontFamily:h.family, direction:'ltr'}),
    setTimeout(fn, ms) { const id = ++lastTimer; timers.set(id, {fn, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    Worker: class {
      constructor(url) { this.url = url; this.messages = []; workers.push(this); }
      postMessage(message) { this.messages.push(message); }
      terminate() { this.closed = true; }
    },
  };
  const view = h.view = {
    state, win, scrollDOM: surface, contentDOM: {closest: () => null},
    dom: {ownerDocument: {documentElement: {lang: 'zh-CN'}}}, viewport: {to: state.doc.line(1).to},
  };
  const plugin = h.plugin = scrollFontPreparation(ViewPlugin, {
    regionIndexField, markdownContext, cellComposing: () => h.composingCell,
  }).create(view);
  h.wheel = (time, options = {}) => {
    h.time = time;
    const event = {isTrusted:true, target:surface, deltaMode:0, deltaY:180, deltaX:0,
      timeStamp:time, defaultPrevented:false, ...options};
    handlers.get('wheel').callback(event);
    return event;
  };
  h.scroll = top => {
    h.top = top;
    handlers.get('scroll').callback({isTrusted:true, target:surface});
  };
  h.changeTail = () => {
    const transaction = view.state.update({changes:{from:view.state.doc.length, insert:'!'}});
    view.state = transaction.state;
    plugin.update({docChanged:transaction.docChanged});
  };
  h.burst = time => { h.wheel(time); h.wheel(time + 20); h.scroll(h.top + 180); };
  return h;
}

test('short documents avoid layout reads and keep the font Worker idle', async t => {
  const h = await controller(t, prefix);
  h.burst(0);
  assert.equal(h.reads, 0);
  assert.equal(h.workers.length, 0);
  h.plugin.destroy();
});

test('only two recent, unmodified downward packets with observed editor motion send a job', async t => {
  const h = await controller(t);
  for (const options of [{isTrusted:false}, {deltaY:-180}, {deltaX:2}, {deltaMode:1},
    {ctrlKey:true}, {metaKey:true}, {altKey:true}, {shiftKey:true}, {buttons:1}, {target:{}}]) h.wheel(0, options);
  assert.equal(h.reads, 0);
  h.wheel(100); h.scroll(180);
  h.wheel(250); h.scroll(360);
  assert.equal(h.workers.length, 0);
  h.wheel(500); h.wheel(519); h.scroll(360);
  assert.equal(h.workers.length, 0);
  h.scroll(540);
  assert.equal(h.workers.length, 1);
  assert.equal(h.workers[0].url.href, 'file:///markpilot/renderer/cm6/scroll-font-worker.js');
  assert.deepEqual(h.workers[0].messages, [{font:'normal 400 14px Georgia, serif',
    lang:'zh-CN', direction:'ltr', symbols:['⚠', '⟹']}]);
  h.burst(700);
  assert.equal(h.workers[0].messages.length, 1);
  assert.equal([...h.timers.values()][0].ms, 1500);
  h.plugin.destroy();
  assert.equal(h.workers[0].closed, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.handlers.size, 0);
});

test('an input composition, canceled event, or changed document retires a pending pair', async t => {
  const h = await controller(t);
  h.view.compositionStarted = true; h.burst(0); h.view.compositionStarted = false;
  h.composingCell = true; h.burst(200); h.composingCell = false;
  assert.equal(h.reads, 0);
  h.wheel(400); const canceled = h.wheel(413); canceled.defaultPrevented = true; h.scroll(540);
  h.wheel(600); h.wheel(615); h.composingCell = true; h.scroll(720); h.composingCell = false;
  h.wheel(800); h.wheel(815); h.view.composing = true; h.scroll(900); h.view.composing = false;
  h.wheel(1000); h.wheel(1015); h.changeTail();
  assert.equal(h.plugin.pending, null, 'the previous Text and wheel target are released');
  h.scroll(1080);
  assert.equal(h.workers.length, 0);
  h.burst(1200);
  assert.equal(h.workers.length, 1);
  h.plugin.destroy();
});

test('destroying the view cancels a preparation already queued after wheel capture', async t => {
  const h = await controller(t);
  h.wheel(0); h.scroll(180); h.wheel(15);
  h.plugin.destroy();
  await Promise.resolve();
  assert.equal(h.workers.length, 0);
  assert.equal(h.handlers.size, 0);
  assert.equal(h.timers.size, 0);
});

test('idle retirement, stale Worker errors, and active Worker failure stay isolated', async t => {
  const h = await controller(t);
  h.burst(0);
  const old = h.workers[0];
  [...h.timers.values()][0].fn();
  assert.equal(old.closed, true);
  h.changeTail(); h.family = 'Cambria, serif'; h.burst(200);
  assert.equal(h.workers.length, 2);
  const current = h.workers[1];
  old.onerror(new Error('late notification'));
  assert.ok(!current.closed);
  assert.equal(current.messages[0].font, 'normal 400 14px Cambria, serif');
  current.onerror(new Error('worker failure'));
  assert.equal(current.closed, true);
  assert.equal(h.timers.size, 0);
  h.changeTail(); h.family = 'SimSun, serif'; h.burst(400);
  assert.equal(h.workers.length, 2);
  h.plugin.destroy();
});
