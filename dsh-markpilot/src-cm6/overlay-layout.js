// One viewport-space placement policy. Higher-priority controls protect their
// hit area; a preview never writes source, selection, focus or scroll to fit.
export function verticalFrame({ bounds, anchor, left, width, height, obstacles = [], minimumHeight = 20, maxDisplacement = Infinity }) {
  const blocked = obstacles.filter(r=>r.right>left&&r.left<left+width&&r.bottom>bounds.top&&r.top<bounds.bottom)
    .map(r=>[Math.max(bounds.top,r.top-2),Math.min(bounds.bottom,r.bottom+2)]).sort((a,b)=>a[0]-b[0]);
  const bands=[];let cursor=bounds.top;
  for(const [a,b] of blocked){if(a>cursor)bands.push([cursor,a]);cursor=Math.max(cursor,b);}
  if(cursor<bounds.bottom)bands.push([cursor,bounds.bottom]);
  const preferred=anchor.bottom+6,above=anchor.top-height-6;
  const fits=bands.filter(([a,b])=>b-a>=height).map(([a,b])=>{
    const top=Math.max(a,Math.min(preferred,b-height));return{top,height,cost:Math.abs(top-preferred),constrained:false};
  }).filter(slot=>Math.abs(slot.top-preferred)<=maxDisplacement);
  if(fits.length)return fits.sort((a,b)=>a.cost-b.cost||Math.abs(a.top-above)-Math.abs(b.top-above))[0];
  const slots=bands.filter(([a,b])=>b-a>=minimumHeight).map(([a,b])=>{
    const top=Math.max(a,preferred-maxDisplacement);
    return {top,height:Math.min(height,b-top),cost:Math.abs(top-preferred),constrained:true};
  }).filter(slot=>slot.height>=minimumHeight&&Math.abs(slot.top-preferred)<=maxDisplacement);
  if(!slots.length)return null;
  return slots.sort((a,b)=>b.height-a.height||a.cost-b.cost)[0];
}
export const PREVIEW_MAX_DISPLACEMENT = 67.2;
// Only formula previews opt into this limit. Completion keeps the unrestricted
// policy. When the nearby band is full, return the legacy covering anchor.
export function previewFrame(options) {
  const {bounds,anchor,height,minimumHeight=20,avoidance=true}=options;
  const maxDisplacement=options.maxDisplacement??PREVIEW_MAX_DISPLACEMENT;
  const legacyTop=options.legacyTop??(avoidance?Math.max(bounds.top,Math.min(anchor.bottom+6,bounds.bottom-minimumHeight)):anchor.bottom+6);
  const cover={top:legacyTop,height,constrained:false,overlay:true,displacement:0};
  if(!avoidance)return cover;
  const slot=verticalFrame({...options,anchor:{...anchor,bottom:legacyTop-6},maxDisplacement});
  if(slot&&!slot.constrained)return {...slot,overlay:false,displacement:slot.top-legacyTop};
  return cover;
}
export const overlap = (a,b) => a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
const controlSelectors = [[4, ['.mp-toolbar']], [3, ['.mp-pop', '.mp-dialog', '.cm-search', '#mp-banner']],
  [2, ['.mp-complete', '.mp-table-bar', '.mp-cell-overlay']]];
const controlLists = new WeakMap();
export function controlObstacles(view, priority = 1) {
  const doc = view.dom.ownerDocument;
  let groups = controlLists.get(doc);
  if (!groups) {
    // Native live collections track additions, removals and class changes.
    groups = controlSelectors.map(([rank, selectors]) => [rank, selectors.map(selector =>
      selector.startsWith('.') ? doc.getElementsByClassName(selector.slice(1)) : selector)]);
    controlLists.set(doc, groups);
  }
  const out = [];
  for (const [rank, lists] of groups) {
    if (rank <= priority) continue;
    let nodes = lists[0];
    if (lists.length > 1) {
      const matches = new Set();
      for (const list of lists) {
        const current = typeof list === 'string' ? doc.querySelectorAll(list) : list;
        for (const node of current) matches.add(node);
      }
      nodes = [...matches].sort((a, b) => a.compareDocumentPosition(b) & 4 ? -1 : 1);
    }
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && doc.defaultView.getComputedStyle(node).visibility !== 'hidden') out.push(rect);
    }
  }
  return out;
}
const widgetSelector = '.mp-cm6-math,.mp-cm6-math-block,.mp-img,.mp-mermaid,.mp-table-wrap';
const ignoreText = '.mp-inline-float,.mp-qmark,' + widgetSelector;
export function textObstacles(view, bounds = null) {
  const out=[], doc=view.contentDOM.ownerDocument;
  const relevant=r=>r.width&&r.height&&(!bounds||overlap(r,bounds));
  let range;
  // CM's direct children are rendered lines/blocks. Reject distant containers
  // before walking text or making Range rectangles; include intersecting blocks
  // even when their start is outside the candidate band.
  for(const root of view.contentDOM.children){
    if(bounds&&!relevant(root.getBoundingClientRect()))continue;
    if (!root.closest(ignoreText)) {
      // A rendered widget is measured below as one box. Its glyph descendants
      // never contribute independent text obstacles.
      const walker = root.firstElementChild ? doc.createTreeWalker(root,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {acceptNode(node) {
          if (node.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
          return node.matches(ignoreText) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }}) : doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node; (node = walker.nextNode());) {
        if (!node.nodeValue.trim()) continue;
        range ??= doc.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) if (relevant(rect)) out.push(rect);
      }
    }
    const blocks=root.matches(widgetSelector)?[root]:[];
    if(root.firstElementChild)blocks.push(...root.querySelectorAll(widgetSelector));
    for(const node of blocks){if(node.closest('.mp-inline-float'))continue;const r=node.getBoundingClientRect();if(relevant(r))out.push(r);}
  }
  return out;
}
