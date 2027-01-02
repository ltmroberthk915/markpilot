import { tagGutter } from './block-math-fit.js';

// Exported HTML is script-free. Store the natural width in em, then let each
// print column, page or browser window supply its own available inline size.
export const blockMathOutputCss = `
.mp-math-block[data-mp-fit] { position:relative; container-type:inline-size; break-inside:avoid; overflow:visible !important; }
.mp-math-block[data-mp-fit] > .katex-display {
  margin:0 auto; width:max-content; font-size:min(1em, calc(98cqi / var(--mp-equation-width)));
}
.mp-math-block[data-mp-fit] .katex:has(> .katex-html > .katex-tag) { position:static; }
.mp-math-block[data-mp-fit] .katex-html:has(> .katex-tag) { position:static; padding-inline:var(--mp-tag-space); }
`;

export async function createOutputMeasure(markdown) {
  if (!markdown.includes('$$') || typeof document === 'undefined' || !document.body) return;
  if (document.fonts?.[Symbol.iterator]) {
    await Promise.allSettled([...document.fonts].filter(face => /^KaTeX/.test(face.family)).map(face => face.load()));
  }
  const cache = new Map();
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-100000px;top:0;visibility:hidden;pointer-events:none;'
    + 'width:max-content;font-size:32px;line-height:normal;letter-spacing:normal;';
  return html => {
    if (cache.has(html)) return cache.get(html);
    // Only KaTeX's trusted renderer output is measured, never source Markdown.
    host.innerHTML = html;
    const display = host.querySelector('.katex-display');
    if (!display) return '';
    document.body.appendChild(host);
    try {
      const side = tagGutter(display);
      const width = (display.getBoundingClientRect().width + 2 * side) / parseFloat(getComputedStyle(display).fontSize);
      if (!(width > 0 && Number.isFinite(width))) return '';
      const padding = side ? side / parseFloat(getComputedStyle(display.querySelector('.katex-html')).fontSize) : 0;
      const attrs = ' data-mp-fit="1" style="--mp-equation-width:' + width.toFixed(5)
        + (padding ? ';--mp-tag-space:' + padding.toFixed(5) + 'em' : '') + '"';
      if (cache.size < 128) cache.set(html, attrs);
      return attrs;
    } finally { host.remove(); }
  };
}
