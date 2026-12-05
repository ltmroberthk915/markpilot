'use strict';
// Real input; source files are private copies. Geometry never repairs editor state.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {args,launch,acquireSlot,sleep,sha256}=require('./lifecycle.cjs');
const {outputDir,snapshot,frame,waitUntil,newWindow}=require('./harness.cjs');
const long='a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s+t+u+v+w+x+y+z';
const tail='\n\n'+Array.from({length:28},(_,i)=>'Paragraph '+i+' ordinary text after the formula.\n\n').join('');
async function geometry(p){return p.evaluate(()=>{
 const v=window.mpEngine._view(),co=v.contentDOM;
 // coordsAtPos may synchronously flush a pending CM measurement. Read every
 // anchor before DOMRects so a single snapshot cannot mix two layout epochs.
 v.coordsAtPos(v.state.selection.main.head);
 const anchors=[...co.querySelectorAll('.mp-inline-float')].map(f=>{const from=Number(f.dataset.mpFrom),to=Number(f.dataset.mpTo);return{f,from,to,sourceStart:v.coordsAtPos(from,1),sourceEnd:v.coordsAtPos(to,-1)};});
 const sc=v.scrollDOM,rect=e=>e.getBoundingClientRect().toJSON(),sr=rect(sc),cr=rect(co),cs=getComputedStyle(co),z=cr.width/co.offsetWidth;
 const visible={left:sr.left+sc.clientLeft*z,right:sr.left+(sc.clientLeft+sc.clientWidth)*z,top:sr.top+sc.clientTop*z,bottom:sr.top+(sc.clientTop+sc.clientHeight)*z};
 const text=v.state.doc.toString(),nextPos=text.indexOf('Next paragraph starts'),nextParagraph=nextPos<0?null:v.coordsAtPos(nextPos);
 return {viewport:{width:innerWidth,height:innerHeight},nextParagraph,zoom:window.mpZoom.get(),scroller:{rect:sr,clientWidth:sc.clientWidth,scrollWidth:sc.scrollWidth,scrollLeft:sc.scrollLeft,scrollTop:sc.scrollTop},content:cr,floats:anchors.map(({f,from,to,sourceStart,sourceEnd})=>{
  const line=f.closest('.cm-line'),lr=rect(line),ls=getComputedStyle(line),lz=lr.width/line.offsetWidth;
  const bounds={left:Math.max(visible.left+6,cr.left+(co.clientLeft+parseFloat(cs.paddingLeft))*z,lr.left+(line.clientLeft+parseFloat(ls.paddingLeft))*lz),right:Math.min(visible.right-6,cr.right-(parseFloat(cs.paddingRight)+parseFloat(cs.borderRightWidth))*z,lr.right-(parseFloat(ls.paddingRight)+parseFloat(ls.borderRightWidth))*lz)};
  const parent=f.offsetParent;
  const verticalBounds={top:Math.max(sr.top,0)+4,bottom:Math.min(sr.bottom,innerHeight)-4},minimumHeight=(parseFloat(getComputedStyle(f).fontSize)||14)*z+6;
  const legacyTop=Math.max(verticalBounds.top,Math.min(sourceEnd.bottom+6,verticalBounds.bottom-minimumHeight));
  return {rect:rect(f),bounds,verticalBounds,legacyTop,from,to,sourceStart,sourceEnd,style:{top:f.style.top,left:f.style.left,maxWidth:f.style.maxWidth,height:f.style.height},placement:f.dataset.mpPlacement,overflowY:getComputedStyle(f).overflowY,display:f.classList.contains('mp-inline-float-display'),visibility:getComputedStyle(f).visibility,clientWidth:f.clientWidth,clientHeight:f.clientHeight,clientTop:f.clientTop,offsetWidth:f.offsetWidth,offsetHeight:f.offsetHeight,scrollWidth:f.scrollWidth,scrollHeight:f.scrollHeight,scrollLeft:f.scrollLeft,overflowX:getComputedStyle(f).overflowX,borderBottom:parseFloat(getComputedStyle(f).borderBottomWidth),glyphs:[...f.querySelectorAll('.katex-html [data-typora-source-start]')].filter(e=>e.childElementCount===0&&e.textContent.trim()&&e.getBoundingClientRect().width>0).map(e=>({text:e.textContent,rect:rect(e)})),offsetParent:{class:parent?.className,rect:parent&&rect(parent),clientLeft:parent?.clientLeft,scrollLeft:parent?.scrollLeft}};
 })};
});}
// Observe the hidden measuring frames as well as the settled preview. A gutter
// can appear and disappear before a screenshot taken after the click.
async function watchPreviewWidth(page) {
  await page.evaluate(() => {
    const view = window.mpEngine._view(), scroller = view.scrollDOM;
    const overflow = () => scroller.scrollWidth - scroller.clientWidth;
    const baseline = overflow(), original = view.contentDOM.querySelector('.mp-inline-float');
    let peak = baseline, sawHidden = false, frameId;
    function sample() {
      const preview = view.contentDOM.querySelector('.mp-inline-float');
      if (!preview) return;
      sawHidden ||= getComputedStyle(preview).visibility === 'hidden';
      peak = Math.max(peak, overflow());
    }
    function frame() { sample(); frameId = requestAnimationFrame(frame); }
    const observer = new MutationObserver(sample);
    observer.observe(view.contentDOM, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'data-mp-placement'] });
    frameId = requestAnimationFrame(frame);
    window.__finishPreviewWidth = () => {
      sample(); observer.disconnect(); cancelAnimationFrame(frameId);
      delete window.__finishPreviewWidth;
      return { baseline, peak, sawHidden, reused: original !== null && original === view.contentDOM.querySelector('.mp-inline-float') };
    };
  });
  return () => page.evaluate(() => window.__finishPreviewWidth());
}
async function main(){
 const argv=process.argv.slice(2),at=argv.indexOf('--sample'),privateSample=at<0?null:path.resolve(argv[at+1]);if(at>=0)argv.splice(at,2);
 const o=args(argv),dir=outputDir(o.out,'float-layout-workflows'),release=acquireSlot();let run;
 fs.copyFileSync(__filename,path.join(dir,'probe-executed.cjs'));
 const result={schema:1,suite:'float-layout-workflows',probeSha256:sha256(__filename),startedAt:new Date().toISOString(),cases:[],errors:[]};
 const fixtures=[
  ...(privateSample?[{id:'private-quoted-long',text:fs.readFileSync(privateSample,'utf8'),glyph:'e',zoom:100,width:1100}]:[]),
  {id:'quoted-long',text:'Start\n\n> '+('intro words '.repeat(7))+'$'+long+'$ after.\n'+tail,glyph:'a',zoom:100,width:1100},
  {id:'nested-quote-zoom',text:'Start\n\n> > '+('intro '.repeat(8))+'$'+long+'$ after.\n'+tail,glyph:'a',zoom:200,width:900},
  {id:'block-narrow-zoom',text:'Start\n\n> $$\n> '+long+'\n> $$\n'+tail,glyph:'a',zoom:150,width:700},
  {id:'list-long',text:'Start\n\n- item '+('intro '.repeat(8))+'$'+long+'$ after.\n'+tail,glyph:'a',zoom:150,width:900},
  {id:'fraction-block',text:'Start\n\n> $$\n> \\frac{'+long+'}{c+d}\n> $$\n'+tail,glyph:'a',sourceNeedle:long,zoom:150,width:700},
  {id:'matrix-block',text:'Start\n\n> $$\n> \\begin{bmatrix}'+long+' & c \\\\ d & e\\end{bmatrix}\n> $$\n'+tail,glyph:'a',sourceNeedle:long,zoom:150,width:700},
  {id:'split-long',text:'Start\n\n> '+('intro '.repeat(8))+'$'+long+'$ after.\n'+tail,glyph:'a',split:true,zoom:100,width:1100},
  {id:'short-inline-control',text:'Start\n\nplain $a+b$ after.\n'+tail,glyph:'a',zoom:100,width:1100},
  {id:'inline-open-near-edge',text:'Start\n\n'+('例题'.repeat(9))+' $a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s+t$ after.\n'+tail,glyph:'a',zoom:150,width:900,checkOverflow:'open'},
  {id:'inline-grow-near-edge',text:'Start\n\n'+('例题'.repeat(9))+' $a+b$ after.\n'+tail,glyph:'a',zoom:150,width:900,checkOverflow:'grow'},
  {id:'dense-next-paragraph',text:'Start\n\nplain $a+b$\nNext paragraph starts immediately.\n'+tail,glyph:'a',zoom:100,width:1100},
  {id:'dense-cover-fallback',text:'Start\n\n> '+('dense words '.repeat(60))+'\n> $a+b$\n> '+('dense words '.repeat(100))+'\n'+tail,glyph:'a',zoom:100,width:1100,placement:'overlay'}
 ];
 try{
  const owner=path.join(dir,'owner.md');fs.writeFileSync(owner,'Owned float workflow\n');run=await launch(o,owner,dir);result.artifact=run.metadata;
  for(const fixture of fixtures){if(process.env.MP_QUALITY_CASES&&!new RegExp(process.env.MP_QUALITY_CASES).test(fixture.id))continue;
   const c={id:fixture.id,status:'running',frames:[],states:[]};result.cases.push(c);let p;
   try{
    const file=path.join(dir,fixture.id+'.md');fs.writeFileSync(file,fixture.text);c.fixtureSha256=sha256(file);p=await newWindow(run,run.page,file);p.on('pageerror',e=>result.errors.push(e.message));await p.bringToFront();await waitUntil(async()=>{const s=await snapshot(p);return s.text===fixture.text&&s.focus;},'exact fixture and native focus');
    await p.setViewportSize({width:fixture.width,height:760});c.viewportTransport='CDP viewport emulation; native OS window resizing unverified';
    await p.keyboard.press('Control+0');for(let z=100;z<fixture.zoom;z+=5)await p.keyboard.press('Control+=');await sleep(180);assert(await p.evaluate(z=>window.mpZoom.get()===z,fixture.zoom),'actual native zoom matches case');
    if(fixture.split){await p.locator('.mp-tb-item[data-mp-id="split"]').click({delay:65});await waitUntil(()=>p.evaluate(()=>window.mpSplit?._slave()&&document.querySelector('.mp-split-pane')?.getBoundingClientRect().width>0),'native split toolbar opens source pane');}
    await p.keyboard.press('Control+Home');assert((await snapshot(p)).focus,'native keyboard owns editor');
     await p.evaluate(()=>{window.__floatEvents=[];window.__floatPhase='glyph-entry';for(const type of ['mousedown','mousemove','mouseup','keydown','beforeinput','input','focusin','focusout','wheel'])document.addEventListener(type,e=>{if(type==='mousemove'&&!e.buttons)return;const v=window.mpEngine._view(),s=v.state.selection.main,box=e.target.closest?.('.mp-inline-float'),r=type==='wheel'&&box?box.getBoundingClientRect():null,z=window.mpZoom.get()/100;window.__floatEvents.push({type,key:e.key,data:e.data,trusted:e.isTrusted,inEditor:v.contentDOM.contains(e.target),inFloat:!!box,detail:e.detail,x:e.clientX,y:e.clientY,deltaX:e.deltaX,deltaY:e.deltaY,floatClient:r?{left:r.left+box.clientLeft*z,right:r.left+(box.clientLeft+box.clientWidth)*z,top:r.top+box.clientTop*z,bottom:r.top+(box.clientTop+box.clientHeight)*z}:undefined,phase:window.__floatPhase,at:performance.now(),selection:{anchor:s.anchor,head:s.head},focus:v.hasFocus&&document.hasFocus()});},{capture:true,passive:true});});
    const point=await p.evaluate(glyph=>{const v=window.mpEngine._view();const e=[...v.contentDOM.querySelectorAll('.mp-cm6-math .katex-html [data-typora-source-start],.mp-cm6-math-block .katex-html [data-typora-source-start]')].find(e=>e.textContent===glyph&&e.childElementCount===0&&e.getBoundingClientRect().width>0);if(!e)return null;const r=e.getBoundingClientRect();return{x:r.left+r.width*.8,y:r.top+r.height*.5,sourceStart:e.getAttribute('data-typora-source-start'),sourceEnd:e.getAttribute('data-typora-source-end')};},fixture.glyph);assert(point&&point.x>0&&point.y>0,'first visible rendered glyph');c.point=point;c.frames.push(await frame(p,dir,c.id+'-01-rendered',{allowMissingCaret:true}));
    const finishOpen = fixture.checkOverflow ? await watchPreviewWidth(p) : null;
    await p.mouse.click(point.x,point.y,{delay:65});await sleep(180);const opened=await snapshot(p);c.states.push({name:'opened',...opened});c.geometry=await geometry(p);c.frames.push(await frame(p,dir,c.id+'-02-opened',{allowMissingCaret:true}));
    const expected=fixture.text.indexOf(fixture.sourceNeedle||fixture.glyph,fixture.text.indexOf('$')+1)+1;c.expectedGlyphEndpoint=expected;
    assert(opened.text===fixture.text&&opened.focus&&opened.selection.head===expected,'glyph opens exact source endpoint and retains owner');assert(c.geometry.floats.length===1,'one active preview');
    if (finishOpen) {
      c.openWidth = await finishOpen();
      assert(c.openWidth.sawHidden, 'sampled the initial hidden preview');
      assert.equal(c.openWidth.baseline, 0, 'page starts without horizontal overflow');
      assert.equal(c.openWidth.peak, 0, 'opening a preview must never widen the whole editor');
    }
    if (fixture.checkOverflow === 'grow') {
      const finishGrowth = await watchPreviewWidth(p);
      const inserted = '+a'.repeat(80);
      await p.keyboard.insertText(inserted);
      await waitUntil(() => p.evaluate(() => document.querySelector('.mp-inline-float')?.style.visibility === 'visible'), 'wide preview settled');
      c.grownWidth = await finishGrowth();
      const grown = await geometry(p), preview = grown.floats[0];
      assert(preview.scrollWidth > preview.clientWidth, 'long preview keeps its local horizontal scrollbar');
      assert(c.grownWidth.reused, 'expanded formula reuses the same preview');
      await p.keyboard.press('Control+z');
      await waitUntil(async () => { const state = await snapshot(p); return state.text === fixture.text && state.focus && state.selection.head === expected; }, 'undo restores exact source and caret');
      assert(c.grownWidth.sawHidden, 'sampled the hidden reused preview');
      assert.equal(c.grownWidth.baseline, 0);
      assert.equal(c.grownWidth.peak, 0, 'growing a preview must never widen the whole editor');
    }
    const f=c.geometry.floats[0];c.violations=[];
    if(f.rect.left<f.bounds.left-1)c.violations.push('left edge outside text column');
    if(f.rect.right>f.bounds.right+1)c.violations.push('right edge outside text column');
    if(f.rect.width>f.bounds.right-f.bounds.left+1)c.violations.push('frame wider than visible text column');
    if(f.glyphs.some(g=>g.rect.top<f.rect.top-1||g.rect.bottom>f.rect.top+(f.clientTop+f.clientHeight)*c.geometry.zoom/100+1))c.violations.push('vertical formula glyph clipped');
    if(f.overflowY!=='hidden'||f.scrollHeight>f.clientHeight)c.violations.push('preview must expand to its full content height without vertical scrolling');
    if(Math.abs(f.rect.top-f.legacyTop)>67.2+1)c.violations.push('avoidance exceeds 67.2 viewport CSS pixels');
    if(f.placement==='overlay'&&Math.abs(f.rect.top-f.legacyTop)>1)c.violations.push('cover fallback differs from original anchor');
    if(f.placement!=='overlay'&&c.geometry.nextParagraph&&f.rect.top<c.geometry.nextParagraph.bottom&&f.rect.bottom>c.geometry.nextParagraph.top)c.violations.push('safe placement covers next paragraph');
    if(f.visibility!=='visible')c.violations.push('preview is not visible');
    if(fixture.placement&&f.placement!==fixture.placement)c.violations.push('blocked nearby bands must use the original covering position');
    await p.keyboard.insertText('R');await sleep(90);const edited=await snapshot(p);assert(edited.focus&&edited.text===fixture.text.slice(0,expected)+'R'+fixture.text.slice(expected),'immediate input exact source');await p.keyboard.press('Control+z');await sleep(100);const undo=await snapshot(p);assert(undo.focus&&undo.text===fixture.text,'layout never changes undo history');
    await p.keyboard.press('Control+y');await p.keyboard.insertText('1');await sleep(100);const redo=await snapshot(p);assert(redo.focus&&redo.text===fixture.text.slice(0,expected)+'R1'+fixture.text.slice(expected),'redo immediate input retains owner');c.states.push({name:'redo-immediate-input',...redo});c.frames.push(await frame(p,dir,c.id+'-03-redo-immediate-input',{allowMissingCaret:true}));c.events=await p.evaluate(()=>window.__floatEvents);assert(c.events.some(e=>e.type==='mousedown'&&e.trusted)&&c.events.some(e=>e.type==='beforeinput'&&e.trusted&&e.inEditor),'trusted actions self-proved');
    assert(!c.violations.length,c.violations.join('; '));
    const stableText=redo.text,stableSel=redo.selection,g1=await geometry(p),ff=g1.floats[0];
    if(ff.scrollWidth>ff.clientWidth+2){
     assert(ff.overflowX==='auto'||ff.overflowX==='scroll','oversized formula has local overflow');
     const z=g1.zoom/100,trackTop=ff.rect.top+(ff.clientTop+ff.clientHeight)*z,trackBottom=ff.rect.bottom-ff.borderBottom*z;assert(trackBottom-trackTop>=2,'real scrollbar track is visible');
     const thumb=ff.rect.width*ff.clientWidth/ff.scrollWidth,start={x:ff.rect.left+Math.max(8,thumb*.45),y:(trackTop+trackBottom)/2},end={x:ff.rect.right-12,y:(trackTop+trackBottom)/2};
     await p.evaluate(()=>{window.__floatPhase='scrollbar-drag';});await p.mouse.move(start.x,start.y);await p.mouse.down({clickCount:1});for(let i=1;i<=12;i++){await p.mouse.move(start.x+(end.x-start.x)*i/12,start.y);await sleep(20);}await p.mouse.up();await sleep(100);
     const dragged=await snapshot(p),gg=await geometry(p);c.states.push({name:'scrollbar-drag',...dragged});c.scrollbar={start,end,steps:12,before:ff.scrollLeft,after:gg.floats[0]?.scrollLeft,beforeGeometry:g1,afterGeometry:gg,input:'CDP native mouse down, 12 moves, up; browser scrollbar may consume events before DOM delivery'};c.frames.push(await frame(p,dir,c.id+'-04-scrollbar-drag',{allowMissingCaret:true}));
     assert(gg.floats[0]?.scrollLeft>ff.scrollLeft+5,'native scrollbar drag actually scrolls preview');assert(dragged.text===stableText&&dragged.focus&&JSON.stringify(dragged.selection)===JSON.stringify(stableSel),'scrollbar reading preserves source caret and owner');assert(gg.scroller.scrollLeft===g1.scroller.scrollLeft,'scrolling preview leaves page scroll unchanged');
     await p.keyboard.insertText('X');await sleep(90);const immediate=await snapshot(p);assert(immediate.focus&&immediate.text===stableText.slice(0,stableSel.head)+'X'+stableText.slice(stableSel.head),'immediate input after scrollbar stays at exact source caret');await p.keyboard.press('Control+z');await sleep(100);assert((await snapshot(p)).text===stableText,'scrollbar never creates an undo step');
      const after=await geometry(p),r=after.floats[0].rect;c.wheelBefore=after;await p.evaluate(()=>{window.__floatPhase='scroll-end';});await p.mouse.move(r.left+r.width*.5,r.top+10);await p.mouse.wheel(10000,0);await sleep(120);c.events=await p.evaluate(()=>window.__floatEvents);const wheelEvent=c.events.findLast(e=>e.type==='wheel'&&e.phase==='scroll-end');c.wheelInput=wheelEvent;assert(wheelEvent?.trusted&&wheelEvent.inFloat&&wheelEvent.floatClient&&wheelEvent.x> wheelEvent.floatClient.left&&wheelEvent.x< wheelEvent.floatClient.right&&wheelEvent.y> wheelEvent.floatClient.top&&wheelEvent.y< wheelEvent.floatClient.bottom,'actual native wheel hits preview content rather than scrollbar');c.scrollEnd=await geometry(p);const atEnd=c.scrollEnd.floats[0];assert(Math.abs(atEnd.scrollLeft-(atEnd.scrollWidth-atEnd.clientWidth))<=2,'native local wheel reaches formula end');const zGlyph=atEnd.glyphs.find(g=>g.text==='z');if(zGlyph)assert(zGlyph.rect.left>=atEnd.rect.left-1&&zGlyph.rect.right<=atEnd.rect.right+1,'last formula glyph remains readable at scroll end');c.frames.push(await frame(p,dir,c.id+'-04b-scroll-end',{allowMissingCaret:true}));await p.mouse.wheel(-10000,0);await sleep(120);c.scrollBeginning=await geometry(p);assert(c.scrollBeginning.floats[0].scrollLeft===0,'native wheel restores preview beginning');
    }
    const aGlyph=await p.evaluate(()=>{const e=[...document.querySelectorAll('.mp-inline-float .katex-html [data-typora-source-start]')].find(e=>e.textContent==='a'&&e.childElementCount===0&&e.getBoundingClientRect().width>0);if(!e)return null;const r=e.getBoundingClientRect();return{x:r.left+r.width*.8,y:r.top+r.height*.5};});
    if(fixture.glyph==='a'){
     assert(aGlyph,'visible first preview glyph');await p.mouse.click(aGlyph.x,aGlyph.y,{delay:65});await sleep(100);const ss=await snapshot(p);assert(ss.focus&&ss.selection.head===expected&&ss.selection.anchor===expected&&ss.text===stableText,'preview glyph click keeps independent source endpoint');
     const bGlyph=await p.evaluate(()=>{const e=[...document.querySelectorAll('.mp-inline-float .katex-html [data-typora-source-start]')].find(e=>e.textContent==='b'&&e.childElementCount===0&&e.getBoundingClientRect().width>0);if(!e)return null;const r=e.getBoundingClientRect();return{x:r.left+r.width*.8,y:r.top+r.height*.5};});assert(bGlyph,'visible next preview glyph');await p.keyboard.down('Shift');try{await p.mouse.click(bGlyph.x,bGlyph.y,{delay:65});}finally{await p.keyboard.up('Shift');}await sleep(100);
     const shifted=await snapshot(p),bEnd=stableText.indexOf('b',expected)+1;assert(shifted.focus&&shifted.text===stableText&&shifted.selection.anchor===expected&&shifted.selection.head===bEnd,'Shift plus preview click preserves original source anchor');c.states.push({name:'shift-preview-click',...shifted});c.frames.push(await frame(p,dir,c.id+'-05-shift-preview-click',{allowMissingCaret:true}));
    }
    const beforeWheel=await snapshot(p);await p.mouse.move(30,600);await p.mouse.wheel(0,10000);await sleep(150);const away=await snapshot(p),awayGeometry=await geometry(p);assert(away.scrollTop>beforeWheel.scrollTop+200,'native wheel actually leaves formula');assert(away.text===beforeWheel.text&&away.focus&&JSON.stringify(away.selection)===JSON.stringify(beforeWheel.selection),'reading preserves source and selection');assert(awayGeometry.floats.every(f=>f.visibility==='hidden'||f.rect.bottom<0||f.rect.top>awayGeometry.viewport.height),'no visible stale preview after anchor leaves viewport');c.scrolledAway=awayGeometry;
    await p.mouse.wheel(0,-10000);await sleep(180);const back=await snapshot(p),backGeometry=await geometry(p);assert(back.text===beforeWheel.text&&back.focus&&JSON.stringify(back.selection)===JSON.stringify(beforeWheel.selection),'scroll back keeps exact owner and selection');assert(backGeometry.floats.length===1&&backGeometry.floats[0].visibility==='visible','preview recovers when source anchor returns');assert(backGeometry.floats[0].rect.left>=backGeometry.floats[0].bounds.left-1&&backGeometry.floats[0].rect.right<=backGeometry.floats[0].bounds.right+1,'scroll back reapplies same text bounds');
    await p.evaluate(()=>{window.__resizeFloat=window.mpEngine._view().dom.querySelector('.mp-inline-float');});
    await p.setViewportSize({width:600,height:760});await sleep(180);const resized=await snapshot(p),resizedGeometry=await geometry(p);c.resize=resizedGeometry;c.frames.push(await frame(p,dir,c.id+'-06-resized',{allowMissingCaret:true}));assert(resized.text===back.text&&resized.focus&&JSON.stringify(resized.selection)===JSON.stringify(back.selection),'viewport resize keeps source selection');const rf=resizedGeometry.floats[0];assert(rf&&rf.visibility==='visible','existing preview stays visible after resize');
    assert(await p.evaluate(()=>window.__resizeFloat===window.mpEngine._view().dom.querySelector('.mp-inline-float')),'resize retains the same mounted preview');assert.deepEqual(rf.style,backGeometry.floats[0].style,'resize performs no placement writes');
    const lo=Math.min(resized.selection.anchor,resized.selection.head),hi=Math.max(resized.selection.anchor,resized.selection.head);
    await p.keyboard.insertText('T');await sleep(180);const resizedInput=await snapshot(p),inputGeometry=await geometry(p);c.resizeInput=inputGeometry;c.frames.push(await frame(p,dir,c.id+'-07-resize-input',{allowMissingCaret:true}));
    assert(resizedInput.focus&&resizedInput.text===resized.text.slice(0,lo)+'T'+resized.text.slice(hi),'input after resize replaces the exact source selection');const inf=inputGeometry.floats[0];assert(inf&&inf.visibility==='visible'&&inf.rect.left>=inf.bounds.left-1&&inf.rect.right<=inf.bounds.right+1,'actual formula edit places a new preview inside the current column');assert(Math.abs(inf.rect.top-inf.legacyTop)<=67.2+1,'fresh preview after resize respects the distance cap');
    await p.setViewportSize({width:fixture.width,height:760});await sleep(180);const wider=await snapshot(p),wideGeometry=await geometry(p);c.widened=wideGeometry;const wf=wideGeometry.floats[0];assert(wider.text===resizedInput.text&&wider.focus&&JSON.stringify(wider.selection)===JSON.stringify(resizedInput.selection),'widening retains source selection');assert(wf&&wf.visibility==='visible','preview stays visible after widening');assert.deepEqual(wf.style,inf.style,'widening performs no placement writes');c.events=await p.evaluate(()=>window.__floatEvents);c.status='pass';
   }catch(e){c.status='fail';c.error=e.message;if(p)try{c.failureState=await snapshot(p);c.failureGeometry=await geometry(p);c.frames.push(await frame(p,dir,c.id+'-failure',{allowMissingCaret:true}));}catch(x){c.captureError=x.message;}}finally{if(p){c.events=await p.evaluate(()=>window.__floatEvents||[]).catch(()=>c.events||[]);await p.close().catch(()=>{});}}
   fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(result,null,2));console.log(c.status.toUpperCase()+' '+c.id+(c.error?': '+c.error:''));
  }
 }catch(e){result.fatal=e.message;}finally{if(run)result.cleanup=await run.cleanup();release();result.finishedAt=new Date().toISOString();result.passed=result.cases.length>0&&result.cases.every(c=>c.status==='pass')&&!result.fatal&&!result.errors.length&&!result.cleanup?.residual.length;fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({passed:result.passed,cases:result.cases.map(c=>({id:c.id,status:c.status,error:c.error})),errors:result.errors,fatal:result.fatal,cleanup:result.cleanup,out:dir}));}
 if(!result.passed)process.exitCode=1;
}
if(require.main===module)main().catch(e=>{console.error(e.stack);process.exitCode=1;});
module.exports={main,geometry};
