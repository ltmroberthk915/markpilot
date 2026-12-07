import { imageDropSurface, imageDropPlacement, droppedImageMarkdown } from './image-file-drop.js';

const containers = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem']);
const inlineText = new Set(['Paragraph', 'Emphasis', 'StrongEmphasis', 'Strikethrough']);
const voidTags = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);

// Only admit complete container paths. An image inside a table, code fence or
// an extension with its own source-coordinate semantics gets its ordinary click.
function supportedContainer(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!containers.has(parent.name)) return false;
    if (parent.name === 'Document') return true;
  }
  return false;
}

function inlineParagraph(node) {
  for (let current = node; current && inlineText.has(current.name); current = current.parent) {
    if (current.name === 'Paragraph') return supportedContainer(current) ? current : null;
  }
  return null;
}

// Ignore closed sibling HTML and literal tag text inside code spans. A position
// inside live HTML cannot safely be detached from its enclosing link or style.
// Scan real Markdown HTMLTag nodes only, and only in this paragraph.
function insideHtml(doc, paragraph, pos) {
  if (!doc.sliceString(paragraph.from, pos).includes('<')) return false;
  const stack = [];
  const cursor = paragraph.cursor();
  do {
    if (cursor.from >= pos) break;
    if (cursor.name !== 'HTMLTag' || cursor.to > pos) continue;
    const raw = doc.sliceString(cursor.from, cursor.to);
    const match = /^<\s*(\/?)\s*([a-z][\w:-]*)\b/i.exec(raw);
    if (!match) continue;
    const name = match[2].toLowerCase();
    if (voidTags.has(name) || /\/\s*>$/.test(raw)) continue;
    if (!match[1]) {
      stack.push(name);
    } else {
      if (stack.pop() !== name) return true;
    }
  } while (cursor.next());
  return stack.length > 0;
}

export function imageSource(doc, region, root) {
  if (!region || region.kind !== 'image' || !root || root.to < region.to) return null;
  let { from, to } = region;
  const line = doc.lineAt(from);
  if (to > line.to) return null;

  let recognized = false;
  let paragraph = null;
  for (let node = root.resolveInner(from + 1, 1); node; node = node.parent) {
    if (node.name === 'Image' && node.from === from && node.to === to) recognized = true;
    if (region.form === 'html' && (node.name === 'HTMLBlock' ||
        node.name === 'HTMLTag' && node.from === from && node.to === to)) recognized = true;
    if (node.name === 'Link') {
      if (node.from !== from - 1 || doc.sliceString(to, to + 1) !== ']') return null;
      from = node.from;
      to = node.to;
    }
    if (node.name === 'Paragraph' || node.name === 'HTMLBlock') paragraph = node;
  }
  if (!recognized || !paragraph || !supportedContainer(paragraph)) return null;
  let before = doc.sliceString(line.from, from);
  let after = doc.sliceString(to, line.to);
  const open = /<a(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>[ \t]*$/i.exec(before);
  const close = /^[ \t]*<\/a\s*>/i.exec(after);
  if (open && close) {
    from -= open[0].length;
    to += close[0].length;
    before = before.slice(0, before.length - open[0].length);
    after = after.slice(close[0].length);
  }

  const box = /^([ \t]*)<(p|div|figure)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>[ \t]*$/i.exec(before);
  const endBox = /^[ \t]*<\/(p|div|figure)\s*>([ \t]*)$/i.exec(after);
  if (box && endBox && box[2].toLowerCase() === endBox[1].toLowerCase() &&
      paragraph.parent.name === 'Document') {
    return { from: line.from + box[1].length, to: line.to - endBox[2].length, block: true };
  }
  if (paragraph.name === 'HTMLBlock') {
    if (before.trim() || after.trim()) return null;
  } else if (insideHtml(doc, paragraph, from)) {
    return null;
  }
  // If the entire emphasis is one image, its delimiters are part of the
  // movable object. Leaving them on their own can turn the line into a rule.
  let styled = false;
  for (let node = root.resolveInner(region.from + 1, 1); node && node.name !== 'Paragraph'; node = node.parent) {
    if (!['StrongEmphasis', 'Emphasis', 'Strikethrough'].includes(node.name)) continue;
    const openEnd = node.firstChild?.to;
    const closeStart = node.lastChild?.from;
    if (openEnd <= from && to <= closeStart &&
        !doc.sliceString(openEnd, from).trim() && !doc.sliceString(to, closeStart).trim()) {
      from = node.from;
      to = node.to;
      styled = true;
    }
  }
  return { from, to, block: false, styled };
}

function editableParagraph(doc, root, pos) {
  const line = doc.lineAt(pos);
  const node = root?.resolveInner(pos, pos === line.to ? -1 : 1);
  const paragraph = inlineParagraph(node);
  if (!paragraph || insideHtml(doc, paragraph, pos)) return null;
  return paragraph;
}

export function imageMoveChanges(doc, source, placement, root, preview = false) {
  if (!source || !placement) return null;
  const { from, to } = source;
  let pos = placement.pos;
  if (!Number.isSafeInteger(pos) || pos < 0 || pos > doc.length || pos >= from && pos <= to) return null;
  let prefix = '';
  if (placement.kind === 'inline') {
    const paragraph = editableParagraph(doc, root, pos);
    if (!paragraph) return null;
    // Delimiters next to an unrelated word or punctuation can change their
    // flanking rules. Only join a styled object where both sides separate it.
    if (source.styled && (/\S/.test(doc.sliceString(Math.max(0, pos - 1), pos)) ||
        /\S/.test(doc.sliceString(pos, Math.min(doc.length, pos + 1))))) return null;
    if (source.block) {
      if (paragraph.parent.name !== 'Document') return null;
      pos = paragraph.to;
      prefix = '\n\n';
    }
  }

  const line = doc.lineAt(from);
  let end = to;
  if (line.from === from && line.to === to && line.number > 1 && line.number + 1 < doc.lines &&
      doc.line(line.number - 1).length === 0 && doc.line(line.number + 1).length === 0) {
    end = doc.line(line.number + 2).from;
  }
  if (pos >= from && pos <= end) return null;
  if (preview) return true;

  const insert = droppedImageMarkdown(doc, pos, placement.kind, [prefix + doc.sliceString(from, to)], root);
  if (insert == null) return null;
  const cut = { from, to: end };
  const paste = { from: pos, insert };
  return pos < from ? [paste, cut] : [cut, paste];
}

// CM's line-height estimate can lag a picture's mounted height. If the normal
// hit-test found no placement, resolve a real painted text caret and verify its
// entire DOM text run against its exact CodeMirror source before admitting it.
export function paintedTextDrop(view, target, x, y, root) {
  const host = view.dom.ownerDocument;
  if (view.state.readOnly || view.composing || !target || !view.contentDOM.contains(target)) return null;
  const excluded = 'button,a,input,textarea,select,[contenteditable=false],[data-mp-region],.cm-widgetBuffer,.mp-row,.mp-mermaid,.mp-cell-overlay-text';
  if (target.closest(excluded)) return null;
  let text, offset;
  if (host.caretPositionFromPoint) {
    const caret = host.caretPositionFromPoint(x, y);
    text = caret?.offsetNode;
    offset = caret?.offset;
  } else if (host.caretRangeFromPoint) {
    const caret = host.caretRangeFromPoint(x, y);
    text = caret?.startContainer;
    offset = caret?.startOffset;
  }
  if (text?.nodeType !== 3 || !Number.isInteger(offset) || offset < 0 || offset > text.length) return null;
  const parent = text.parentElement;
  const line = parent?.closest('.cm-line');
  if (!line || line.parentElement !== view.contentDOM || !target.contains(parent) || parent.closest(excluded)) return null;

  const glyph = host.createRange();
  let overInk = false;
  for (const i of [offset - 1, offset]) {
    if (i < 0 || i >= text.length) continue;
    glyph.setStart(text, i);
    glyph.setEnd(text, i + 1);
    for (const rect of glyph.getClientRects()) {
      if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) overInk = true;
    }
    if (overInk) break;
  }
  if (!overInk) return null;

  let from, pos, to;
  try {
    from = view.posAtDOM(text, 0);
    pos = view.posAtDOM(text, offset);
    to = view.posAtDOM(text, text.length);
  } catch {
    return null;
  }
  const doc = view.state.doc;
  if (from < 0 || to > doc.length || to - from !== text.length || pos !== from + offset ||
      doc.sliceString(from, to) !== text.data || !editableParagraph(doc, root, pos)) return null;
  if (offset > 0 && offset < text.length &&
      /[\uD800-\uDBFF]/.test(text.data[offset - 1]) && /[\uDC00-\uDFFF]/.test(text.data[offset])) return null;
  glyph.setStart(text, offset);
  glyph.collapse(true);
  const caretRect = glyph.getBoundingClientRect();
  if (!caretRect || caretRect.height <= 0) return null;
  return { kind: 'inline', pos, caretRect };
}

// A stationary click uses the editor's pre-existing activation on mouseup;
// modified presses, resizing controls and touch continue through their own paths.
export function trackImageMove(view, start, region, readRegion, readTree, commit) {
  const img = start.target;
  if (view.state.readOnly || view.composing || start.sourceCapabilities?.firesTouchEvents ||
      start.altKey || start.shiftKey || start.ctrlKey || start.metaKey ||
      img.tagName !== 'IMG' || !img.naturalWidth || img.classList.contains('mp-img-pending')) return false;
  const doc = view.state.doc;
  const range = imageSource(doc, region, readTree());
  if (!range) return false;
  const host = view.dom.ownerDocument;
  const win = host.defaultView;
  const controller = new win.AbortController();
  const listen = (target, type, handler) => target.addEventListener(type, handler, { capture: true, signal: controller.signal });
  let x = start.clientX, y = start.clientY;
  let dragging = false, frame = 0, ghost = null, marker = null;

  function valid() {
    if (!view.dom.isConnected || view.state.doc !== doc || view.state.readOnly || view.composing) return false;
    const current = readRegion();
    return current && current.kind === 'image' && current.from === region.from && current.to === region.to &&
      current.revision === region.revision && current.contextVersion === region.contextVersion;
  }

  function finish(cancelled) {
    controller.abort();
    win.cancelAnimationFrame(frame);
    ghost?.remove();
    marker?.remove();
    if (cancelled || dragging) view.__mpImageClick = null;
  }

  function placement() {
    const b = view.scrollDOM.getBoundingClientRect();
    const target = host.elementFromPoint(x, y);
    if (x < b.left || x >= b.right || y < b.top || y >= b.bottom || !target || !view.contentDOM.contains(target)) return null;
    const pos = imageDropSurface(view, { target, clientX: x, clientY: y });
    const tree = readTree();
    const placed = pos == null ? null : imageDropPlacement(view, pos, y, tree);
    return placed || paintedTextDrop(view, target, x, y, tree);
  }

  function queue() {
    if (dragging && !frame) frame = win.requestAnimationFrame(draw);
  }

  function draw() {
    frame = 0;
    if (!valid()) {
      finish(true);
      return;
    }
    const hit = placement();
    ghost.style.transform = 'translate(' + Math.round(x + 10) + 'px,' + Math.round(y + 12) + 'px)';
    marker.hidden = true;
    if (imageMoveChanges(doc, range, hit, readTree(), true)) {
      const isGap = hit.kind === 'paragraph';
      const pos = range.block && !isGap ? editableParagraph(doc, readTree(), hit.pos).to : hit.pos;
      const rect = isGap ? view.contentDOM.getBoundingClientRect() :
        hit.caretRect && pos === hit.pos ? hit.caretRect : view.coordsAtPos(pos);
      if (rect) {
        marker.style.left = rect.left + 'px';
        marker.style.top = (hit.markerY ?? rect.top) + 'px';
        marker.style.width = (isGap ? Math.min(rect.width, 120) : 2) + 'px';
        marker.style.height = (isGap ? 2 : rect.bottom - rect.top) + 'px';
        marker.hidden = false;
      }
    }
    const b = view.scrollDOM.getBoundingClientRect();
    if (x < b.left || x >= b.right || y < b.top || y >= b.bottom) return;
    const dy = y < b.top + 24 ? -12 : y > b.bottom - 24 ? 12 : 0;
    if (!dy) return;
    const previous = view.scrollDOM.scrollTop;
    view.scrollDOM.scrollTop += dy;
    if (view.scrollDOM.scrollTop !== previous) queue();
  }

  function beginDrag() {
    dragging = true;
    view.__mpImageClick = null;
    ghost = host.createElement('canvas');
    const rect = img.getBoundingClientRect();
    const scale = Math.min(1, 136 / Math.max(1, rect.width), 96 / Math.max(1, rect.height));
    ghost.width = Math.max(1, Math.round(rect.width * scale));
    ghost.height = Math.max(1, Math.round(rect.height * scale));
    ghost.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483646;pointer-events:none;opacity:.72';
    ghost.getContext('2d')?.drawImage(img, 0, 0, ghost.width, ghost.height);
    marker = host.createElement('span');
    marker.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;background:Highlight';
    marker.hidden = true;
    host.body.append(ghost, marker);
  }

  function move(event) {
    if (!(event.buttons & 1)) {
      finish(true);
      return;
    }
    x = event.clientX;
    y = event.clientY;
    if (!dragging) {
      if (Math.abs(x - start.clientX) + Math.abs(y - start.clientY) <= 4) return;
      beginDrag();
    }
    event.preventDefault();
    event.stopPropagation();
    queue();
  }

  function up(event) {
    x = event.clientX;
    y = event.clientY;
    if (!dragging) {
      finish(false);
      return;
    }
    const plain = event.button === 0 && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    const changes = plain && valid() ? imageMoveChanges(doc, range, placement(), readTree()) : null;
    finish(false);
    event.preventDefault();
    event.stopPropagation();
    if (changes) commit(changes);
  }

  listen(win, 'mousemove', move);
  listen(win, 'mouseup', up);
  listen(win, 'blur', () => finish(true));
  listen(host, 'dragstart', event => event.preventDefault());
  listen(host, 'keydown', event => {
    if (event.key === 'Escape') {
      finish(true);
      event.preventDefault();
      event.stopPropagation();
    }
  });
  listen(host, 'pointercancel', () => finish(true));
  listen(host, 'scroll', queue);
  return true;
}
