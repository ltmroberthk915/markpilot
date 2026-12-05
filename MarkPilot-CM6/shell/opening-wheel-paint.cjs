'use strict';
module.exports = function observeEditorPaint(ipcRenderer) {
  const channel = 'mp:opening-editor-paint';
  let active;

  function stop() {
    if (!active) return;
    active.observer?.disconnect();
    cancelAnimationFrame(active.frame);
    window.removeEventListener('wheel', active.wheel, true);
    window.removeEventListener('scroll', active.scroll, true);
    active = undefined;
  }

  ipcRenderer.on(channel, (_event,token,kind,sequence) => {
    if (kind === 'observe') {
      stop();
      const state = {token, frame:0, wheels:0, scrolls:0, oldWheels:0, oldScrolls:0,
        lastSequence:0, safePair:false, painted:false, wake:null};
      active = state;
      state.wheel = event => {
        if (!event.isTrusted) return;
        ++state.wheels;
        if (state.wheels === 1 && event.deltaMode === 0 && event.deltaX === 0 && event.deltaY &&
            !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
          const line = event.target?.closest?.('.cm-line');
          const editor = line?.closest?.('#editor .cm-scroller');
          if (editor && line.parentElement?.classList.contains('cm-content') &&
              !event.target?.closest?.('textarea,input,select,[contenteditable="false"]')) {
            const unit = Math.abs(event.deltaY) / Math.min(1,window.devicePixelRatio || 1);
            state.safePair = 2 * unit < editor.clientHeight * 0.95;
          }
        }
        state.wake?.();
      };
      state.scroll = event => { if (event.isTrusted) { ++state.scrolls; state.wake?.(); } };
      function publish(entry) {
        if (active !== state || state.painted || entry?.name !== 'first-contentful-paint') return false;
        state.painted = true;
        state.observer?.disconnect();
        window.addEventListener('wheel', state.wheel, {capture:true,passive:true});
        window.addEventListener('scroll', state.scroll, {capture:true,passive:true});
        const evidence = {name:entry.name,timing:entry.startTime,observedAt:performance.now()};
        ipcRenderer.send(channel,token,'paint',0,evidence);
        return true;
      }
      if (publish(performance.getEntriesByName('first-contentful-paint','paint')[0])) return;
      state.observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) if (publish(entry)) break;
      });
      state.observer.observe({type:'paint',buffered:true});
      return;
    }
    const state = active;
    if (!state || state.token !== token) return;
    if (kind === 'done') { stop(); return; }
    if (kind !== 'await' || !state.painted || !Number.isSafeInteger(sequence) || sequence <= state.lastSequence) return;
    state.lastSequence = sequence;
    cancelAnimationFrame(state.frame);
    let frames = 0;
    let done = false;
    function acknowledge(kind) {
      if (done || active !== state || state.lastSequence !== sequence) return;
      done = true;
      state.wake = null;
      cancelAnimationFrame(state.frame);
      state.oldWheels = state.wheels;
      state.oldScrolls = state.scrolls;
      ipcRenderer.send(channel,token,'ack',sequence,{kind,safePair:state.safePair});
    }
    state.wake = () => {
      if (state.wheels > state.oldWheels && state.scrolls > state.oldScrolls) acknowledge('scroll');
    };
    state.wake();
    if (done) return;
    function check() {
      if (active !== state || state.lastSequence !== sequence) return;
      if (++frames >= 2) {
        acknowledge('frames');
      } else {
        state.frame = requestAnimationFrame(check);
      }
    }
    state.frame = requestAnimationFrame(check);
  });
};
