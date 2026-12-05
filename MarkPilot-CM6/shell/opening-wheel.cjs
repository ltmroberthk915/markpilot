'use strict';
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { randomUUID } = require('node:crypto');
const channel = 'mp:opening-editor-paint';
const editor = path.resolve(__dirname, '../renderer/index.html').toLowerCase();

function isEditor(url) {
  try { return path.resolve(fileURLToPath(url)).toLowerCase() === editor; }
  catch { return false; }
}

function attach(window) {
  let native;
  try { native = require('./native/opening-wheel.node'); } catch { return; }
  if (typeof native.qualifyWorkerDirectory === 'function')
    require('./native-worker-lease').setWorkerDirectoryQualifier(native.qualifyWorkerDirectory);
  const contents = window.webContents;
  let active;

  function close(state, result, cause) {
    if (active !== state) return;
    clearTimeout(state.timer);
    active = undefined;
    if (!contents.isDestroyed()) {
      try { contents.send(channel, state.token, 'done', state.sequence); } catch {}
    }
    if (state.audit) {
      const record = {pid: process.pid, requestedPaint: !!state.paint, result,
        evidence: state.paint || {name: cause}, acknowledgments: state.history, cause};
      try {
        require('node:fs').writeFileSync(path.join(state.audit, process.pid+'-'+state.token+'.json'),
          JSON.stringify(record, null, 2), {flag:'wx'});
      } catch {}
    }
  }

  function cancel(cause) {
    if (active) close(active, native.cancel(active.gate), cause);
  }

  function next(state, cause) {
    if (active !== state) return;
    clearTimeout(state.timer);
    if (contents.isDestroyed() || !isEditor(contents.getURL())) { cancel('document-exit'); return; }
    const result = native.step(state.gate, state.budget);
    if (state.audit) state.history.push({signal: cause, ms: performance.now()-state.start,
      held:result.held, sent:result.delivered, reason:result.reason});
    if (result.reason !== 0) { close(state, result, cause); return; }
    const seq = ++state.sequence;
    // A boundary may produce no scroll event. The preload also acknowledges a pair
    // of animation frames. This last resort only runs after a real contentful paint.
    state.timer = setTimeout(() => {
      if (active === state && state.sequence === seq) next(state, 'receipt-timeout');
    }, 200);
    try { contents.send(channel, state.token, 'await', seq); } catch { cancel('send-failed'); }
  }

  contents.on('did-start-navigation', (_event, arg, same, main) => {
    const info = arg && typeof arg === 'object' ? arg : {url:arg,isSameDocument:same,isMainFrame:main};
    if (!info.isMainFrame || info.isSameDocument || info.isInPlace) return;
    cancel('navigation');
    if (!isEditor(info.url)) return;
    let gate;
    try { gate = native.arm(window.getNativeWindowHandle()); } catch { return; }
    active = {gate, token:randomUUID(), sequence:0, budget:1, start:performance.now(), history:[],
      audit:process.env.MARKPILOT_OPENING_PROBE, paint:null};
  });
  contents.on('dom-ready', () => {
    if (active && isEditor(contents.getURL())) contents.send(channel,active.token,'observe',0);
  });
  contents.ipc.on(channel,(event,token,kind,sequence,evidence) => {
    const state = active;
    if (!state || token !== state.token || event.senderFrame !== contents.mainFrame || !isEditor(contents.getURL())) return;
    if (kind === 'paint' && !state.paint && sequence === 0) {
      if (!evidence || evidence.name !== 'first-contentful-paint') return;
      state.paint = {name:evidence.name,timing:evidence.timing,observedAt:evidence.observedAt};
      next(state, 'first-contentful-paint');
    } else if (kind === 'ack' && state.paint && sequence === state.sequence && sequence > 0) {
      state.budget = evidence?.kind === 'scroll' && evidence.safePair === true ? 2 : 1;
      next(state, evidence?.kind === 'scroll' ? 'presented-scroll' : 'animation-frames');
    }
  });
  contents.on('render-process-gone', () => cancel('renderer-exit'));
  window.once('closed', () => cancel('closed'));
}

module.exports = {attach};
