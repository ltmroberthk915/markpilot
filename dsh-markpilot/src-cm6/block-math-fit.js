// Keep the KaTeX DOM and all source offsets intact. All measurements for the
// reading surface are in viewport CSS pixels, including the editor's zoom.
export function fitRatio(width, natural, main, scripts, force) {
  if (!(width > 0 && natural > width && main > 0)) return 1;
  const fit = Math.max(1, width - 4) / natural;
  if (force) return fit;
  let floor = 17 / main;
  for (const size of scripts) {
    if (size > 0 && size < main * .86)
      floor = Math.max(floor, (size < main * .6 ? 9 : 12) / size);
  }
  return Math.min(1, Math.max(floor, fit));
}

// An equation number is absolutely positioned by KaTeX. Give it equal room
// on both sides to keep the unnumbered part centered.
export function tagGutter(display, zoom = 1) {
  const html = display.querySelector('.katex-html');
  const tag = html?.querySelector(':scope > .katex-tag');
  return tag ? tag.getBoundingClientRect().width + parseFloat(getComputedStyle(tag).fontSize) * .6 * zoom : 0;
}

export function createBlockMathFit(scrollbarHit, zoomOf, always) {
  const active = new Map(), pending = new Set();
  let frame = 0, printing = false, temporary = null;
  const queue = entry => {
    pending.add(entry);
    if (!frame) frame = requestAnimationFrame(flush);
  };
  const refresh = () => active.forEach(queue);
  const observer = new ResizeObserver(records => {
    for (const { target, contentRect } of records) {
      const entry = active.get(target);
      if (entry && entry.width !== contentRect.width) {
        entry.width = contentRect.width;
        queue(entry);
      }
    }
  });
  document.fonts?.addEventListener('loadingdone', refresh);
  const print = value => {
    if (printing === value) return;
    active.forEach(entry => {
      if (value) entry.beforePrint = entry.port.scrollLeft;
      else { entry.restore = entry.beforePrint; entry.beforePrint = null; }
    });
    printing = value;
    refresh();
    if (frame) { cancelAnimationFrame(frame); flush(); }
  };
  window.addEventListener('beforeprint', () => print(true));
  window.addEventListener('afterprint', () => print(false));

  function measure(entry) {
    const { display, port, scale } = entry;
    const zoom = zoomOf(port);
    const width = port.getBoundingClientRect().width;
    const gutter = tagGutter(display, zoom);
    const html = display.querySelector('.katex-html');
    const padding = gutter ? parseFloat(getComputedStyle(html).paddingLeft) * zoom : 0;
    const natural = (display.getBoundingClientRect().width + 2 * (gutter - padding)) / scale;
    const font = el => parseFloat(getComputedStyle(el).fontSize) * zoom / scale;
    const main = font(display.querySelector('.katex') || display);
    const force = always || printing || temporary === entry;
    const scripts = [];
    if (!force && natural > width) {
      for (const el of display.querySelectorAll('.katex-sizing, .sizing')) scripts.push(font(el));
    }
    return { entry, scale: fitRatio(width, natural, main, scripts, force),
      side: gutter ? gutter / scale / font(html) : 0, force };
  }

  function flush() {
    frame = 0;
    const jobs = [];
    for (const entry of pending) {
      if (entry.port.isConnected && !entry.lease?.disposed) jobs.push(measure(entry));
    }
    pending.clear();
    const views = new Set();
    for (const {entry, scale, side} of jobs) {
      const { display } = entry;
      if (entry.scale !== scale) {
        display.style.fontSize = scale === 1 ? '' : scale * 100 + '%';
        entry.scale = scale;
      }
      if (side) display.querySelector('.katex-html').style.paddingInline = side + 'em';
    }
    // Rounding of many sub-pixel KaTeX boxes accumulates, especially when
    // growing a column that previously showed a very small equation.
    const corrections = [];
    for (const { entry, force } of jobs) {
      if (!force) continue;
      const { clientWidth, scrollWidth } = entry.port;
      if (clientWidth && scrollWidth > clientWidth)
        corrections.push([entry, Math.max(1, clientWidth - 2) / scrollWidth]);
    }
    for (const [entry, ratio] of corrections) {
      entry.scale *= ratio;
      entry.display.style.fontSize = entry.scale * 100 + '%';
    }
    for (const { entry, force } of jobs) {
      const { port, box } = entry;
      const overflow = !force && port.scrollWidth > port.clientWidth;
      box.classList.toggle('is-wide', overflow);
      if (!overflow) port.scrollLeft = 0;
      else if (entry.restore != null) port.scrollLeft = entry.restore;
      entry.restore = null;
      entry.edges();
      if (temporary !== entry && !printing) entry.remember();
      views.add(entry.view);
    }
    for (const view of views) {
      if (view.viewState?.mustMeasureContent === false) view.viewState.mustMeasureContent = true;
      view.requestMeasure();
    }
  }

  // Restore only after the outside click has reached its original target.
  // This also covers a click in the surrounding DSH workbench.
  function dismiss() {
    const old = temporary;
    if (!old) return;
    temporary = null;
    old.outside.abort();
    old.restore = old.saved;
    if (active.has(old.port)) queue(old);
  }
  function preview(entry) {
    dismiss();
    temporary = entry;
    entry.saved = entry.port.scrollLeft;
    entry.outside = new AbortController();
    const options = { capture: true, signal: entry.outside.signal };
    const close = event => {
      if (event.target?.closest?.('.mp-math-more') || entry.box.contains(event.target)) return;
      dismiss();
    };
    document.addEventListener('click', close, options);
    try { if (window.parent !== window) window.parent.document.addEventListener('click', close, options); } catch { /* cross-origin */ }
    queue(entry);
  }

  function mount(host, view, lease, remember) {
    const display = host.querySelector('.katex-display');
    if (!display) return;
    const box = document.createElement('span'), port = document.createElement('span');
    box.className = 'mp-math-fit';
    port.className = 'mp-math-scroll';
    host.append(box);
    box.append(port);
    port.append(display);
    const entry = { port, box, display, view, lease, remember, scale: 1 };
    const buttons = ['left', 'right'].map(side => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mp-math-more is-' + side;
      button.title = '临时显示完整公式，点击其他位置恢复';
      button.setAttribute('aria-label', button.title);
      button.hidden = true;
      button.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      });
      button.addEventListener('mousedown', event => { event.preventDefault(); event.stopPropagation(); });
      button.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation(); preview(entry);
      });
      box.append(button);
      return button;
    });
    entry.edges = () => {
      const wide = box.classList.contains('is-wide');
      buttons[0].hidden = !wide || port.scrollLeft <= .5;
      buttons[1].hidden = !wide || port.scrollWidth - port.clientWidth - port.scrollLeft <= .5;
    };
    port.addEventListener('mousedown', event => {
      if (scrollbarHit(port, event)) event.stopPropagation();
    });
    port.addEventListener('scroll', entry.edges, {passive:true});
    active.set(port, entry);
    observer.observe(port);
    queue(entry);
    const dispose = () => {
      active.delete(port); pending.delete(entry); observer.unobserve(port);
      if (temporary === entry) dismiss();
    };
    lease.cleanup(dispose);
    return true;
  }
  return {
    mount,
    controlHit(event) {
      return !!event.target.closest?.('.mp-math-more') ||
        (active.has(event.target) && scrollbarHit(event.target, event));
    },
    update(force) {
      if (always !== force) { dismiss(); always = force; }
      refresh();
    },
  };
}
