import { regionsBetween } from './region-index.js';

// Windows shares the renderer's native font match cache with its dedicated
// workers. Resolve upcoming plain-text symbols there, leaving the actual DOM,
// font selection, and measurement of table cells to the browser.
const lookahead = 4096;
const maxLines = 12;
const maxSymbols = 6;
const burstGapMs = 95;

function firstEndingAfter(ranges, position) {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].to <= position) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function inside(ranges, position) {
  const span = ranges[firstEndingAfter(ranges, position)];
  return !!span && span.from <= position;
}

export function upcomingTextSymbols(doc, edge, index, code) {
  if (edge >= doc.length || doc.sliceString(edge, edge + 1) !== '\n') return [];
  const start = edge + 1, end = Math.min(doc.length, start + lookahead);
  const near = Math.max(0, edge - lookahead / 2);
  const tables = regionsBetween(index, near, end, 'table');
  if (!tables.length) return [];
  const math = regionsBetween(index, near, end, 'math');
  if (!tables.some(table => math.some(span => span.from < table.to && span.to > table.from))) return [];
  // Source starts are sorted, but nested math spans can end before their parent.
  // Positions encountered below only advance, so keep the outermost active end.
  let mathIndex = 0, mathEnd = -1;
  const symbols = new Set();
  // The slice is bounded even when the next source line is several MB long.
  const text = doc.sliceString(start, end);
  let offset = 0;
  for (let line = 0; line < maxLines && offset < text.length; line++) {
    const nl = text.indexOf('\n', offset);
    if (nl < 0 && end < doc.length) break;
    const stop = nl < 0 ? text.length : nl;
    const source = text.slice(offset, stop), from = start + offset;
    offset = stop + 1;
    if (source.length > lookahead / 2 || source.includes('`') || inside(code, from)) continue;
    for (const hit of source.matchAll(/\p{Symbol}/gu)) {
      const char = hit[0], cp = char.codePointAt(0), pos = from + hit.index;
      while (mathIndex < math.length && math[mathIndex].from <= pos) {
        mathEnd = Math.max(mathEnd, math[mathIndex++].to);
      }
      if (cp < 128 || symbols.has(char) || /\p{Emoji_Presentation}/u.test(char) ||
          pos < mathEnd || inside(code, pos)) continue;
      const next = source.codePointAt(hit.index + char.length);
      if (next === 0xfe0e || next === 0xfe0f || next === 0x200d ||
          source.charCodeAt(hit.index - 1) === 0x200d || (next >= 0x1f3fb && next <= 0x1f3ff)) continue;
      symbols.add(char);
      if (symbols.size === maxSymbols) return [...symbols];
    }
  }
  return [...symbols];
}

export function scrollFontPreparation(ViewPlugin, { regionIndexField, markdownContext, cellComposing }) {
  if (!/^Win/.test(globalThis.navigator?.platform || '') || typeof Worker === 'undefined' ||
      typeof OffscreenCanvas === 'undefined') return [];
  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.lastStamp = -Infinity;
      this.edges = new WeakMap();
      this.used = new Set();
      this.onWheel = event => {
        const sc = view.scrollDOM;
        if (view.state.doc.length <= 50000 || !event.isTrusted || !sc.contains(event.target) ||
            event.deltaMode !== 0 || event.deltaY <= 0 || event.deltaX || event.buttons ||
            event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.defaultPrevented ||
            view.compositionStarted || cellComposing()) {
          this.lastStamp = -Infinity;
          this.pending = null;
          return;
        }
        const top = sc.scrollTop;
        const gap = event.timeStamp - this.lastStamp;
        if (gap < 0 || gap > burstGapMs) this.budget = maxSymbols;
        this.pending = gap >= 0 && gap <= burstGapMs
          ? { doc: view.state.doc, event, before: this.lastTop, at: view.win.performance.now() } : null;
        this.lastStamp = event.timeStamp;
        this.lastTop = top;
        if (this.pending && top > this.pending.before) queueMicrotask(() => this.prepare());
      };
      this.onScroll = event => { if (event.isTrusted && event.target === view.scrollDOM) this.prepare(); };
      view.scrollDOM.addEventListener('wheel', this.onWheel, { passive: true, capture: true });
      view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
    }
    prepare() {
      const { view, pending } = this;
      if (!pending) return;
      if (this.disabled || !this.budget || pending.event.defaultPrevented || view.destroyed ||
          view.state.doc !== pending.doc || view.win.performance.now() - pending.at > burstGapMs ||
          view.compositionStarted || view.composing || cellComposing()) { this.pending = null; return; }
      if (view.scrollDOM.scrollTop <= pending.before) return;
      this.pending = null;
      const { state } = view, edge = view.viewport.to;
      if (edge === this.edges.get(state.doc)) return;
      this.edges.set(state.doc, edge);
      const chars = upcomingTextSymbols(state.doc, edge, state.field(regionIndexField), state.field(markdownContext).blocks);
      if (!chars.length) return;
      const style = view.win.getComputedStyle(view.contentDOM);
      const font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(' ');
      const lang = view.contentDOM.closest('[lang]')?.lang || view.dom.ownerDocument.documentElement.lang || view.win.navigator.language;
      const key = font + '\n' + lang + '\n' + style.direction;
      if (this.fontKey !== key) { this.fontKey = key; this.used.clear(); }
      const missing = chars.filter(char => !this.used.has(char)).slice(0, this.budget);
      if (!missing.length) return;
      try {
        if (!this.worker) {
          const worker = this.worker = new view.win.Worker(new URL('cm6/scroll-font-worker.js', view.win.location.href));
          worker.onerror = () => { if (this.worker === worker) { this.disabled = true; this.closeWorker(); } };
        }
        this.worker.postMessage({ font, lang, direction: style.direction, symbols: missing });
        this.budget -= missing.length;
        for (const char of missing) this.used.add(char);
        while (this.used.size > 64) this.used.delete(this.used.values().next().value);
        view.win.clearTimeout(this.idleTimer);
        this.idleTimer = view.win.setTimeout(() => this.closeWorker(), 1500);
      } catch { this.disabled = true; this.closeWorker(); }
    }
    closeWorker() {
      this.view.win.clearTimeout(this.idleTimer);
      this.worker?.terminate();
      this.worker = null;
    }
    update(update) {
      if (this.pending && update.docChanged) this.pending = null;
    }
    destroy() {
      this.pending = null;
      const sc = this.view.scrollDOM;
      sc.removeEventListener('wheel', this.onWheel, true);
      sc.removeEventListener('scroll', this.onScroll);
      this.closeWorker();
    }
  });
}
