import { imageExtension, imageMimeForName, ASSET_LIMITS } from './data-images.cjs';

export function inspectDrop(files) {
  const types = files.map(f => imageMimeForName(f.name));
  if (!types.some(Boolean) && !files.some(f => /^image\//i.test(f.type))) return null;
  if (types.some((mime, i) => !mime || (files[i].type && files[i].type !== 'application/octet-stream' &&
      imageExtension(files[i].type) !== imageExtension(mime))))
    return {error:'请只拖入受支持的图片文件；文档请单独拖入'};
  if (files.some(f => !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > ASSET_LIMITS.imageBytes))
    return {error:'图片为空或超过单张 32 MiB 上限'};
  if (files.reduce((n, f) => n + f.size, 0) > ASSET_LIMITS.totalBytes)
    return {error:'一次拖入图片的总大小不能超过 64 MiB'};
  return {images:files.map((f, i) => f.type === types[i] ? f : f.slice(0, f.size, types[i]))};
}

export function imageDropSurface(view, event) {
  const target = event.target;
  if (!view || !view.dom.isConnected || view.state.readOnly || view.composing ||
      !view.contentDOM.contains(target) || target.closest?.(
        'button,a,input,textarea,select,[contenteditable=false],.mp-row,.mp-mermaid,.mp-cell-overlay-text')) return null;
  const pos = view.posAtCoords({x:event.clientX,y:event.clientY});
  return Number.isSafeInteger(pos) && pos >= 0 && pos <= view.state.doc.length ? pos : null;
}

function outsideParagraphs(doc, line, root) {
  if (line.text !== '' || (doc.length && root?.name !== 'Document')) return null;
  let first = line.number, last = first;
  while (first > 1 && doc.line(first - 1).text === '') first--;
  while (last < doc.lines && doc.line(last + 1).text === '') last++;
  const above = first > 1 ? doc.line(first - 1) : null;
  const below = last < doc.lines ? doc.line(last + 1) : null;
  // The node must be a direct child of the Markdown document. A paragraph
  // nested in a list/quote, a fenced block or an unparsed region is ambiguous.
  for (const side of [above, below]) if (side) {
    const node = root?.childAfter(side.from);
    if (node?.name !== 'Paragraph' || node.from > side.from || node.to < side.to) return null;
  }
  return {above,below,single:first === last};
}

export function imageDropPlacement(view, pos, y, root) {
  const doc = view.state.doc, line = doc.lineAt(pos);
  const rectAt = (p, side) => view.coordsAtPos(p, side);
  // Even a point at paragraph column zero is inline if its ink row is hit.
  const ink = line.text.trim() && rectAt(pos, pos === line.to ? -1 : 1);
  if (ink && y >= ink.top && y < ink.bottom) return {kind:'inline',pos};
  for (const n of [line.number,line.number - 1,line.number + 1]) {
    if (n < 1 || n > doc.lines) continue;
    const blank = doc.line(n);
    if (blank.text !== '') continue;
    const gap = outsideParagraphs(doc,blank,root);
    if (!gap) continue;
    const a = gap.above && rectAt(gap.above.to,-1);
    const b = gap.below && rectAt(gap.below.from,1);
    const blankRect = rectAt(blank.from,1);
    const onBlank = blankRect && y >= blankRect.top && y < blankRect.bottom;
    const between = gap.single && a && b && y >= a.bottom && y < b.top;
    if ((onBlank || between) && (!a || y >= a.bottom) && (!b || y < b.top)) {
      const markerY = blankRect && blankRect.bottom > blankRect.top
        ? (blankRect.top + blankRect.bottom) / 2 : (a.bottom + b.top) / 2;
      return {kind:'paragraph',pos:blank.from,markerY};
    }
  }
  return null;
}

export function droppedImageMarkdown(doc, pos, kind, images, root) {
  if (kind === 'inline') return images.join('\n');
  const blank = doc.lineAt(pos);
  if (kind !== 'paragraph' || blank.from !== pos || !outsideParagraphs(doc,blank,root)) return null;
  // Existing empty lines count as separators; never delete surrounding text.
  const left = blank.number > 1 && doc.line(blank.number - 1).text !== '' ? '\n' : '';
  const right = blank.number < doc.lines && doc.line(blank.number + 1).text !== '' ? '\n' : '';
  return left + images.join('\n\n') + right;
}
