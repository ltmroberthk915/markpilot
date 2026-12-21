// One pipeline for the live preview, Markdown fragments and static exports.
// Mermaid's registry/configuration is global. Call only from the serial queue.
const font = '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif';
const colors = {
  dark: { bg: '#1c1e23', node: '#23262d', stroke: '#656c77', label: '#f1f3f6', line: '#b2bbc9', group: '#2e323a' },
  light: { bg: '#ffffff', node: '#fafbfe', stroke: '#8590a3', label: '#192536', line: '#526379', group: '#eef2f7' },
};

export function diagramTheme(root) {
  // Reading palettes can override the normal interface independently.
  const value = getComputedStyle(root).getPropertyValue('--mp-bg').trim();
  const rgb = /^#([\da-f]{6})$/i.exec(value)?.[1]?.match(/../g)?.map(n => parseInt(n, 16)) ||
    /^rgba?\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/i.exec(value)?.slice(1).map(Number);
  if (rgb) return rgb[0] * .213 + rgb[1] * .715 + rgb[2] * .072 < 140 ? 'dark' : 'default';
  return (root.dataset.mode ? root.dataset.mode === 'dark' : root.dataset.mpDark === '1') ? 'dark' : 'default';
}

export function flowLayout({ diagramType, config = {} }) {
  if (!/^flowchart(?:-v2|-elk)?$/.test(diagramType)) return null;
  if (diagramType === 'flowchart-elk' || config.flowchart?.defaultRenderer === 'elk') return 'elk';
  if (config.layout) return config.layout;
  if (/^dagre(?:-wrapper|-d3)?$/.test(config.flowchart?.defaultRenderer)) return 'dagre';
  return 'elk';
}

export function diagramConfig(theme, bodyFont, layout) {
  const base = { startOnLoad: false, securityLevel: 'strict', theme, fontFamily: bodyFont,
    flowchart: { useMaxWidth: true }, sequence: { useMaxWidth: true }, gantt: { useMaxWidth: true } };
  if (!layout) return base;
  const dark = theme === 'dark', c = colors[dark ? 'dark' : 'light'];
  return { ...base, layout, fontFamily: font, theme: 'base',
    flowchart: { useMaxWidth: true, diagramPadding: 16, padding: 16,
      ...(layout === 'elk' ? { curve: 'linear' } : {}) },
    elk: { mergeEdges: false, nodePlacementStrategy: 'BRANDES_KOEPF' },
    themeVariables: {
      darkMode: dark, fontFamily: font, fontSize: '16px', background: c.bg,
      primaryColor: c.node, primaryTextColor: c.label, primaryBorderColor: c.stroke,
      mainBkg: c.node, nodeBorder: c.stroke, textColor: c.label, nodeTextColor: c.label,
      clusterBkg: c.group, clusterBorder: c.stroke, titleColor: c.label,
      lineColor: c.line, defaultLinkColor: c.line, arrowheadColor: c.line,
      edgeLabelBackground: c.bg, edgeLabelColor: c.label,
    },
    // These rules go inside the SVG. Measure with the same typography used
    // after serialization (including foreignObject paragraphs).
    themeCSS: '.nodeLabel,.edgeLabel,.cluster-label,.label,.label p { font-family:' + font +
      ';font-size:16px;line-height:1.35;letter-spacing:normal;margin:0;-webkit-text-stroke:0; }' +
      '.nodeLabel,.cluster-label { font-weight:600; }' +
      '.flowchart-link { stroke-width:1.45px;stroke-linejoin:round;stroke-linecap:round; }',
  };
}

let registration;
function loadElk(mk, url) {
  if (!registration) {
    registration = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => {
        try {
          const loaders = window.mpMermaidELK?.default;
          if (!loaders?.some(l => l.name === 'elk')) throw new Error('缺少 ELK 布局');
          mk.registerLayoutLoaders(loaders);
          resolve();
        } catch (err) { reject(err); }
      };
      script.onerror = () => reject(new Error('无法加载内置 ELK 布局'));
      document.head.appendChild(script);
    }).catch(err => { registration = null; throw err; });
  }
  return registration;
}

function luminance(rgb) {
  const channels = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(rgb);
  if (!channels) return null;
  const [r, g, b] = channels.slice(1).map(n => {
    const v = n / 255;
    return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
  });
  return r * .2126 + g * .7152 + b * .0722;
}

// A classDef or style may set a fill without a text color. Resolve the actual
// cascade once in the offscreen holder, then serialize the fix for print too.
export function readableInk(fill, ink) {
  const a = luminance(fill), b = luminance(ink);
  if (a == null || b == null || (Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 4.5) return null;
  return a > .179 ? '#000' : '#fff';
}

function finishFlow(svg, layout, holder, theme) {
  const tpl = document.createElement('template');
  tpl.innerHTML = svg;
  const root = tpl.content.querySelector('svg');
  if (!root) throw new Error('流程图渲染失败');
  root.dataset.mpLayout = layout;
  root.dataset.mpTheme = theme === 'dark' ? 'dark' : 'light';
  holder.replaceChildren(root);
  const corrections = [];
  for (const node of root.querySelectorAll('g.node')) {
    // Stadiums and some compound shapes put label-container on a <g>.
    // Its inherited fill is the text color, not the painted path's fill.
    const shape = node.querySelector('rect.label-container, circle.label-container, ellipse.label-container, polygon.label-container, path.label-container, g.label-container :is(path, rect, polygon, ellipse, circle)');
    const label = node.querySelector('.nodeLabel p, text.nodeLabel, .label text');
    if (!shape || !label || node.querySelector('.label[style*="color:"],.nodeLabel[style*="color:"]')) continue;
    const prop = label.namespaceURI === root.namespaceURI ? 'fill' : 'color';
    const ink = readableInk(getComputedStyle(shape).fill, getComputedStyle(label)[prop]);
    if (ink) corrections.push({ label, prop, ink });
  }
  for (const { label, prop, ink } of corrections) label.style.setProperty(prop, ink, 'important');
  for (const rect of root.querySelectorAll('g.node > rect')) {
    if (Number(rect.getAttribute('rx')) || Number(rect.getAttribute('ry'))) continue;
    rect.setAttribute('rx', '12');
    rect.setAttribute('ry', '12');
  }
  // Preserve special terminators (circles, crosses) and user link colors.
  for (const marker of root.querySelectorAll('marker[id$="pointEnd"],marker[id$="pointStart"]')) {
    const path = marker.querySelector('path');
    if (!path) continue;
    path.setAttribute('d', marker.id.endsWith('pointEnd') ? 'M1 1 L9 5 L1 9' : 'M9 1 L1 5 L9 9');
    path.style.fill = 'none';
    path.style.strokeWidth = '1.6';
    path.style.strokeLinejoin = path.style.strokeLinecap = 'round';
  }
  return root.outerHTML;
}

export async function renderDiagram(mk, job, bodyFont, elkUrl) {
  const { src, theme, holder, id } = job;
  mk.initialize(diagramConfig(theme, bodyFont));
  // Parse first. Syntax errors must never be retried as layout errors.
  const parsed = await mk.parse(src);
  const layout = flowLayout(parsed);
  if (!layout) return mk.render(id, src, holder);
  async function draw(engine) {
    mk.initialize(diagramConfig(theme, bodyFont, engine));
    const { svg } = await mk.render(id, src, holder);
    return { svg: finishFlow(svg, engine, holder, theme) };
  }
  if (!layout.startsWith('elk')) return draw(layout);
  try {
    await loadElk(mk, elkUrl);
    return await draw(layout);
  } catch (err) {
    // Only unqualified diagrams can be retried with a different engine.
    if (parsed.config?.layout || parsed.config?.flowchart?.defaultRenderer === 'elk' ||
        parsed.diagramType === 'flowchart-elk') throw err;
    holder.replaceChildren();
    const fallback = await draw('dagre');
    return { ...fallback, fallback: true };
  }
}
