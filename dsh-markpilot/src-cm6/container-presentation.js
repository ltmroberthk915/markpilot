import { quoteLead, structuralContextAt } from './markdown-context.js';

// Quote depth is a prefix property. Comparisons in prose, TeX and code never
// contribute. Consumers share this semantic record rather than infer DOM classes.
export function containerContext(doc, pos, code = null, baseVersion = 0, structure = null) {
  const line = doc.lineAt(Math.max(0, Math.min(doc.length, pos)));
  return contextForLine(line, code, baseVersion, structuralContextAt(structure, pos));
}

function contextForLine(line, code, baseVersion, record) {
  if (record) {
    const path = [];
    let depth = 0, indent = 0, signature = '';
    for (const p of record.path) {
      path.push({ id: p.id, kind: p.kind, from: p.from, to: p.to, width: p.width, parentId: p.parent?.id || null });
      if (p.kind === 'quote') depth++;
      if (p.kind === 'list') indent += p.width;
      if (signature) signature += '/';
      signature += p.id + ':' + p.kind + ':' + p.width;
    }
    return { depth, lead: record.lead, indent, from: line.from, to: line.to, path, key: signature + ':' + baseVersion };
  }
  const lead = quoteLead(line.text, code?.depth ?? Infinity);
  const body = line.text.slice(lead.off);
  const list = !code && /^(\s*)(?:[-+*]|\d{1,9}[.)])\s+/.exec(body);
  const indent = list ? list[0].length : 0;
  const depth = code?.depth ?? lead.depth;
  return { depth, lead: lead.off, indent, from: line.from, to: line.to,
    path: [...(depth ? [{ kind: 'quote', depth }] : []), ...(indent ? [{ kind: 'list', indent }] : [])],
    key: `${depth}:${indent}:${baseVersion}` };
}

// One collector owns one immutable document. Structural records already carry physical
// line bounds. Keep the last row for ordered formulas and the map for later kinds.
export function createContainerContextReader(doc, structure = null) {
  const rows = new Map();
  let line = null, record = null, last = null, lastCode, lastBase;
  return (pos, code = null, baseVersion = 0) => {
    const codeKey = code == null ? 'none' : code.depth ?? 'unset';
    if (!line || pos < line.from || pos > line.to) {
      record = structuralContextAt(structure, pos);
      line = record?.from !== undefined ? record : doc.lineAt(Math.max(0, Math.min(doc.length, pos)));
      last = null;
    }
    if (last && lastCode === codeKey && lastBase === baseVersion) return last;
    const key = `${line.from}:${codeKey}:${baseVersion}`;
    last = rows.get(key);
    if (!last) {
      last = contextForLine(line, code, baseVersion, record);
      rows.set(key, last);
    }
    lastCode = codeKey;
    lastBase = baseVersion;
    return last;
  };
}

export function bindContainer(element, context, block = true) {
  const depth = context?.depth || 0;
  element.dataset.mpQuoteDepth = String(depth);
  element.dataset.mpQuoteLevel = String(Math.min(3, depth));
  element.dataset.mpContext = context?.key || '0:0:0';
  element.classList.toggle('mp-region-container', block);
  element.classList.toggle('mp-container-quote', block && depth > 0);
  if (block) element.style.setProperty('--mp-region-depth', String(Math.max(0, Math.min(3, depth) - 1)));
  if (block) element.style.setProperty('--mp-region-indent', `${context?.indent || 0}ch`);
  return element;
}
