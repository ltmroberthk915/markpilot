'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {args,launch,acquireSlot,sha256}=require('./lifecycle.cjs');
const {outputDir,snapshot,waitUntil,newWindow,recorder}=require('./harness.cjs');
const raw='\ufeff/* Synthetic CSS license 中文 */\r\n:root { --bg-color:#f7f1e3; --text-color:#4d443a; --primary-color:#306790; }\r\n#write h1 { color:#774422; }\r\n';
const sample=Array.from({length:6},(_,i)=>'#'.repeat(i+1)+' H'+(i+1)+' Heading\n\n').join('')+'Body *italic* **bold** and `code`.\n\n$a+b=c$\n\n~~~txt\ncode sample\n~~~\n\n| A | B |\n| --- | --- |\n| alpha | beta |\n';
const sectionTab=(p,id)=>p.locator('.mp-settings [role="tab"][data-settings-tab="'+id+'"]');
async function expectSection(p,id,{focused=false}={}){
 const panel=p.locator('.mp-settings'),tab=sectionTab(p,id);
 assert.equal(await panel.getAttribute('data-section'),id);
 assert.equal(await tab.getAttribute('aria-selected'),'true');
 assert.equal(await panel.getByRole('tabpanel').count(),1,'one visible settings section');
 assert.equal(await panel.getByRole('tabpanel').getAttribute('id'),await tab.getAttribute('aria-controls'));
 if(focused)assert(await tab.evaluate(el=>el===document.activeElement),'focus follows the selected keyboard tab');
}
async function selectSection(p,id){
 await sectionTab(p,id).click({delay:65});
 await expectSection(p,id);
}
async function settings(p,section='theme'){
 await p.locator('.mp-toolbar [data-mp-id="more"]').click({delay:65});
 await p.getByRole('menu',{name:'更多'}).locator('[role="menuitem"][data-mp-menu="settings"]').click({delay:65});
 await expectSection(p,'general',{focused:true});
 if(section!=='general')await selectSection(p,section);
 return p.locator('.mp-settings');
}
async function editFont(p,role,value){
 const input=p.locator('#mp-font-'+role);
 await input.click({delay:60});await p.keyboard.press('Control+a');await p.keyboard.insertText(value);
 assert.equal(await input.inputValue(),value);
 await p.keyboard.press('Tab');
 await waitUntil(()=>p.evaluate(({role,value})=>window.mpExtras.fontPreferences()[role]===value,{role,value}),role+' font committed');
}
async function themeState(p){
 return p.evaluate(()=>({id:document.documentElement.dataset.editorTheme,mode:document.documentElement.dataset.mode,
   stored:localStorage.getItem('editor-theme'),valid:window.mpTheme.has(document.documentElement.dataset.editorTheme),
   imported:document.documentElement.hasAttribute('data-mp-user-theme'),bg:getComputedStyle(document.body).backgroundColor}));
}
function assertImported(state){
 assert.equal(state.bg,'rgb(247, 241, 227)');assert(state.imported);
 assert(state.valid);assert.equal(state.id,state.stored);
}
async function bg(p){return p.evaluate(()=>getComputedStyle(document.body).backgroundColor);}
(async()=>{
 const o=args(process.argv.slice(2)),dir=outputDir(o.out,'appearance'),release=acquireSlot();let run;
 const result={schema:1,suite:'appearance-workflows',startedAt:new Date().toISOString(),probeSha256:sha256(__filename),cases:[],frames:[],errors:[]};
 const file=path.join(dir,'sample.md'),source=path.join(dir,'主题 import.css'),other=path.join(dir,'other.md');fs.writeFileSync(file,sample);fs.writeFileSync(other,'Other document\n');fs.writeFileSync(source,raw);
 const record=recorder(dir,result),check=async(id,fn)=>{await record(id,fn);if(result.cases.at(-1).status==='fail')throw new Error('Stopped at first failed case: '+id);},capture=async(p,name)=>{const f=path.join(dir,name+'.png');await p.screenshot({path:f});result.frames.push({file:path.basename(f),sha256:sha256(f)});};
 const watch=p=>p.on('pageerror',e=>result.errors.push(e.message));
 let p,q,profile;
 try{
  run=await launch({...o,settings:{restoreLast:false,theme:'light',autosaveEnabled:false},keepProfile:true},file,dir,{MP_TEST_THEME_CSS:source,MP_TEST_THEME_PICK_DELAY_MS:'900'});p=run.page;watch(p);profile=run.profile;result.artifact=run.metadata;
  await check('copy-exact-css-and-apply-before-and-after-reload',async trace=>{
   const panel=await settings(p),originalPanel=await panel.elementHandle(),install=panel.locator('#mp-theme-install');
   await install.click({delay:65});
   await selectSection(p,'layout');
   assert(await install.isDisabled(),'navigation must occur while the file picker is pending');
   await waitUntil(async()=>await install.isEnabled()&&await bg(p)==='rgb(247, 241, 227)','completed import and applied background');
   assert(await originalPanel.evaluate(el=>el.isConnected),'late import preserves the settings panel');
   await expectSection(p,'layout');await selectSection(p,'theme');
   const native=await p.evaluate(()=>window.mpHost.themeRead());assert(native.ok&&native.theme);const target=path.join(profile,'themes',native.theme.file);assert.deepEqual(fs.readFileSync(target),Buffer.from(raw));assert.equal(native.theme.bytes,Buffer.byteLength(raw));
   trace.push({beforeReload:await bg(p),bytes:native.theme.bytes,sha256:sha256(target),revision:native.revision});await capture(p,'theme-imported');await p.keyboard.press('Escape');
   await p.reload();await p.waitForFunction(()=>!!window.mpExtras?.refreshAppearance);await waitUntil(async()=>await bg(p)==='rgb(247, 241, 227)','reload retains CSS colors');trace.push({afterReload:await bg(p)});assert.equal((await snapshot(p)).text,sample);return{rawCopyExact:true};
  });
  await check('native-light-dark-toggle-and-unknown-palette-keep-imported-css',async trace=>{
   const initial=await themeState(p);assertImported(initial);
   let previous=initial;
   for(let i=0;i<2;i++){
    await p.locator('.mp-toolbar [data-mp-id="theme-toggle"]').click({delay:65});
    const current=await themeState(p);assertImported(current);
    assert.equal(current.mode,previous.mode==='dark'?'light':'dark');assert.notEqual(current.id,previous.id);
    trace.push({route:'toolbar',id:current.id,mode:current.mode,color:current.bg});previous=current;
   }
   assert.equal(previous.id,initial.id);
   // The main-process input hook delivers the actual Electron menu accelerator.
   // Focus a settings tab so the hook's accompanying char cannot enter Markdown.
   await settings(p);const hostInitial=await p.evaluate(()=>window.mpHost.themeGet());
   for(const dark of [!hostInitial.dark,hostInitial.dark]){
    assert(await sectionTab(p,'theme').evaluate(el=>el===document.activeElement));
    const key=await p.evaluate(()=>window.mpHost.recentTestSendKey({keyCode:'L',modifiers:['control','shift']}));
    assert(key.ok&&key.focused,'native accelerator acquired the owning window');
    await waitUntil(async()=>{const h=await p.evaluate(()=>window.mpHost.themeGet());
     return h.dark===dark&&(await themeState(p)).mode===(dark?'dark':'light');},'native menu changed both host and renderer mode');
    const current=await themeState(p);assertImported(current);assert.equal((await snapshot(p)).text,sample);
    trace.push({route:'native Ctrl+Shift+L',id:current.id,mode:current.mode,color:current.bg});
   }
   await p.keyboard.press('Escape');
   await p.evaluate(()=>localStorage.setItem('editor-theme','retired-palette'));await p.reload();
   await p.waitForFunction(()=>!!window.mpExtras?.userThemeInfo);
   await waitUntil(async()=>{const s=await themeState(p);return s.valid&&s.imported&&s.bg==='rgb(247, 241, 227)';},'unknown palette fallback preserves custom CSS');
   const recovered=await themeState(p);assertImported(recovered);assert.notEqual(recovered.id,'retired-palette');
   return{toolbarToggles:2,nativeToggles:2,fallback:recovered.id};
  });
  await check('valid-last-css-declaration-and-comment-preserve-readable-colors',async trace=>{
   const extraSource=fs.readFileSync(path.resolve(__dirname,'../../dsh-markpilot/src-cm6/extras.js'),'utf8');
   const start=extraSource.indexOf('  function extractThemeVars('),end=extraSource.indexOf('  /* 【版式守卫',start);
   assert(start>=0&&end>start,'CSSOM parser fixture must use the actual source function');
   const extract=extraSource.slice(start,end);
   const fixtures=[
    [':root{--text-color:#4d443a}','--text-color','#4d443a'],
    ['/* --text-color:#fafafa; */ :root{--text-color:#4d443a;}','--text-color','#4d443a'],
    ['@media screen{@supports(display:block){:root{--primary-color:#774422}}}:root{--primary-color:#112233}','--primary-color','#774422'],
    [':root{--text-color:#111;--text-color:#4d443a!important;--text-color:#222}.later{--text-color:#333}','--text-color','#4d443a'],
    [':root{--marker:"x;y{z}";--text-color:#4d443a}','--marker','"x;y{z}"'],
   ];
   for(const [css,key,value]of fixtures){const parsed=await p.evaluate('('+extract+')('+JSON.stringify(css)+')');assert.equal(parsed[key],value);trace.push({realBrowserCssom:true,css,key,actual:parsed[key]});}
   const compact='/* --text-color:#ffffff; */ :root{--bg-color:#f7f1e3;--text-color:#4d443a} #write h1{color:#774422}';
   fs.writeFileSync(source,compact);await settings(p);await p.locator('#mp-theme-install').click({delay:65});await waitUntil(()=>p.evaluate(()=>window.mpExtras.userThemeInfo().bytes===new TextEncoder().encode('/* --text-color:#ffffff; */ :root{--bg-color:#f7f1e3;--text-color:#4d443a} #write h1{color:#774422}').length),'compact theme imported');
   const colors=await p.evaluate(()=>({bg:getComputedStyle(document.body).backgroundColor,body:getComputedStyle(document.querySelector('.cm-content')).color,panel:getComputedStyle(document.querySelector('.mp-settings')).color}));trace.push(colors);assert.equal(colors.bg,'rgb(247, 241, 227)');assert.equal(colors.body,'rgb(77, 68, 58)');assert.equal(colors.panel,'rgb(77, 68, 58)');await capture(p,'theme-minified');await p.keyboard.press('Escape');fs.writeFileSync(source,raw);return{lastDeclarationRead:true,commentIgnored:true};
  });
  await check('roles-independent-ui-math-and-source-unchanged',async trace=>{
   await settings(p,'theme');const beforeUI=await p.locator('.mp-settings').evaluate(el=>getComputedStyle(el).fontFamily);
   const roles={body:'Arial',h1:'Georgia',h2:'Verdana',h3:'Consolas',h4:'Arial',h5:'Georgia',h6:'Verdana',italic:'Consolas',bold:'Tahoma',code:'Consolas'};
   for(const[id,value]of Object.entries(roles)){await editFont(p,id,value);trace.push({role:id,value:await p.locator('#mp-font-'+id).inputValue()});}
   const persisted=await p.evaluate(()=>window.mpHost.fontRead());assert(persisted.ok);
   for(const [id,value]of Object.entries(roles))assert.equal(persisted.value[id],value,'stored '+id);
   assert.equal(await p.locator('.mp-settings').evaluate(el=>getComputedStyle(el).fontFamily),beforeUI,'document font does not change settings font');
   const inputPaint=await p.locator('#mp-font-h1').evaluate(el=>({bg:getComputedStyle(el).backgroundColor,fg:getComputedStyle(el).color}));trace.push({inputPaint});assert.equal(inputPaint.bg,await bg(p),'font input remains readable when a theme supplies only background and foreground');assert.equal(inputPaint.fg,'rgb(77, 68, 58)');
   const styles=await p.evaluate(()=>{const root=document.querySelector('.cm-content');const read=el=>el&&getComputedStyle(el).fontFamily;return{body:read(root),headings:[1,2,3,4,5,6].map(n=>read(document.querySelector('.mp-h'+n))),math:[...document.querySelectorAll('.katex .mord')].map(read).filter(Boolean)};});
   assert(styles.body.includes('Arial'));for(let i=0;i<6;i++)assert(styles.headings[i].includes(roles['h'+(i+1)]),'heading '+(i+1));assert(styles.math.some(f=>f.includes('KaTeX')));trace.push(styles);
   assert.equal((await snapshot(p)).text,sample);assert.equal(fs.readFileSync(file,'utf8'),sample);await capture(p,'font-roles');await p.keyboard.press('Escape');return{roles,unchangedSource:true};
  });
  await check('shared-window-field-merges-and-theme-removal',async trace=>{
   q=await newWindow(run,p,other);watch(q);await waitUntil(()=>q.evaluate(()=>window.mpExtras.fontPreferences().body==='Arial'),'new window font restoration');
   await q.bringToFront();await settings(q);await editFont(q,'h4','Tahoma');
   await p.bringToFront();await settings(p);
   await waitUntil(async()=>await p.locator('#mp-font-h4').inputValue()==='Tahoma','other window displays the font changed through settings');
   await editFont(p,'h5','Consolas');
   await waitUntil(async()=>await q.locator('#mp-font-h5').inputValue()==='Consolas','already-open settings reflect the peer edit');
   // Two distinct pending host writes exercise merging independently of which OS window has keyboard focus.
   const writes=await Promise.all([p.evaluate(()=>window.mpHost.fontSave({h2:'Tahoma'})),q.evaluate(()=>window.mpHost.fontSave({h3:'Georgia'}))]);assert(writes.every(r=>r.ok));
   assert.notEqual(writes[0].revision,writes[1].revision);
   for(const page of [p,q])await waitUntil(()=>page.evaluate(()=>{
    const fonts=window.mpExtras.fontPreferences();
    return fonts.h2==='Tahoma'&&fonts.h3==='Georgia'&&document.querySelector('#mp-font-h2').value==='Tahoma'&&document.querySelector('#mp-font-h3').value==='Georgia';
   }),'both open settings display the merged fields');
   await waitUntil(async()=>await bg(q)==='rgb(247, 241, 227)','other window custom color');
   await q.bringToFront();await q.locator('#mp-theme-remove').click({delay:65});
   for(const page of [p,q])await waitUntil(()=>page.evaluate(()=>!window.mpExtras.userThemeInfo().name&&
    !document.documentElement.hasAttribute('data-mp-user-theme')&&document.querySelector('#mp-theme-remove').disabled),'theme removal shown in both windows');
   assert.equal((await snapshot(p)).text,sample);assert.equal((await snapshot(q)).text,'Other document\n');
   trace.push({revisions:writes.map(r=>r.revision)});await q.close();q=null;await p.bringToFront();await p.keyboard.press('Escape');return{merged:true};
  });
  await check('late-import-completion-cannot-reopen-closed-settings',async()=>{
   fs.writeFileSync(source,raw);await settings(p);const before=await p.evaluate(()=>window.mpHost.themeRead());
   await p.locator('#mp-theme-install').click({delay:65});assert(await p.locator('#mp-theme-install').isDisabled());
   await p.keyboard.press('Escape');assert.equal(await p.locator('.mp-settings').count(),0);
   assert.equal((await p.evaluate(()=>window.mpHost.themeRead())).revision,before.revision,'settings closed while import was still pending');
   await waitUntil(async()=>(await p.evaluate(()=>window.mpHost.themeRead())).revision>before.revision&&
    (await themeState(p)).imported,'delayed import committed and rendered');
   assert.equal(await p.locator('.mp-settings').count(),0);assert.equal((await snapshot(p)).text,sample);return{closedRemainsClosed:true};
  });
  await check('font-fixed-css-locks-and-removal-restores-preferences',async()=>{
   fs.writeFileSync(source,raw+'\n@media screen { #write h1 { font:700 30px Georgia; } }\n');await settings(p);await p.locator('#mp-theme-install').click({delay:65});await waitUntil(()=>p.evaluate(()=>window.mpExtras.userThemeInfo().fontsLocked),'theme font lock');
   await expectSection(p,'theme');
   const fields=p.locator('.mp-settings [data-font-role]'),presets=p.locator('.mp-settings [data-font-preset]');
   assert.equal(await fields.count(),10);assert.equal(await presets.count(),10);
   for(const control of [...await fields.all(),...await presets.all()])assert(await control.isDisabled());
   assert(await p.locator('#mp-font-reset').isDisabled());await p.locator('#mp-font-body').scrollIntoViewIfNeeded();await capture(p,'font-lock');
   const samePanel=await p.locator('.mp-settings').elementHandle();await p.locator('#mp-theme-remove').click({delay:65});
   await waitUntil(()=>p.evaluate(()=>!window.mpExtras.userThemeInfo().name),'removed');
   assert(await samePanel.evaluate(el=>el.isConnected),'removing a theme retains the same settings panel');await expectSection(p,'theme');
   for(const control of [...await fields.all(),...await presets.all()])assert(await control.isEnabled());
   assert.equal(await p.locator('#mp-font-body').inputValue(),'Arial');assert.equal(await p.locator('#mp-font-h2').inputValue(),'Tahoma');
   await p.keyboard.press('Escape');return{preferencesPreserved:true,panelRetained:true};
  });
  await check('invalid-css-preserves-active-copy-and-settings-identity',async()=>{
   fs.writeFileSync(source,raw);await settings(p);await p.locator('#mp-theme-install').click({delay:65});await waitUntil(async()=>await bg(p)==='rgb(247, 241, 227)','installed again');
   const before=fs.readFileSync(path.join(profile,'themes','active.json'),'utf8'),installed=await p.evaluate(()=>window.mpHost.themeRead());
   const copy=path.join(profile,'themes',installed.theme.file),copyBefore=fs.readFileSync(copy);
   const identity=await p.locator('.mp-settings').elementHandle();fs.writeFileSync(source,'');await p.locator('#mp-theme-install').click({delay:65});
   await waitUntil(()=>p.locator('.mp-toast').innerText().then(t=>t.includes('没有可用')),'invalid-theme error');
   assert.equal(fs.readFileSync(path.join(profile,'themes','active.json'),'utf8'),before);assert.deepEqual(fs.readFileSync(copy),copyBefore);
   assert(await identity.evaluate(el=>el.isConnected));assert.equal(await bg(p),'rgb(247, 241, 227)');await p.keyboard.press('Escape');return{unchangedManifest:true};
  });
  await check('navigation-keyboard-mouse-combinations-and-slider-drag',async trace=>{
   await settings(p,'layout');const slider=p.locator('input[data-p="pageWidth"]');const box=await slider.boundingBox(),before=await slider.inputValue();await p.mouse.move(box.x+box.width*.5,box.y+box.height*.5);await p.mouse.down();for(let i=1;i<=6;i++)await p.mouse.move(box.x+box.width*(.5+i*.05),box.y+box.height*.5);await p.mouse.up();
   const after=await slider.inputValue();assert.notEqual(after,before);assert.equal(await p.evaluate(()=>window.mpEngine.prefs().pageWidth),Number(after));
   await slider.press('ArrowLeft');const value=await slider.inputValue();
   assert.equal(Number(value),Number(after)-Number(await slider.getAttribute('step')));assert.equal(await p.evaluate(()=>window.mpEngine.prefs().pageWidth),Number(value));
   await selectSection(p,'layout');
   for(const [key,to]of [['ArrowDown','interface'],['ArrowDown','reading'],['ArrowUp','interface'],['ArrowUp','layout']]){
    await p.keyboard.press(key);await expectSection(p,to,{focused:true});
   }
   await capture(p,'settings-layout');await p.keyboard.press('Escape');
   await p.keyboard.press('Control+Home');await p.keyboard.down('Shift');await p.keyboard.press('ArrowRight');await p.keyboard.up('Shift');const s=await snapshot(p);assert(s.selection.anchor!==s.selection.head);assert.equal(s.text,sample);trace.push({before,after,value,selected:s.selection});return{fiveChannels:true};
  });
  await check('theme-style-changes-preserve-undo-redo-and-real-save',async()=>{
   await p.keyboard.press('Control+End');await p.keyboard.insertText('TAIL');const expected=sample+'TAIL';assert.equal((await snapshot(p)).text,expected);
   await settings(p,'theme');await editFont(p,'body','Verdana');await p.keyboard.press('Escape');
   await p.keyboard.press('Control+z');assert.equal((await snapshot(p)).text,sample);await p.keyboard.press('Control+y');assert.equal((await snapshot(p)).text,expected);
   await p.keyboard.press('Control+s');await waitUntil(()=>fs.readFileSync(file).equals(Buffer.from(expected)),'exact saved bytes');return{savedBytes:Buffer.byteLength(expected)};
  });
  await check('delete-original-and-restart-real-process-same-profile',async trace=>{
   fs.unlinkSync(source);trace.push({before:await p.evaluate(()=>window.mpHost.themeRead())});result.firstCleanup=await run.cleanup();assert.deepEqual(result.firstCleanup.residual,[]);run=null;
   run=await launch({...o,profilePath:profile,keepProfile:true},file,dir,{MP_TEST_THEME_CSS:'',MP_TEST_THEME_PICK_DELAY_MS:'900'});p=run.page;watch(p);result.restartedArtifact=run.metadata;
   await waitUntil(async()=>await bg(p)==='rgb(247, 241, 227)','real process restart after deleting source');
   const restored=await p.evaluate(()=>window.mpHost.themeRead());assert(restored.ok&&restored.theme);
   assert.deepEqual(fs.readFileSync(path.join(profile,'themes',restored.theme.file)),Buffer.from(raw));
   assert.equal(await p.evaluate(()=>window.mpExtras.fontPreferences().body),'Verdana');assert.equal((await snapshot(p)).text,sample+'TAIL');
   assert(!fs.existsSync(source));return{sameProfile:true,originalAbsent:true};
  });
  await check('canceled-import-does-not-rebuild-or-change-section',async()=>{
   const panel=await settings(p),el=await panel.elementHandle(),before=await p.evaluate(()=>window.mpHost.themeRead());
   const button=panel.locator('#mp-theme-install');await button.click({delay:65});assert(await button.isDisabled(),'cancel test entered the pending picker');
   await waitUntil(()=>button.isEnabled(),'canceled picker finished');
   assert(await el.evaluate(el=>el.isConnected));await expectSection(p,'theme');
   const after=await p.evaluate(()=>window.mpHost.themeRead());assert.equal(after.revision,before.revision);
   assert.match(before.theme.sha256,/^[a-f0-9]{64}$/);assert.equal(after.theme.sha256,before.theme.sha256);assert.equal(await bg(p),'rgb(247, 241, 227)');
   await p.keyboard.press('Escape');return{panelRetained:true};
  });
  await check('corrupt-managed-css-reports-error-without-cache-resurrection',async()=>{
   const t=await p.evaluate(()=>window.mpHost.themeRead()),manifest=fs.readFileSync(path.join(profile,'themes','active.json'));
   const damaged=path.join(profile,'themes',t.theme.file);fs.writeFileSync(damaged,'corrupt');
   await p.reload();await p.waitForFunction(()=>!!window.mpExtras?.userThemeInfo);
   await waitUntil(()=>p.locator('.mp-toast').innerText().then(t=>t.includes('校验失败')),'corrupt-theme message');
   assert.equal(await p.evaluate(()=>document.documentElement.hasAttribute('data-mp-user-theme')),false);
   assert.notEqual(await bg(p),'rgb(247, 241, 227)');assert.deepEqual(fs.readFileSync(damaged),Buffer.from('corrupt'));
   assert.deepEqual(fs.readFileSync(path.join(profile,'themes','active.json')),manifest);
   assert.equal((await snapshot(p)).text,sample+'TAIL');return{diskNotOverwritten:true};
  });
 }catch(e){result.fatal=e.stack;}
 finally{if(run){result.cleanup=await run.cleanup();}release();result.passed=result.cases.length===13&&result.cases.every(c=>c.status==='pass')&&!result.errors.length&&!result.fatal;result.finishedAt=new Date().toISOString();fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({passed:result.passed,cases:result.cases.map(c=>({id:c.id,status:c.status,error:c.error})),fatal:result.fatal,errors:result.errors,out:dir}));if(!result.passed)process.exitCode=1;}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
