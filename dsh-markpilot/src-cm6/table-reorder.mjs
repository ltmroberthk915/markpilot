// Source positions are UTF-16 offsets, as in CodeMirror. The renderer supplies
// the real cell ranges; Markdown is never serialized from rendered HTML.
export function planTableMove(lines, axis, from, to, { ranges, prefix }) {
  if (!Array.isArray(lines) || lines.length < 2 || !['row', 'col'].includes(axis)) return null;
  const cellsOf = text => ranges({ from: 0, text });
  const width = cellsOf(lines[0]).length;
  const limit = axis === 'row' ? lines.length : width;
  const first = axis === 'row' ? 2 : 0; // header and alignment rule have fixed positions
  if (![from,to].every(n => Number.isInteger(n) && n >= first && n < limit) || from === to) return null;
  const order = Array.from({ length: limit }, (_, n) => n);
  order.splice(to, 0, order.splice(from, 1)[0]);
  if (axis === 'row') return order.map(index => lines[index]);
  const output = [];
  for (const text of lines) {
    const spans = cellsOf(text);
    if (!spans.length) return null;
    const tokens = spans.map(([a,b]) => text.slice(a,b));
    const moved = order.map(index => tokens[index]);
    // Cells beyond the displayed header remain in their original order. Absent
    // cells stay absent at the end; a moved internal gap needs an empty cell.
    moved.push(...tokens.slice(width));
    while (moved.length && moved[moved.length - 1] === undefined) moved.pop();
    const intended = moved.map(t => t === undefined ? '' : t);
    if (tokens.length === intended.length && tokens.every((t,i) => t === intended[i])) {
      output.push(text);
      continue;
    }
    const lead = text.slice(0,spans[0][0]);
    const tail = text.slice(spans[spans.length-1][1]);
    const content = intended.join('|');
    const candidates = [lead+content+tail];
    // With optional outer pipes an empty first/last cell may be reinterpreted
    // as punctuation. Insert only a necessary exterior pipe; never trim a cell.
    if (!lead.includes('|')) candidates.push(lead+'|'+content+tail);
    if (!tail.includes('|')) candidates.push(lead+content+'|'+tail);
    if (!lead.includes('|') && !tail.includes('|')) candidates.push(lead+'|'+content+'|'+tail);
    const valid = candidates.find(next => {
      if (prefix(next) !== prefix(text)) return false;
      const spans = cellsOf(next);
      return spans.length === intended.length &&
        spans.every(([a,b],i) => next.slice(a,b) === intended[i]);
    });
    if (valid === undefined) return null;
    output.push(valid);
  }
  return output;
}

// `resolve(cell)` verifies a current rendered cell in this view. `begin`
// captures an immutable document/owner ticket, `valid` checks it without
// editing, and `commit` performs the sole source transaction on release.
export function attachTableGrips(view, { resolve, overlayCell, begin, valid, commit }) {
  const doc = view.dom.ownerDocument, win = doc.defaultView;
  const abort = new win.AbortController();
  const opts = { signal: abort.signal };
  let hovered = null, hoverBox = null, drag = null, raf = 0;
  const layer = doc.createElement('div');
  layer.className = 'mp-table-grips';
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:44';
  const handle = (axis,label) => {
    const b = doc.createElement('button');
    b.type = 'button'; b.tabIndex = -1; b.dataset.axis = axis; b.title = label;
    b.setAttribute('aria-label',label); b.textContent = axis === 'row' ? '↕' : '↔';
    b.style.cssText = 'position:absolute;pointer-events:auto;touch-action:none;cursor:grab;width:20px;height:20px;padding:0;line-height:1;background:var(--mp-bg,Canvas);color:var(--mp-fg,CanvasText);border:1px solid var(--mp-border,GrayText);border-radius:4px';
    b.hidden = true; layer.append(b); return b;
  };
  const row = handle('row','拖动整行'), col = handle('col','拖动整列');
  col.style.height='12px';col.style.fontSize='11px';
  const marker = doc.createElement('div');
  marker.style.cssText = 'position:absolute;pointer-events:none;background:Highlight;z-index:3';
  marker.hidden = true; layer.append(marker); doc.body.append(layer);
  const reduced = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const buttonBoxes = new Map();
  let preview = null;
  // The editor's scroll container has its own stacking context. Leave the
  // preview in that scroll space and cut its footprint out of the two grips.
  // CSS clips hit-testing as well as paint, including on translucent cards.
  function updatePreview(card) {
    preview = card;
    if (!hovered || drag) return;
    const rect = card?.getBoundingClientRect();
    for (const [button,box] of buttonBoxes) {
      let clipPath = '';
      if (rect) {
        const l = Math.max(0,rect.left-box.left), r = Math.min(20,rect.right-box.left);
        const t = Math.max(0,rect.top-box.top), b = Math.min(box.height,rect.bottom-box.top);
        if (l < r && t < b) {
          clipPath = `path(evenodd, "M0 0H20V${box.height}H0Z M${l} ${t}H${r}V${b}H${l}Z")`;
        }
      }
      if (box.clipPath !== clipPath) {
        button.style.clipPath = clipPath;
        box.clipPath = clipPath;
      }
    }
  }
  let protectedGrip = null;
  const hide = () => { row.hidden = col.hidden = true; hovered = protectedGrip = null; buttonBoxes.clear(); };
  function clip() {
    const s=view.scrollDOM.getBoundingClientRect();
    return {left:Math.max(0,s.left),top:Math.max(0,s.top),right:Math.min(win.innerWidth,s.right),
      bottom:Math.min(win.innerHeight,s.bottom)};
  }
  function cellAt(el) {
    if (hovered?.isConnected && hovered.contains(el)) return hovered;
    const cell = el?.closest?.('table.mp-row [data-mp-row][data-mp-col][data-mp-from]');
    return cell && view.contentDOM.contains(cell) ? cell : overlayCell?.(el, hovered);
  }
  // The left margin belongs to CodeMirror, outside the row's scroll wrapper.
  // Probe one point across the border at the same height, including on a cold
  // approach. Never enumerate mounted rows or extend a hit target over text.
  const rowRailWidth = 24;
  function cellAtPointer(el,x,y) {
    const direct = cellAt(el);
    if (direct) return direct;
    const tableBar = el?.closest?.('.mp-table-bar');
    if (tableBar && !el.closest('button,[role="button"],input')) {
      const bottom = tableBar.getBoundingClientRect().bottom;
      if (y >= bottom-12 && y <= bottom) {
        const header = cellAt(doc.elementFromPoint(x,bottom+6));
        if (header?.tagName === 'TH' && Math.abs(header.getBoundingClientRect().top-bottom) <= 6) return header;
      }
      return null;
    }
    if (el !== view.contentDOM && el !== view.scrollDOM && el !== view.dom &&
        !el?.matches?.('.mp-table-wrap,table.mp-row,table.mp-row > tbody,table.mp-row tr')) return null;
    const neighbor = cellAt(doc.elementFromPoint(x+rowRailWidth,y));
    if (!neighbor) return null;
    const first = neighbor.closest('tr')?.cells[0];
    if (!first || !first.hasAttribute('data-mp-from')) return null;
    const edge = first.getBoundingClientRect();
    return x >= edge.left-rowRailWidth && x <= edge.left+1 && y >= edge.top && y < edge.bottom ? first : null;
  }
  function show(cell,pointerX,pointerY) {
    if (protectedGrip) {
      const {button,left,top,height} = protectedGrip;
      if (pointerX < left || pointerX > left+20 || pointerY < top || pointerY > top+height) {
        button.style.pointerEvents = 'auto';
        protectedGrip = null;
      }
    }
    if (hovered === cell) return;
    hide();
    if (!cell) return;
    const hit = resolve(cell);
    if (!hit) return;
    hovered = cell;
    const box = cell.getBoundingClientRect();
    hoverBox = box;
    const table = cell.closest('table').getBoundingClientRect();
    const area=clip();
    const header = cell.tagName === 'TH';
    layer.style.zIndex = header ? '49' : '44';
    const place = (button,x,y,height) => {
      const left = Math.max(area.left, Math.min(area.right-20, x));
      let top = Math.max(area.top, Math.min(area.bottom-height, y));
      const under = doc.elementFromPoint?.(left+10,top+height/2);
      const toolbar = under?.closest?.('.mp-table-bar,.mp-toolbar,.mp-menu,[role="dialog"]');
      const headerGrip = button === col && header;
      if (headerGrip) {
        // The capsule may cover the bar's blank lower border. Keep actual
        // toolbar commands available even when just one side of the grip overlaps.
        const bar = view.dom.querySelector('.mp-table-bar');
        if (bar && bar.getBoundingClientRect().bottom > top) {
          for (const action of bar.querySelectorAll('button')) {
            const r = action.getBoundingClientRect();
            if (r.left < left+20 && r.right > left && r.top < top+height && r.bottom > top) {
              top = Math.max(top,bar.getBoundingClientRect().bottom); break;
            }
          }
        }
      }
      if (toolbar && !(headerGrip && toolbar.matches('.mp-table-bar'))) {
        if (button !== col || !toolbar.matches('.mp-table-bar,.mp-toolbar')) return;
        top = Math.max(top, toolbar.getBoundingClientRect().bottom);
        if (top+height > Math.min(area.bottom,box.bottom)) return;
      }
      button.style.left = left+'px'; button.style.top = top+'px';
      buttonBoxes.set(button,{left,top,height});
      const underPointer = !headerGrip && pointerX >= left && pointerX < left+20 && pointerY >= top && pointerY < top+height &&
        (button !== row || pointerX > table.left+1);
      button.style.pointerEvents = underPointer ? 'none' : 'auto';
      if (underPointer) protectedGrip = {button,left,top,height};
      button.hidden = false;
    };
    if (hit.row >= 2) place(row,table.left-20,box.top+box.height/2-10,20);
    place(col,box.left+box.width/2-10,box.top-5,12);
    updatePreview(preview);
  }
  function finish() {
    if (raf) win.cancelAnimationFrame(raf);
    raf = 0; marker.hidden = true;
    const d = drag; drag = null;
    if (d?.overlay) d.overlay.style.opacity = d.overlayOpacity;
    if (d) for (const [element,copy] of d.copies) {
      copy.motion?.cancel();
      element.style.opacity = copy.opacity;
      copy.box.remove();
    }
    if (d && d.button.hasPointerCapture(d.pointer)) d.button.releasePointerCapture(d.pointer);
    hide();
  }
  // CodeMirror materializes one table element per row. Its wrapper and its
  // column elements never move in this preview. Query only mounted rows, and
  // only during a drag. The pointer need not re-enter the cell from its rail.
  function tracks(d) {
    const result=[],area=clip();
    for (const wrap of view.contentDOM.querySelectorAll('.mp-table-wrap')) {
      const table=wrap.querySelector('table.mp-row');
      const first=table?.querySelector('[data-mp-from]');
      const hit=first && resolve(first);
      if (hit?.table!==d.start.table) continue;
      const b=wrap.getBoundingClientRect();
      if (b.bottom<=area.top || b.top>=area.bottom || b.right<=area.left || b.left>=area.right) continue;
      result.push({wrap,table,box:b,row:hit.row,columns:table.querySelectorAll('colgroup > col'),
        cells:table.querySelector('tr')?.cells ?? []});
    }
    return result;
  }
  function target(x,y,rows) {
    const d = drag;
    if (!d || !valid(d.ticket)) return null;
    const area=clip();
    if (x<area.left || x>=area.right || y<area.top || y>=area.bottom) return null;
    const vertical = d.axis === 'row';
    const r = rows.find(r=> y>=r.box.top && y<=r.box.bottom);
    let index,box;
    if (vertical) {
      if (!r || r.row<2 || x<r.box.left-30 || x>r.box.right+25) return null;
      index=r.row; box=r.box;
    } else {
      // The column grip overlaps the top edge of its original row. Prefer its
      // column geometry when the pointer stays on that rail, even above it.
      const own=rows.find(r=>r.row===d.start.row && y>=r.box.top-26 && y<=r.box.bottom+4);
      const rr=own ?? r;
      if (!rr || x<rr.box.left || x>rr.box.right) return null;
      const rects=Array.from(rr.columns,c=>c.getBoundingClientRect());
      index=rects.findIndex(b=>b.width>0 && x>=b.left && x<=b.right);
      if (index<0) return null;
      box=rects[index];
    }
    const source = vertical ? d.start.row : d.start.col;
    const after = vertical ? y >= box.top+box.height/2 : x >= box.left+box.width/2;
    const boundary = index + Number(after);
    const to = boundary - Number(source < boundary);
    return { to, box, vertical, after };
  }
  // Copy only visible markup. Reuse already decoded pixels when available;
  // an image never gets a new src. The fallback occupies just the media box.
  function mediaPreview(source) {
    const rect=source.getBoundingClientRect();
    let el=null;
    if (rect.width>0 && rect.height>0 &&
        ((source.tagName==='IMG' && source.complete && source.naturalWidth) || source.tagName==='CANVAS')) {
      try {
        const canvas=doc.createElement('canvas');
        const scale=Math.min(1,512/Math.max(rect.width,rect.height));
        canvas.width=Math.max(1,Math.round(rect.width*scale));
        canvas.height=Math.max(1,Math.round(rect.height*scale));
        canvas.getContext('2d').drawImage(source,0,0,canvas.width,canvas.height);
        el=canvas;
      } catch { /* Undecodable/blocked resource: preserve its box. */ }
    }
    if (!el) {
      el=doc.createElement('span');el.textContent=source.getAttribute('alt') || '▧';
      el.style.display='inline-block';el.style.overflow='hidden';
    }
    el.style.width=rect.width+'px';el.style.height=rect.height+'px';
    return el;
  }
  function inertVisual(source) {
    if (source.nodeType===3) return doc.createTextNode(source.nodeValue);
    if (source.nodeType!==1 || /^(script|style|link|meta|base|template|source|track)$/i.test(source.localName)) return null;
    if (/^(img|image|use|iframe|video|audio|object|embed|input|textarea|canvas)$/i.test(source.localName))
      return mediaPreview(source);
    const allowed=/^(div|span|table|colgroup|col|tbody|thead|tr|td|th|br|b|i|em|strong|del|s|code|small|sub|sup|mark|p|svg|path|g|line|polyline|rect|circle)$/i;
    const copy=allowed.test(source.localName) ? doc.createElementNS(source.namespaceURI,source.localName) : doc.createElement('span');
    for (const attr of source.attributes) {
      if (/^(class|rowspan|colspan|d|viewBox|preserveAspectRatio|width|height|x|y|x1|x2|y1|y2|points|cx|cy|r|transform)$/.test(attr.name) ||
          (attr.name==='style' && !/url\s*\(|image-set\s*\(/i.test(attr.value))) copy.setAttribute(attr.name,attr.value);
    }
    // An editing cell contains two invisible layout sizers. Use the existing
    // rendered contents so its moving copy shows the formula exactly once.
    const contents = source.classList?.contains('mp-cell-editing')
      ? source.querySelector('.mp-cell-rendered-size') ?? source : source;
    for (const child of contents.childNodes) {
      const next=inertVisual(child);if (next) copy.append(next);
    }
    return copy;
  }
  // A visual copy leaves all source/CM hit rectangles in place.
  function copyOf(d,element,b) {
    let found=d.copies.get(element);
    if (found) return found;
    const box=doc.createElement('div');
    box.className='mp-table-reorder-preview';box.setAttribute('aria-hidden','true');box.inert=true;
    const style=win.getComputedStyle(element);
    box.style.cssText='position:absolute;overflow:hidden;box-sizing:border-box;pointer-events:none;will-change:transform';
    box.style.font=style.font;box.style.color=style.color;box.style.lineHeight=style.lineHeight;
    box.style.background='var(--mp-bg,Canvas)';
    let visual=inertVisual(element);
    if (element.tagName==='TD' || element.tagName==='TH') {
      const table=doc.createElement('table');table.className='mp-row';
      table.insertRow().append(visual);visual=table;
    }
    visual.style.width='100%';visual.style.margin='0';box.append(visual);
    found={box,opacity:element.style.opacity,base:b,motion:null,transform:'none',returning:false};
    layer.append(box);d.copies.set(element,found);
    return found;
  }
  function draw(d,rows,t) {
    const keep=new Set(),vertical=d.axis==='row';
    const source=vertical?d.start.row:d.start.col, destination=t?.to??source;
    const between=i=>source<destination ? i>source && i<=destination : i>=destination && i<source;
    const elements=[];
    const dataRows=rows.filter(r=>r.row>=2);
    const rowMin=dataRows.length?dataRows[0].box.top:d.originalBox.top;
    const rowMax=dataRows.length?dataRows[dataRows.length-1].box.bottom:d.originalBox.bottom;
    for (const r of rows) {
      if (vertical) elements.push([r.row,r.table,r.table.getBoundingClientRect(),rowMin,rowMax]);
      else if (r.columns.length) {
        const lo=r.columns[0].getBoundingClientRect().left,hi=r.columns[r.columns.length-1].getBoundingClientRect().right;
        for (const cell of r.cells) elements.push([cell.cellIndex,cell,cell.getBoundingClientRect(),lo,hi]);
      }
    }
    // The source row can leave CM's mounted viewport as the pointer scrolls.
    // Its original visual stays lifted under the pointer until release/cancel.
    if (vertical && !elements.some(e=>e[0]===source))
      elements.push([source,d.original,d.originalBox,rowMin,rowMax]);
    let movesEditor = false;
    for (const [i,el,b,lo,hi] of elements) {
      const moving=i===source;
      if (!moving && !between(i)) continue;
      if (d.editedCell && el.contains(d.editedCell)) movesEditor = true;
      const copy=copyOf(d,el,b),s=copy.box.style;
      keep.add(el);el.style.opacity='0';
      const base=moving && vertical?d.originalBox:b;
      s.left=base.left+'px';s.top=base.top+'px';s.width=b.width+'px';s.height=b.height+'px';
      s.zIndex=moving?'2':'1';
      const desired=vertical?d.originalBox.top+d.y-d.originY:d.originalBox.left+d.x-d.originX;
      const shift=moving
        ? Math.max(lo,Math.min(hi-(vertical?b.height:b.width),desired))-(vertical?base.top:base.left)
        : (source<destination?-1:1)*(vertical?d.originalBox.height:d.originalBox.width);
      const transform=vertical?'translateY('+shift+'px)':'translateX('+shift+'px)';
      if (copy.transform!==transform || copy.returning) {
        const previous=copy.motion ? win.getComputedStyle(copy.box).transform : copy.transform;
        copy.motion?.cancel();copy.returning=false;
        s.transform=copy.transform=transform;
        copy.motion=!moving && !reduced?.matches && copy.box.animate
          ? copy.box.animate([{transform:previous},{transform}],{duration:110,easing:'ease-out'}) : null;
      }
      copy.box.dataset.kind=moving?'lifted':'displaced';
    }
    if (d.overlay) d.overlay.style.opacity = movesEditor ? '0' : d.overlayOpacity;
    for (const [el,copy] of d.copies) if (!keep.has(el) && !copy.returning) {
      const release=()=>{el.style.opacity=copy.opacity;copy.box.remove();d.copies.delete(el);};
      if (reduced?.matches || !el.isConnected || !copy.box.animate) {copy.motion?.cancel();release();continue;}
      const previous=win.getComputedStyle(copy.box).transform;
      copy.motion?.cancel();copy.returning=true;copy.box.style.transform=copy.transform='none';
      copy.motion=copy.box.animate([{transform:previous},{transform:'none'}],{duration:110,easing:'ease-out'});
      copy.motion.onfinish=()=>{if (drag===d && copy.returning) release();};
    }
  }
  function update() {
    raf = 0;
    const d = drag;
    if (!d || !valid(d.ticket)) { finish(); return; }
    const { x,y } = d, r = clip();
    const inside = x>=r.left && x<r.right && y>=r.top && y<r.bottom;
    const edge = (p,lo,hi) => p<lo+26 ? -12 : p>hi-26 ? 12 : 0;
    const step = d.axis === 'row' ? edge(y,r.top,r.bottom) : edge(x,r.left,r.right);
    let rows=tracks(d),scrolled=false;
    if (inside && d.axis==='row' && step) {
      const before=view.scrollDOM.scrollTop;view.scrollDOM.scrollTop+=step;
      if (view.scrollDOM.scrollTop!==before) {
        scrolled=true;d.ownScroll.set(view.scrollDOM,[view.scrollDOM.scrollTop,view.scrollDOM.scrollLeft]);
      }
    }
    if (inside && d.axis==='col') for (const rr of rows) {
      const side=edge(x,rr.box.left,rr.box.right);
      if (x<rr.box.left-12 || x>rr.box.right+12 || !side) continue;
      const before=rr.wrap.scrollLeft;rr.wrap.scrollLeft+=side;
      if (rr.wrap.scrollLeft!==before) {
        scrolled=true;d.ownScroll.set(rr.wrap,[rr.wrap.scrollTop,rr.wrap.scrollLeft]);
      }
    }
    if (scrolled) rows=tracks(d);
    const t = inside ? target(x,y,rows) : null;
    draw(d,rows,t);
    marker.hidden = !t;
    if (t) {
      const b = t.box;
      marker.style.left = (t.vertical ? b.left : t.after ? b.right : b.left)+'px';
      marker.style.top = (t.vertical ? t.after ? b.bottom : b.top : b.top)+'px';
      marker.style.width = (t.vertical ? b.width : 2)+'px';
      marker.style.height = (t.vertical ? 2 : b.height)+'px';
    }
    if (scrolled) raf = win.requestAnimationFrame(update);
  }
  layer.addEventListener('pointerdown',e => {
    if (drag || e.button !== 0 || !e.isPrimary || !hovered || ![row,col].includes(e.target)) return;
    const live = hovered.getBoundingClientRect();
    if (live.left !== hoverBox.left || live.top !== hoverBox.top ||
        live.width !== hoverBox.width || live.height !== hoverBox.height) {
      const cell = hovered;
      hide(); show(cell,e.clientX,e.clientY);
      if (doc.elementFromPoint(e.clientX,e.clientY) !== e.target) return;
    }
    const start = resolve(hovered);
    if (!start || (e.target===row && start.row<2)) return;
    const ticket = begin(start);
    if (!ticket) return;
    e.preventDefault();
    const button=e.target;
    const original=button===row?hovered.closest('table.mp-row'):hovered;
    const editedCell = view.contentDOM.querySelector?.('table.mp-row .mp-cell-editing');
    const overlay = editedCell && view.scrollDOM.querySelector('.mp-cell-overlay');
    drag={ticket,start,editedCell,overlay,overlayOpacity:overlay?.style.opacity,
      axis:button.dataset.axis,pointer:e.pointerId,button,x:e.clientX,y:e.clientY,
      originX:e.clientX,originY:e.clientY,moved:false,copies:new Map(),ownScroll:new Map(),original,
      originalBox:original.getBoundingClientRect()};
    button.setPointerCapture(e.pointerId);
  },opts);
  doc.addEventListener('pointermove',e => {
    if (drag) {
      if (e.pointerId!==drag.pointer) return;
      drag.x=e.clientX; drag.y=e.clientY;
      drag.moved ||= Math.hypot(drag.x-drag.originX,drag.y-drag.originY)>=4;
      if (!drag.moved) return;
      if (!raf) raf=win.requestAnimationFrame(update);
    } else if (e.buttons && hovered) {
      hide();
    } else if (!e.buttons && e.pointerType!=='touch' && !layer.contains(e.target)) {
      show(cellAtPointer(e.target,e.clientX,e.clientY),e.clientX,e.clientY);
    }
  },opts);
  doc.addEventListener('pointerup',e => {
    const d=drag;
    if (!d || e.pointerId!==d.pointer) return;
    const traveled=d.moved || Math.hypot(e.clientX-d.originX,e.clientY-d.originY)>=4;
    const t=traveled && target(e.clientX,e.clientY,tracks(d));
    finish();
    if (t) commit(d.ticket,d.start,d.axis,t.to);
  },opts);
  const pointerCancelled=e => { if (e.pointerId===drag?.pointer) finish(); };
  doc.addEventListener('pointercancel',pointerCancelled,opts);
  layer.addEventListener('lostpointercapture',pointerCancelled,opts);
  doc.addEventListener('keydown',e => {
    if (!drag) { if (hovered) hide(); return; }
    finish();
    if (e.key==='Escape') { e.preventDefault(); e.stopPropagation(); }
  },{...opts,capture:true});
  doc.addEventListener('scroll',e => {
    if (!drag) { if (hovered) hide();return; }
    const owned=drag.ownScroll.get(e.target);
    if (!owned || e.target.scrollTop!==owned[0] || e.target.scrollLeft!==owned[1]) {finish();return;}
    drag.ownScroll.delete(e.target);
    if (!raf) raf=win.requestAnimationFrame(update);
  },{...opts,capture:true,passive:true});
  doc.addEventListener('wheel',() => {if(drag) finish();},{...opts,capture:true,passive:true});
  win.addEventListener('blur',finish,opts); win.addEventListener('resize',finish,opts);
  return {updatePreview, destroy() { finish(); abort.abort(); layer.remove(); }};
}
