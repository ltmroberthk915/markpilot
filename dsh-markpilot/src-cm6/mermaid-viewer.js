// The viewer owns a separate SVG tree. IDs, styles, pan/zoom and controls
// never enter the document, the preview cache or the exported markup.
export function mountDiagramViewer(box, view) {
  const expand = document.createElement('button');
  expand.type = 'button';
  expand.className = 'mp-diagram-expand';
  expand.title = '放大查看图表';
  expand.setAttribute('aria-label', expand.title);
  expand.setAttribute('aria-haspopup', 'dialog');
  let viewer;
  for (const type of ['pointerdown', 'mousedown', 'mouseup', 'keydown', 'keyup']) {
    expand.addEventListener(type, e => {
      e.stopPropagation();
      if (type === 'mousedown') e.preventDefault();
    });
  }
  expand.onclick = e => {
    e.stopPropagation();
    if (!viewer) viewer = openViewer(box.querySelector(':scope > svg'), () => {
      viewer = null;
      if (box.isConnected && !view.hasFocus) view.contentDOM.focus({ preventScroll: true });
    });
  };
  return {
    paint(svg) {
      const tpl = document.createElement('template');
      tpl.innerHTML = svg;
      const root = tpl.content.querySelector('svg');
      if (!root) return;
      box.replaceChildren(root, expand);
      viewer?.update(root);
    },
    dispose() { viewer?.dispose(); },
  };
}

function openViewer(source, restore) {
  if (!source) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'mp-diagram-dialog';
  dialog.setAttribute('aria-label', '查看图表');
  dialog.innerHTML = '<div class="mp-diagram-tools">' +
    '<button data-action="out" aria-label="缩小" title="缩小 (−)">−</button>' +
    '<output aria-live="polite"></output>' +
    '<button data-action="in" aria-label="放大" title="放大 (+)">+</button>' +
    '<button data-action="actual" title="原始大小 (1)">100%</button>' +
    '<button data-action="fit" title="适应窗口 (0)">适应窗口</button>' +
    '<button data-action="close" aria-label="关闭" title="关闭 (Esc)">×</button></div>' +
    '<div class="mp-diagram-stage" tabindex="0" aria-label="滚轮缩放，拖动或使用方向键平移"><div></div></div>';
  const stage = dialog.lastElementChild, canvas = stage.firstElementChild;
  const tree = canvas.attachShadow({ mode: 'open' });
  const output = dialog.querySelector('output');
  let width, height, scale = 1, fitting = true, x = 0, y = 0, drag;
  const fit = () => Math.min((stage.clientWidth - 32) / width, (stage.clientHeight - 32) / height, 2);
  const clamp = (v, max) => Math.max(-max, Math.min(max, v));
  function draw() {
    if (fitting) { scale = Math.max(.001, fit()); x = y = 0; }
    x = clamp(x, Math.max(0, (width * scale - stage.clientWidth) / 2 + 16));
    y = clamp(y, Math.max(0, (height * scale - stage.clientHeight) / 2 + 16));
    canvas.style.transform = 'translate(' + x + 'px,' + y + 'px) translate(-50%,-50%) scale(' + scale + ')';
    output.value = Math.round(scale * 100) + '%';
    stage.classList.toggle('pannable', scale > fit());
  }
  function zoom(next, dx = 0, dy = 0) {
    fitting = false;
    next = Math.max(.001, Math.min(.1, fit()), Math.min(next, 8));
    x = dx + (x - dx) * next / scale;
    y = dy + (y - dy) * next / scale;
    scale = next;
    draw();
  }
  function update(el) {
    const copy = el.cloneNode(true);
    const vb = el.viewBox.baseVal;
    width = vb.width || el.clientWidth || 1;
    height = vb.height || el.clientHeight || 1;
    Object.assign(copy.style, { display: 'block', maxWidth: 'none', width: width + 'px', height: height + 'px' });
    copy.querySelectorAll('a').forEach(a => {
      a.removeAttribute('href'); a.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
    });
    tree.replaceChildren(copy);
    draw();
  }
  let closed = false;
  function close(focus) {
    if (closed) return;
    closed = true;
    observer.disconnect();
    dialog.close();
    dialog.remove();
    if (focus) restore();
  }
  function action(id) {
    if (id === 'close') close(true);
    if (id === 'in') zoom(scale * 1.25);
    if (id === 'out') zoom(scale / 1.25);
    if (id === 'actual') zoom(1);
    if (id === 'fit') { fitting = true; draw(); }
  }
  dialog.onclick = e => action(e.target.dataset.action);
  dialog.oncancel = e => { e.preventDefault(); close(true); };
  dialog.onclose = () => close(true);
  dialog.onkeydown = e => {
    e.stopPropagation();
    const command = ({ '+': 'in', '=': 'in', '-': 'out', '0': 'fit', '1': 'actual', Escape: 'close' })[e.key];
    if (command) { e.preventDefault(); action(command); return; }
    if (!e.key.startsWith('Arrow')) return;
    e.preventDefault();
    x += e.key === 'ArrowLeft' ? 60 : e.key === 'ArrowRight' ? -60 : 0;
    y += e.key === 'ArrowUp' ? 60 : e.key === 'ArrowDown' ? -60 : 0;
    draw();
  };
  stage.addEventListener('wheel', e => {
    e.preventDefault(); e.stopPropagation();
    const rect = stage.getBoundingClientRect();
    zoom(scale * Math.exp(clamp(-e.deltaY * (e.deltaMode ? .04 : .002), .5)),
      e.clientX - rect.left - rect.width / 2, e.clientY - rect.top - rect.height / 2);
  }, { passive: false });
  stage.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    drag = { id: e.pointerId, x: e.clientX - x, y: e.clientY - y };
    stage.setPointerCapture(e.pointerId);
  };
  stage.onpointermove = e => {
    if (drag?.id !== e.pointerId) return;
    x = e.clientX - drag.x; y = e.clientY - drag.y;
    draw();
  };
  stage.onlostpointercapture = () => { drag = null; };
  document.body.appendChild(dialog);
  dialog.showModal();
  stage.focus({ preventScroll: true });
  update(source);
  const observer = new ResizeObserver(draw);
  observer.observe(stage);
  return { update, dispose: () => close(false) };
}
