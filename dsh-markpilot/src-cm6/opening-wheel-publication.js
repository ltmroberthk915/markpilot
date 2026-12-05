// A finished syntax tree can redraw the first viewport and selection. If a normal
// opening wheel is already in flight, give its first moved frame a turn to paint.
export function openingWheelPublication(view) {
  const target = view.scrollDOM, win = view.win;
  if (!target?.addEventListener || !win?.requestAnimationFrame) return null;
  let first = null, job = null, frame = 0, task = 0, deadline = 0;
  let presented = false;
  function wheel(event) {
    if (first || !event.isTrusted || event.defaultPrevented || event.deltaMode !== 0 ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.buttons || event.deltaX || !event.deltaY) return;
    const top = target.scrollTop, dir = Math.sign(event.deltaY);
    if (dir < 0 ? top <= 0 : top + target.clientHeight >= target.scrollHeight) return;
    for (let el = event.target; el && el !== target; el = el.parentElement) {
      if (el.nodeType === 1 && /^(auto|scroll|overlay)$/.test(win.getComputedStyle(el).overflowY) &&
          el.scrollHeight > el.clientHeight) return;
    }
    first = {at:win.performance.now(), top, dir, event};
    target.addEventListener('scroll', scroll, {passive:true});
  }
  function cancel() {
    target.removeEventListener('wheel', wheel, true);
    target.removeEventListener('scroll', scroll);
    if (frame) win.cancelAnimationFrame(frame);
    win.clearTimeout(task); win.clearTimeout(deadline);
    frame = task = deadline = 0; first = job = null;
  }
  function flush() {
    const apply = job;
    cancel();
    apply?.();
  }
  function scroll(event) {
    if (!first || presented || frame || task || event && (event.target !== target || !event.isTrusted) ||
        (target.scrollTop-first.top)*first.dir <= 0) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      task = win.setTimeout(() => {
        task = 0; presented = true;
        if (job) flush();
      }, 0);
    });
  }
  target.addEventListener('wheel', wheel, {capture:true, passive:true});
  return {cancel, flush, publish(apply) {
    job = apply;
    target.removeEventListener('wheel', wheel, true);
    const remaining = first && !presented && !first.event.defaultPrevented ? 160-(win.performance.now()-first.at) : 0;
    if (remaining <= 0) { flush(); return; }
    deadline = win.setTimeout(flush, remaining);
    scroll();
  }};
}
