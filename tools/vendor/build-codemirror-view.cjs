'use strict';
// Reproducible viewport budget and long-line geometry; never mutate dependencies.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'../..'),upstream=path.join(ROOT,'dsh-markpilot/node_modules/@codemirror/view'),output=path.join(ROOT,'dsh-markpilot/renderer/vendor/codemirror');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),expected='73339f0c64071b55fc2d24e69ad6527a37068c2465b1fec3a50726923f3b7ea5';
function generate(){
 const pkg=JSON.parse(fs.readFileSync(path.join(upstream,'package.json'),'utf8')),bytes=fs.readFileSync(path.join(upstream,'dist/index.js'));
 assert.equal(pkg.version,'6.43.14');assert.equal(sha(bytes),expected,'Pinned upstream view bytes');
 let text=bytes.toString('utf8');
 const begin=text.indexOf('    getViewport(bias, scrollTarget) {'),end=text.indexOf('    mapViewport(viewport, changes) {',begin);
 assert(begin>0&&end>begin);const original=text.slice(begin,end);assert.equal(original.split('1000 /* VP.Margin */').length-1,5);
 const patched=original.replace('    getViewport(bias, scrollTarget) {','    getViewport(bias, scrollTarget) {\n        const margin = this.state.facet(viewportMargin);').replaceAll('1000 /* VP.Margin */','margin');
 // An opening rich viewport may have too little mounted text for consecutive
 // movements. Reinvest the unavailable leading margin below the viewport.
 // At the document start, cover up to one screen beyond the visible area.
 // Taper the extra lead as leading space becomes available. Reveals and upward travel keep their budget.
 const bounds='        let { visibleTop, visibleBottom } = this;';
 const tail='visibleBottom + (1 - marginTop) * margin, QueryType.ByHeight';
 assert.equal(patched.split(bounds).length,2);
 assert.equal(patched.split(tail).length,2);
 const buffered=patched.replace(bounds,bounds+
   '\n        let openingLead = 0;'+
   '\n        if (margin < 1000 && !scrollTarget && bias >= 0 && !this.printing && visibleBottom > 0) {'+
   '\n            const unused = Math.max(0, marginTop * margin - Math.max(0, visibleTop));'+
   '\n            marginTop -= unused / margin;'+
   '\n            openingLead = Math.max(0, Math.min(3 * unused, visibleBottom - visibleTop - margin));'+
   '\n        }').replace(tail,'visibleBottom + (1 - marginTop) * margin + openingLead, QueryType.ByHeight');
 text=text.slice(0,begin)+buffered+text.slice(end);
 const updateAnchor='        if (scrollTarget && (scrollTarget.range.head < viewport.from || scrollTarget.range.head > viewport.to) ||';
 assert.equal(text.split(updateAnchor).length-1,1);
 text=text.replace(updateAnchor,'        if (update.startState.facet(viewportMargin) !== this.state.facet(viewportMargin) ||\n            scrollTarget && (scrollTarget.range.head < viewport.from || scrollTarget.range.head > viewport.to) ||');
 // Keep the original 2000px excess-range tolerance for tall atomic blocks.
 // Only creation's requested buffer changes; selection viewports stay intact.
 const declaration='const viewportMargin = Facet.define({combine: values => values.length ? Math.max(300, Math.min(1000, ...values.filter(Number.isFinite))) : 1000});\n';
 const anchor='class ViewState {';assert.equal(text.split(anchor).length-1,1);text=text.replace(anchor,declaration+anchor);
 const publicAnchor='EditorView.scrollMargins =';assert.equal(text.split(publicAnchor).length-1,1);
 text=text.replace(publicAnchor,'EditorView.viewportMargin = viewportMargin;\n'+publicAnchor);
 // A block widget may supply its own range highlight during a pointer gesture.
 // Keep the real selection and DOM synchronization. Skip only the two painted
 // layers while their rectangles would refer to the edges of replaced text.
 const layerStart=text.indexOf('const cursorLayer ='), layerEnd=text.indexOf('class: "cm-selectionLayer"',layerStart);
 assert(layerStart>0 && layerEnd>layerStart);
 let layers=text.slice(layerStart,layerEnd);
 const markers='    markers(view) {', updater='    update(update, dom) {';
 assert.equal(layers.split(markers).length,3);assert.equal(layers.split(updater).length,3);
 layers=layers.replaceAll(markers,markers+'\n        if (view.state.facet(widgetDrawsSelection)) return [];')
   .replaceAll(updater,updater+'\n        const own = update.state.facet(widgetDrawsSelection);\n        if (own || update.startState.facet(widgetDrawsSelection)) return own !== update.startState.facet(widgetDrawsSelection);');
 text=text.slice(0,layerStart)+'const widgetDrawsSelection = EditorView.widgetDrawsSelection = Facet.define({combine: values => values.includes(true)});\n'+layers+text.slice(layerEnd);
 // Only an undecorated line represents the base typography used to estimate
 // unmeasured rows. A short heading or code line can be twice as tall. When
 // no such line is mounted, use upstream's neutral measurement element.
 const sampleLine='if (tile.isLine() && tile.children.length && tile.length <= 20)';
 assert.equal(text.split(sampleLine).length-1,1);
 text=text.replace(sampleLine,'if (tile.isLine() && tile.attrs === lineBaseAttrs && tile.children.length && tile.length <= 20)');
 // viewportLines are already in compressed DOM/client coordinates. The global
 // visibleTop/Bottom getters deliberately remain in height-map coordinates.
 const gapBegin=text.indexOf('    ensureLineGaps(current, mayMeasure) {'),gapEnd=text.indexOf('    gapSize(line, from, to, structure) {',gapBegin);
 assert(gapBegin>0&&gapEnd>gapBegin);
 const gapCode=text.slice(gapBegin,gapEnd);assert.equal((gapCode.match(/this\.visible(?:Top|Bottom)/g)||[]).length,4);
 text=text.slice(0,gapBegin)+gapCode.replaceAll('this.visibleTop','this.pixelViewport.top').replaceAll('this.visibleBottom','this.pixelViewport.bottom')+text.slice(gapEnd);
 // Measured gap lengths are client pixels, whereas inline style sizes are CSS
 // pixels. Preserve the former for height estimates, and convert only at DOM.
 const oldDraw='new LineGapWidget(this.displaySize * (wrapping ? viewState.scaleY : viewState.scaleX), wrapping)';
 assert.equal(text.split(oldDraw).length-1,1);
 text=text.replace(oldDraw,'new LineGapWidget(this.displaySize, wrapping, this.displaySize / (wrapping ? viewState.scaleY : viewState.scaleX))');
 const widgetBegin=text.indexOf('class LineGapWidget extends WidgetType {'),widgetEnd=text.indexOf('const viewportMargin =',widgetBegin);
 assert(widgetBegin>0&&widgetEnd>widgetBegin);
 let widget=text.slice(widgetBegin,widgetEnd);
 const replacements=[
  ['constructor(size, vertical) {','constructor(size, vertical, cssSize = size) {'],
  ['this.size = size;','this.size = size;\n        this.cssSize = cssSize;'],
  ['other.size == this.size && other.vertical == this.vertical','other.size == this.size && other.cssSize == this.cssSize && other.vertical == this.vertical'],
  ['elt.style.height = this.size + "px";','elt.style.height = this.cssSize + "px";'],
  ['elt.style.width = this.size + "px";','elt.style.width = this.cssSize + "px";'],
 ];
 for(const [from,to] of replacements){assert.equal(widget.split(from).length-1,1,from);widget=widget.replace(from,to);}
 text=text.slice(0,widgetBegin)+widget+text.slice(widgetEnd);
 // A cold long wrapped line can replace its gap and grow again after the
 // first EOF reveal. Keep the target only inside this synchronous measure.
 const measureStart=text.indexOf('    measure(flush = true) {'),measureEnd=text.indexOf('    get themeClasses()',measureStart);
 assert(measureStart>=0&&measureEnd>measureStart);
 let measurement=text.slice(measureStart,measureEnd);
 const edits=[
  ['        let updated = null;', '        let updated = null, wrappedEnd = null;'],
  ['                            this.docView.scrollIntoView(this.viewState.scrollTarget);',
`                            const target = this.viewState.scrollTarget;
                            const handled = this.docView.scrollIntoView(target);
                            if (!handled && !target.isSnapshot && target.y == "nearest" && target.x == "nearest" &&
                                target.range.empty && target.range.head == this.state.doc.length &&
                                target.range.head == this.state.selection.main.head && this.hasFocus &&
                                this.viewState.heightOracle.lineWrapping && this.viewState.lineGaps.length) {
                                wrappedEnd = { target, state: this.state, gaps: this.viewState.lineGaps,
                                    height: this.viewState.heightMap.height };
                            }
                            else wrappedEnd = null;`],
  ['                        else {\n                            let newAnchorHeight',
`                        else if (wrappedEnd && this.state == wrappedEnd.state && this.hasFocus &&
                            this.viewState.lineGaps != wrappedEnd.gaps &&
                            Math.abs(this.viewState.heightMap.height - wrappedEnd.height) > 1) {
                            // Reuse the original caret side and scroll margins. Feeding this back
                            // into getViewport would restore the obsolete gap that caused the shift.
                            const target = wrappedEnd.target;
                            wrappedEnd = null;
                            this.docView.scrollIntoView(target);
                            scrollAnchorHeight = -1;
                            continue;
                        }
                        else {
                            let newAnchorHeight`],
 ];
 for(const [from,to] of edits){assert.equal(measurement.split(from).length,2,'pinned EOF-measure anchor');measurement=measurement.replace(from,to);}
 text=text.slice(0,measureStart)+measurement+text.slice(measureEnd);
 // A clean branch has the sum of its two already-current children. Preserve
 // the upstream traversal for measured rows, changed nodes and oracle refresh.
 const heightBranch='        let { left, right } = this, rightStart = offset + left.length + this.break, rebalance = null;';
 assert.equal(text.split(heightBranch).length,2,'pinned HeightMapBranch.updateHeight anchor');
 text=text.replace(heightBranch,'        if (!force && !this.outdated && (!measured || !measured.more || measured.from > offset + this.length)) return this;\n'+heightBranch);
 text=require('./codemirror-covered-wheel.cjs').patchCoveredWheel(text);
 text=require('./codemirror-height-windows.cjs').patchHeightComparison(text);
 // The content box was read earlier in the same synchronous measure pass.
 // Keep each ancestor clip and every new measure pass independent.
 assert.equal(text.split("function visiblePixelRange(dom, paddingTop) {\n    let rect = dom.getBoundingClientRect();").length,2);
 text=text.replace("function visiblePixelRange(dom, paddingTop) {\n    let rect = dom.getBoundingClientRect();","function visiblePixelRange(dom, paddingTop, rect) {");
 assert.equal(text.split("function fullPixelRange(dom, paddingTop) {\n    let rect = dom.getBoundingClientRect();").length,2);
 text=text.replace("function fullPixelRange(dom, paddingTop) {\n    let rect = dom.getBoundingClientRect();","function fullPixelRange(dom, paddingTop, rect) {");
 assert.equal(text.split("(this.printing ? fullPixelRange : visiblePixelRange)(dom, this.paddingTop);").length,2);
 text=text.replace("(this.printing ? fullPixelRange : visiblePixelRange)(dom, this.paddingTop);","(this.printing ? fullPixelRange : visiblePixelRange)(dom, this.paddingTop, domRect);");
 return{pkg,text,license:fs.readFileSync(path.join(upstream,'LICENSE'))};
}
function main(){
 const {pkg,text,license}=generate();fs.mkdirSync(output,{recursive:true});
 fs.writeFileSync(path.join(output,'view.js'),text);fs.writeFileSync(path.join(output,'LICENSE'),license);
 const manifest={schema:1,purpose:'codemirror-view-maintained-viewport-budget-and-long-line-geometry',upstreamVersion:pkg.version,upstreamSha256:expected,patch:'Bounded viewport Facet, zoom-aware wrapped line gaps, undecorated line metrics and an EOF reveal after a same-pass gap reflow. Covered native wheel scrolls present mounted tiles before bounded overscan. Excess-range tolerance, selection viewports and BigScaler retain upstream logic Height comparison skips certified unchanged point intervals.',defaultMargin:1000,minMargin:300,maxMargin:1000,sourceSha256:sha(text),licenseSha256:sha(license)};
 fs.writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');console.log(JSON.stringify(manifest));return manifest;
}
if(require.main===module)main();
module.exports={generate,main};
