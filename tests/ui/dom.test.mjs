import test from 'node:test';
import {JSDOM} from 'jsdom';
import {webcrypto} from 'node:crypto';
import {TextDecoder, TextEncoder} from 'node:util';
import assert from 'node:assert/strict';
import {widgetHtml} from '../../lib/widget.ts';
import {verificationWidgetHtml} from '../../lib/verification-widget.ts';
import {createItemWidgetHost,itemRow} from '../helpers/item-widget-host.mjs';
// Created IDs are derived with SubtleCrypto, which completes on the libuv pool; a timer turn lets it finish.
const settle=async()=>{for(let turn=0;turn<5;turn++)await new Promise(resolve=>setTimeout(resolve,20));};
// Assertions after a write read the Item the store holds, not the fixture object the write left unchanged.
const itemOf=async(f,id)=>(await f.readItems()).find(item=>item.id===id);
// Item writes are checked by the change they make: the expected fields of one recorded change.
const changeOf=(r,index=0)=>itemChanges(r)[index];
function assertChange(r,expected,index=0){const c=changeOf(r,index);assert.ok(c,'an Item change is recorded');for(const [key,value] of Object.entries(expected))assert.deepEqual(c[key],value,key);}

// Item writes are recorded under their wire names; a write is classified by the Item change it makes.
const itemChanges=r=>r.args?.change?[r.args.change]:(r.args?.changes??[]);
const seededIds=f=>new Set([...f.state.actions,...f.state.projects,...f.state.tags].map(record=>record.id));
function kindOf(f,r){const [c]=itemChanges(r);if(!c)return undefined;const seeded=seededIds(f);
 if(c.kind==='put_tag')return seeded.has(c.id)?'tag_edit':'tag_add';if(c.kind==='set_item_tag')return 'action_tag';
 if(c.type==='project')return seeded.has(c.id)?'project_edit':'project_add';
 if(!seeded.has(c.id))return 'add';if('defer_until' in c)return 'defer';if(c.status==='completed')return 'complete';
 if('parent_id' in c||'project_id' in c||'order' in c)return 'action_move';if('status' in c)return 'status';return 'edit';}
async function fillCreation(f,field='editTitle',value='New action'){const node=f.dom.window.document.getElementById(field);node.value=value;node.dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));node.dispatchEvent(new f.dom.window.Event('blur'));await settle();}
function selectFirst(f){f.dom.window.document.querySelector('.action-select')?.click();}
function editText(f){const toggle=f.dom.window.document.getElementById('editText');assert.equal(toggle.dataset.mode,'view');toggle.click();assert.equal(toggle.dataset.mode,'edit');}
const WRITE_TOOLS=new Set(['apply_item_change','undo_item_change']);
function createFixture(html=widgetHtml,options={}){
const action={id:'d2adf59d-e631-4e65-95d2-35a6558d36c5',title:'保存済み',notes:'',revision:1,created_at:'2026-10-01T12:00:00.000Z',updated_at:'2026-10-01T14:30:00.000Z',status:'active',view:'normal',parent_id:null,due_at:null,defer_until:null,defer_reasons:[],order:0,flagged:false,project_id:null};
const state={schemaVersion:2,revision:1,projects:[],tags:[],perspectives:[],actions:[action],retrieved_at:'2026-10-01T00:00:00Z'};
options.prepareState?.(state,action);let lost=false,lastLost=null;const requests=[],hostResponses=[],timers=new Map(),frames=new Map();let frameId=0,frameTime=0;
const hostReady=createItemWidgetHost(state,{creationTimestamp:options.creationTimestamp});
const dom=new JSDOM(html,{url:'https://fictional.invalid',runScripts:'dangerously',beforeParse(w){
 // jsdom has no SubtleCrypto; the widget derives created IDs with it, as a browser does.
 if(!w.crypto?.subtle)Object.defineProperty(w,'crypto',{configurable:true,value:webcrypto});
 if(!w.TextEncoder)w.TextEncoder=TextEncoder;
 if(!w.TextDecoder)w.TextDecoder=TextDecoder;
 w.requestAnimationFrame=callback=>{const id=++frameId;frames.set(id,callback);return id;};w.cancelAnimationFrame=id=>frames.delete(id);
 if(options.matchMedia)w.matchMedia=options.matchMedia;
 const timeout=w.setTimeout.bind(w),clear=w.clearTimeout.bind(w);let timer=100;
 w.setTimeout=(fn,ms)=>{if(ms===20000||ms===500){const n=++timer;timers.set(n,fn);return n;}return timeout(fn,ms);};w.clearTimeout=n=>{timers.delete(n);clear(n);};
 if(options.resizeObserver)w.ResizeObserver=options.resizeObserver;
 w.confirm=()=>true;w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.HTMLDialogElement.prototype.close=function(){this.open=false;};
 const reply=(id,result)=>queueMicrotask(()=>w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',id,result}})));
 w.postMessage=m=>{if(typeof m.method!=='string'){hostResponses.push(structuredClone(m));return;}if(m.id==null)return;
  if(m.method==='ui/initialize'){options.duringInitialize?.(w,m);reply(m.id,options.initialize||{});return;}
  if(m.method==='ui/request-display-mode'){requests.push({method:m.method,args:structuredClone(m.params)});reply(m.id,{mode:options.actualMode||m.params.mode});return;}
  if(m.method==='ui/open-link'){requests.push({method:m.method,args:structuredClone(m.params)});reply(m.id,options.openLink||{});return;}
  if(m.method==='web/sign-out'){requests.push({method:m.method});reply(m.id,{});return;}
  const {name,arguments:a}=m.params;requests.push({name,args:structuredClone(a)});
  if(lost&&WRITE_TOOLS.has(name)){lastLost=m;return;}
  if(name==='preview_item_change'&&options.previewError){reply(m.id,{isError:true,structuredContent:{error:options.previewError}});return;}
  hostReady.then(host=>host.invoke(name,a)).then(result=>reply(m.id,w.JSON.parse(JSON.stringify(result))));
 };
}});
// The widget lands on Now; list behavior tests start from Inbox as a person would after one click.
if(options.startView!=='landing')dom.window.document.querySelector('#viewRail [data-view="inbox"]').click();
return {action,state,requests,hostResponses,timers,dom,hostReady,readItems:async()=>{const host=await hostReady;return (await host.store().page('',10000,false)).items;},frameCount:()=>frames.size,flushFrames(){for(let count=0;frames.size&&count<20;count++){const callbacks=[...frames.values()];frames.clear();frameTime+=16;for(const callback of callbacks)callback(frameTime);}},setLost:value=>{lost=value;},lostRequest:()=>lastLost};
}
function hostRequest(f,method,id,params={}){const w=f.dom.window;w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',id,method,params}}));}
async function readContext(f,id){hostRequest(f,'tools/call',id,{name:'get_selection_context',arguments:{}});await settle();const response=f.hostResponses.find(message=>message.id===id);assert.ok(response?.result?.structuredContent,'widget context response is missing');return response.result.structuredContent;}
test('verification resource discards real successful write response and preserves exact-ID recovery',async(t)=>{
 const f=createFixture(verificationWidgetHtml);t.after(()=>f.dom.window.close());await settle();selectFirst(f);const d=f.dom.window.document;
 d.getElementById('discardNext').checked=true;d.getElementById('addAction').click();await settle();assert.equal(f.requests.filter(r=>kindOf(f,r)==='add').length,0);await fillCreation(f);assert.equal(f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='add').length,1);assert.equal(d.getElementById('discardNext').checked,false);assert.match(d.getElementById('advisoryText').textContent,/discarded/);
 for(const fn of [...f.timers.values()])fn();await settle();assert.equal(d.getElementById('unknown').hidden,false);assert.equal(d.querySelector('section input').disabled,false);const first=f.requests.find(r=>r.name==='apply_item_change'&&kindOf(f,r)==='add');for(const visibility of ['hidden','visible']){Object.defineProperty(d,'visibilityState',{configurable:true,value:visibility});d.dispatchEvent(new f.dom.window.Event('visibilitychange'));}await settle();assert.equal(d.getElementById('unknown').hidden,false);d.getElementById('retry').click();await settle();assert.deepEqual(f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='add').at(-1).args,first.args);assert.equal(d.getElementById('unknown').hidden,true);
});
test('widget registers a typed read-only App tool before initialize and answers locally across an ID collision',async(t)=>{
 const f=createFixture(widgetHtml,{duringInitialize(w,message){w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',id:message.id,method:'tools/list',params:{}}}));}});t.after(()=>f.dom.window.close());await settle();
 const listed=f.hostResponses.find(response=>response.id===1&&response.result?.tools)?.result.tools;assert.equal(listed.length,1);assert.equal(listed[0].name,'get_selection_context');assert.deepEqual(listed[0].annotations,{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false});assert.equal(listed[0].inputSchema.additionalProperties,false);assert.equal(listed[0].outputSchema.properties.schemaVersion.const,1);
 const before=f.requests.length;hostRequest(f,'tools/call','selection-1',{name:'get_selection_context',arguments:{}});await settle();const response=f.hostResponses.find(message=>message.id==='selection-1');assert.equal(response.result.structuredContent.availability,'ready');assert.equal(response.result.structuredContent.snapshotRevision,1);assert.equal(response.result.structuredContent.selected.length,0);assert.equal(JSON.parse(response.result.content[0].text).instanceId,response.result.structuredContent.instanceId);assert.equal(f.requests.length,before,'local read must not call the backend');
});
test('saved v1 and v2 perspectives are listed by their escaped names in the view rail and open without a conditions summary',async t=>{
 const projectId='00000000-0000-4000-8000-000000000101',tagId='00000000-0000-4000-8000-000000000102',v1Id='00000000-0000-4000-8000-000000000103',v2Id='00000000-0000-4000-8000-000000000104';
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 f.action.is_deferred=false;f.state.projects.push({id:projectId,name:'Work',path:'Work',parent_id:null,order:0});f.state.tags.push({id:tagId,name:'Focus',path:'Focus',parent_id:null,order:0});f.state.perspectives.push({id:v1Id,name:'Legacy <img>',definition_version:1,filter:{project_id:projectId}});f.state.perspectives.push({id:v2Id,name:'Current',definition_version:2,query:{where:{not:{field:'tag_id',op:'eq',value:tagId}},order_by:[{field:'title',direction:'asc'}]}});d.getElementById('refresh').click();await settle();
 assert.equal(d.getElementById('scopeSummary'),null);assert.equal(d.getElementById('railPerspectives').hidden,false);const v1=d.querySelector('#viewRail [data-focus-key="perspective:'+v1Id+'"]'),v2=d.querySelector('#viewRail [data-focus-key="perspective:'+v2Id+'"]');
 assert.equal(v1.textContent,'Legacy <img>');assert.equal(d.querySelector('#railPerspectiveButtons img'),null);
 v1.click();await settle();assert.equal(d.getElementById('scopeTitle').textContent,'Legacy <img>');assert.equal(v1.getAttribute('aria-current'),'page');assert.equal(d.querySelector('#viewRail [aria-current="page"][data-view]'),null);
 v2.click();await settle();assert.equal(d.getElementById('scopeTitle').textContent,'Current');assert.equal(v2.getAttribute('aria-current'),'page');assert.equal(v1.hasAttribute('aria-current'),false);
});
test('saved Perspective queries exclude unsaved local Actions while keeping their editor draft',async t=>{
 const perspectiveId='00000000-0000-4000-8000-000000000105',f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 f.action.is_deferred=false;
 f.state.perspectives.push({id:perspectiveId,name:'All saved Actions',definition_version:2,query:{}});d.getElementById('refresh').click();await settle();d.getElementById('navigationToggle').click();d.querySelector('[data-focus-key="perspective:'+perspectiveId+'"]').click();await settle();
 assert.equal(d.querySelectorAll('.action-row').length,1);d.getElementById('addAction').click();await settle();
 assert.equal(d.querySelectorAll('.action-row').length,1,'local transient must not enter the confirmed Perspective result');
 const title=d.getElementById('editTitle');assert.ok(title,'the local Action editor must remain available');assert.equal(title.disabled,false);
 title.value='Unsaved local proposal';title.dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));await settle();assert.equal(title.value,'Unsaved local proposal');assert.equal(f.requests.filter(request=>request.name==='apply_item_change').length,0);
});
test('catalog plain click replaces selection, mixed chooser stays disabled, and IME retains Ctrl intent',async(t)=>{
 const projectId='63620a50-eaa0-4e5c-8022-a8e84940a6b2',f=createFixture(widgetHtml,{prepareState(state,action){state.projects.push({id:projectId,name:'Work',description:'',parent_id:null,order:0});action.project_id=projectId;}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 d.querySelector('[data-view="projects"]').click();await settle();const project=()=>d.querySelector('[data-catalog-id="'+projectId+'"] .catalog-select'),action=()=>d.querySelector('[data-action-id="'+f.action.id+'"] .action-select');assert.ok(project());
 project().click();let context=await readContext(f,'plain');assert.deepEqual(context.selected.map(item=>item.kind),['project']);assert.equal(context.active.kind,'project');assert.equal(d.querySelector('[data-catalog-id="'+projectId+'"]').classList.contains('batch-selected'),true);assert.equal(d.querySelector('[data-catalog-id="'+projectId+'"]').getAttribute('aria-selected'),'true');
 action().dispatchEvent(new w.MouseEvent('click',{bubbles:true,ctrlKey:true}));context=await readContext(f,'mixed');assert.deepEqual(context.selected.map(item=>item.kind),['project','action']);assert.equal(context.active.kind,'action');
 action().click();d.getElementById('openMove').click();assert.equal(d.getElementById('moveChooser').hidden,false);project().dispatchEvent(new w.MouseEvent('click',{bubbles:true,ctrlKey:true}));assert.equal(d.getElementById('applyMove').disabled,true,'an already-open chooser must reject mixed selection');
 action().click();editText(f);const notes=d.getElementById('editNotes');notes.dispatchEvent(new w.CompositionEvent('compositionstart',{bubbles:true}));project().dispatchEvent(new w.MouseEvent('click',{bubbles:true,ctrlKey:true}));notes.dispatchEvent(new w.CompositionEvent('compositionend',{bubbles:true}));context=await readContext(f,'ime');assert.deepEqual(context.selected.map(item=>item.kind),['project','action'],'deferred Ctrl click must toggle and preserve the Action selection');assert.equal(f.requests.some(request=>request.name==='apply_item_change'),false);
});
test('host safe-area updates preserve dirty and unknown proposals while applying zero and rejecting malformed insets',async t=>{
 const initial={top:20,right:16,bottom:30,left:12},f=createFixture(verificationWidgetHtml,{initialize:{hostContext:{safeAreaInsets:initial}}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,root=d.documentElement;
 const cssInsets=()=>Object.fromEntries(['top','right','bottom','left'].map(side=>[side,root.style.getPropertyValue('--host-safe-area-'+side)]));
 assert.deepEqual(cssInsets(),{top:'20px',right:'16px',bottom:'30px',left:'12px'});
 selectFirst(f);editText(f);const title=d.getElementById('editTitle');title.focus();title.value='Uncertain title proposal';title.dispatchEvent(new w.Event('input',{bubbles:true}));f.setLost(true);for(let i=0;i<500;i++)await new Promise(r=>setImmediate(r));
 // Wait on the awaited conditions in real time: the save chain is short enough that fixed tick counts finish before the Web Crypto digest that derives the created ID.
 const until=async ok=>{for(let i=0;i<2000&&!ok();i++)await new Promise(r=>setTimeout(r,5));};
 for(const fn of [...f.timers.values()])fn();await until(()=>f.requests.some(request=>request.name==='apply_item_change'));for(const fn of [...f.timers.values()])fn();await until(()=>!d.getElementById('unknown').hidden);assert.equal(d.getElementById('unknown').hidden,false);
 const original=f.requests.filter(request=>request.name==='apply_item_change').at(-1).args;
 w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{safeAreaInsets:{top:99,right:-1,bottom:Infinity,left:4}}}}));
 assert.deepEqual(cssInsets(),{top:'20px',right:'16px',bottom:'30px',left:'12px'});assert.equal(title.value,'Uncertain title proposal');assert.equal(d.activeElement,title);assert.equal(d.getElementById('unknown').hidden,false);
 w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{safeAreaInsets:{top:32,right:24,bottom:28,left:8}}}}));
 assert.deepEqual(cssInsets(),{top:'32px',right:'24px',bottom:'28px',left:'8px'});assert.equal(title.value,'Uncertain title proposal');assert.equal(d.activeElement,title);assert.equal(d.getElementById('unknown').hidden,false);
 f.setLost(false);d.getElementById('retry').click();await settle();const writes=f.requests.filter(request=>request.name==='apply_item_change');assert.deepEqual(writes.at(-1).args,original);assert.equal(d.getElementById('unknown').hidden,true);assert.equal(title.value,'Uncertain title proposal');
 w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{safeAreaInsets:{top:0,right:0,bottom:0,left:0}}}}));assert.deepEqual(cssInsets(),{top:'0px',right:'0px',bottom:'0px',left:'0px'});
});
test('Inbox includes deferred unassigned actions and excludes assigned or ended records',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);const d=f.dom.window.document;
 const deferred={...f.action,id:'deferred',title:'後で整理',view:'deferred',notes:'原文の気がかり'};
 f.state.projects.push({id:'project',name:'Work',description:'',parent_id:null,order:0});f.state.actions.push(deferred,{...f.action,id:'assigned',title:'所属済み',project_id:'project'},{...f.action,id:'completed',title:'完了済み',status:'completed',view:'completed'});
 d.getElementById('refresh').click();await settle();
 d.querySelector('[data-view="inbox"]').click();assert.deepEqual([...d.querySelectorAll('.action-select span')].map(x=>x.textContent),['保存済み','後で整理']);
 assert.equal(d.querySelector('input[aria-label="他者待ちの理由"]'),null);assert.equal([...d.querySelectorAll('button')].some(b=>b.textContent==='待機を保存'),false);assert.equal(d.getElementById('captures'),null);
 d.querySelector('[data-action-id="deferred"] .action-select').click();assert.equal(d.getElementById('editNotes').value,'原文の気がかり');
});
test('Add starts locally and notes-only content waits for Title then creates with exact original notes',async(t)=>{
 const f=createFixture(widgetHtml,{initialize:{hostContext:{locale:'en-US',timeZone:'America/Los_Angeles'}}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;assert.equal(d.getElementById('capture'),null);assert.equal(d.getElementById('captureTitle'),null);assert.equal(d.getElementById('title'),null);d.getElementById('addAction').click();await settle();assert.equal(d.getElementById('actionTimestamps').hidden,true);assert.equal(f.requests.some(r=>kindOf(f,r)==='add'),false);assert.equal(d.activeElement,d.getElementById('editTitle'));assert.equal(d.getElementById('editTitle').value,'');assert.equal(d.querySelector('.action-select[aria-pressed="true"]').textContent,'Untitled');d.getElementById('editNotes').value='  いつか検討するかもしれない\n<script>exact</script>  ';d.getElementById('editNotes').dispatchEvent(new w.Event('input',{bubbles:true}));d.getElementById('editTitle').dispatchEvent(new w.Event('blur'));await settle();assert.equal(f.requests.some(r=>kindOf(f,r)==='add'),false);d.getElementById('editTitle').value='Required title';d.getElementById('editTitle').dispatchEvent(new w.Event('input',{bubbles:true}));d.getElementById('editTitle').dispatchEvent(new w.Event('blur'));await settle();const [added]=(await f.readItems()).filter(item=>item.type==='action'&&item.title==='Required title');assert.equal(added.notes,'  いつか検討するかもしれない\n<script>exact</script>  ');assert.equal(added.title,'Required title');assert.equal(d.getElementById('actionTimestamps').hidden,false);assert.equal(d.getElementById('createdTimestamp').textContent,'Oct 1, 2026, 8:04 PM');assert.equal(f.requests.some(r=>r.name==='capture_intent'||r.name==='add_action'),false);
});
test('complete raw editor survives scope removal, refresh, context and IME without node replacement',async t=>{
 const f=createFixture(widgetHtml,{initialize:{hostContext:{displayMode:'inline',availableDisplayModes:['inline','fullscreen'],theme:'light'}}});t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window;
 const fields={editTitle:'raw title',editNotes:'raw notes <script>exact</script>',editDue:'2026-10-10',dueTime:'12:00',deferDate:'2026-10-11',deferUntil:'09:00'};
 for(const [id,value] of Object.entries(fields)){const input=d.getElementById(id);input.value=value;input.dispatchEvent(new w.Event('input',{bubbles:true}));}
 f.state.actions.push({...f.action,id:'parent',title:'親'});d.getElementById('refresh').click();await settle();d.querySelector('[data-status="on-hold"]').click();
 assert.equal(d.getElementById('deferDetails').tagName,'SECTION');const notes=d.getElementById('editNotes');notes.focus();notes.setSelectionRange(2,7,'backward');notes.dispatchEvent(new w.Event('compositionstart',{bubbles:true}));
 f.action.title='latest';f.action.notes='saved change';f.state.revision++;d.getElementById('refresh').click();await settle();w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{theme:'dark'}}}));
 assert.equal(d.getElementById('editNotes'),notes);assert.equal(d.activeElement,notes);assert.equal(notes.selectionStart,2);assert.equal(notes.selectionEnd,7);assert.equal(notes.selectionDirection,'backward');assert.equal(d.getElementById('deferDetails').querySelector('summary'),null);assert.equal(d.documentElement.style.colorScheme,'dark');
 for(const [id,value] of Object.entries(fields))assert.equal(d.getElementById(id).value,value);assert.equal(d.querySelector('[data-status="on-hold"]').getAttribute('aria-pressed'),'true');notes.dispatchEvent(new w.Event('compositionend',{bubbles:true}));
 d.querySelector('[data-view="history"]').click();assert.equal(d.getElementById('retained').hidden,false);assert.equal(d.getElementById('editor').hidden,false);assert.equal(d.getElementById('scopeTitle').textContent,'Done & dropped');assert.equal(d.getElementById('scopeCount').textContent,'0');d.getElementById('retained').querySelector('button').click();assert.equal(d.activeElement,d.getElementById('editTitle'));
 await(await f.hostReady).commitRows([{table:'items',before:itemRow(f.action),after:null}]);d.getElementById('refresh').click();await settle();assert.equal(d.getElementById('editNotes').value,fields.editNotes);assert.equal(d.getElementById('targetMissing').hidden,false);assert.equal(d.getElementById('deferDate').disabled,true);assert.equal(d.getElementById('retained').hidden,false);
});
test('saved timestamps follow host timezone without a per-record zone line while drafts and unknown proposals remain separate',async t=>{
 const f=createFixture(widgetHtml,{initialize:{hostContext:{displayMode:'inline',locale:'en-US',timeZone:'America/Los_Angeles'}}});t.after(()=>f.dom.window.close());
 f.action.title='2026-03-08T09:00:00.000Z';f.action.notes='2026-03-08';
 Object.assign(f.action,{created_at:'2026-03-08T09:00:00.000Z',updated_at:'2026-03-08T10:00:00.000Z',due_at:'2026-03-08T09:00:00.000Z',defer_until:'2026-03-08T10:00:00.000Z'});
 await settle();selectFirst(f);const d=f.dom.window.document,w=f.dom.window;
 assert.equal(d.getElementById('editTitle').value,'2026-03-08T09:00:00.000Z');assert.equal(d.getElementById('editNotes').value,'2026-03-08');
 assert.equal(d.getElementById('actionTimestamps').hidden,false);assert.equal(d.getElementById('createdTimestamp').textContent,'Mar 8, 2026, 1:00 AM');assert.equal(d.getElementById('updatedTimestamp').textContent,'Mar 8, 2026, 3:00 AM');assert.equal(d.querySelector('#actionTimestampZone'),null);assert.equal(d.getElementById('actionTimestamps').textContent.includes('Display timezone'),false);assert.match(d.querySelector('.action-row').textContent,/Deadline Mar 8, 2026, 1:00 AM/);assert.equal(d.getElementById('dueTime').value,'01:00');
 editText(f);const notes=d.getElementById('editNotes');notes.value='local notes proposal';notes.dispatchEvent(new w.Event('input',{bubbles:true}));
 w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{locale:'fr-FR',timeZone:'Europe/Paris'}}}));
 assert.equal(notes.value,'local notes proposal');assert.equal(d.getElementById('actionTimestampZone'),null);assert.equal(d.getElementById('createdTimestamp').textContent,'8 mars 2026, 10:00');assert.match(d.querySelector('.action-row').textContent,/Deadline 8 mars 2026, 10:00/);assert.equal(d.getElementById('dueTime').value,'10:00');assert.equal(d.getElementById('deferUntil').value,'11:00');
 const dueTime=d.getElementById('dueTime');dueTime.value='11:45';dueTime.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(dueTime.value,'11:45');
 w.dispatchEvent(new w.MessageEvent('message',{source:w,data:{jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{locale:'en-US',timeZone:'America/New_York'}}}));
 assert.equal(dueTime.value,'11:45','a changed Due proposal must stay at the user-entered wall time');assert.equal(d.getElementById('deferUntil').value,'06:00','an untouched saved Defer instant follows the new zone');assert.equal(notes.value,'local notes proposal');
 f.action.updated_at='2026-03-09T16:15:00.000Z';f.state.revision++;d.getElementById('refresh').click();await settle();
 assert.equal(d.getElementById('createdTimestamp').textContent,'Mar 8, 2026, 5:00 AM');assert.equal(d.getElementById('updatedTimestamp').textContent,'Mar 9, 2026, 12:15 PM');assert.match(d.querySelector('.action-row').textContent,/Deadline Mar 8, 2026, 5:00 AM/);assert.equal(notes.value,'local notes proposal');assert.equal(dueTime.value,'11:45');
});
test('Due conflict and warning copy render saved instants in host timezone while keeping the proposal',async t=>{
 const f=createFixture(widgetHtml,{initialize:{hostContext:{locale:'en-US',timeZone:'America/New_York'}}});t.after(()=>f.dom.window.close());
 f.action.due_at='2026-03-08T09:00:00.000Z';await settle();selectFirst(f);const d=f.dom.window.document,w=f.dom.window,dueTime=d.getElementById('dueTime');
 dueTime.value='06:00';dueTime.dispatchEvent(new w.Event('input',{bubbles:true}));await settle();assert.equal(dueTime.value,'06:00');
 f.action.due_at='2026-03-08T11:00:00.000Z';f.state.revision++;d.getElementById('refresh').click();await settle();await settle();
 assert.equal(d.getElementById('saveProblem').hidden,false);assert.equal(d.getElementById('savedCompare').textContent,'Saved Due: Mar 8, 2026, 7:00 AM');assert.equal(d.getElementById('savedCompare').textContent.includes('2026-03-08T'),false);assert.equal(dueTime.value,'06:00');
});
test('date-only Defer preview commits its resolved UTC instant and warning uses the host wall time',async t=>{
 const f=createFixture(widgetHtml,{initialize:{hostContext:{locale:'en-US',timeZone:'America/New_York'}},prepareState(state,action){action.due_at='2026-03-08T09:00:00.000Z';}});t.after(()=>f.dom.window.close());await settle();selectFirst(f);
 const d=f.dom.window.document,w=f.dom.window,deferDate=d.getElementById('deferDate');deferDate.value='2026-03-08';deferDate.dispatchEvent(new w.Event('input',{bubbles:true}));deferDate.dispatchEvent(new w.Event('blur'));await settle();
 const preview=f.requests.find(request=>request.name==='preview_item_change'&&kindOf(f,request)==='defer'),save=f.requests.find(request=>request.name==='apply_item_change'&&kindOf(f,request)==='defer');
 assert.equal(kindOf(f,preview),'defer');assertChange(preview,{kind:'put_item',id:f.action.id,defer_until:'2026-03-08T13:00:00.000Z'});assertChange(save,{kind:'put_item',id:f.action.id,defer_until:'2026-03-08T13:00:00.000Z'});assert.equal((await itemOf(f,f.action.id)).defer_until,'2026-03-08T13:00:00.000Z');assert.match(d.getElementById('advisoryText').textContent,/Mar 8, 2026, 5:00 AM/);assert.equal(d.getElementById('advisoryText').textContent.includes('2026-03-08T'),false);
});
test('unavailable saved timestamps show placeholders without exposing retrieval time or drafts',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());f.action.created_at='invalid';f.action.updated_at='invalid';f.state.retrieved_at='2026-10-13T12:00:00.000Z';await settle();selectFirst(f);const d=f.dom.window.document;
 assert.equal(d.getElementById('actionTimestamps').hidden,false);assert.equal(d.getElementById('createdTimestamp').textContent,'—');assert.equal(d.getElementById('updatedTimestamp').textContent,'—');assert.equal(d.getElementById('createdTimestamp').textContent.includes('Oct 13'),false);
});
test('invalid host locale falls back to the browser locale before the explicit English default',async t=>{
 const f=createFixture(widgetHtml,{initialize:{hostContext:{locale:'not a locale',timeZone:'UTC'}}});t.after(()=>f.dom.window.close());Object.defineProperty(f.dom.window.navigator,'language',{value:'fr-FR',configurable:true});await settle();selectFirst(f);
 assert.equal(f.dom.window.document.getElementById('createdTimestamp').textContent,'1 oct. 2026, 12:00');
});
test('narrow scope selector exposes every scope and selected editor receives focus; labels remain escaped',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;w.matchMedia=()=>({matches:true});d.querySelector('.detail-content').scrollTop=80;f.action.title='<img src=x onerror=alert(1)>';d.getElementById('refresh').click();await settle();
 assert.deepEqual([...d.querySelectorAll('#viewRail [data-view]')].map(o=>o.dataset.view),['inbox','flagged','projects','tags','changes','history']);assert.equal(d.querySelector('.action-select span').textContent,f.action.title);assert.equal(d.querySelector('#actions img'),null);selectFirst(f);assert.equal(d.activeElement,d.getElementById('editText'));assert.equal(d.querySelector('.detail-content').scrollTop,0);assert.equal(d.querySelector('#actions svg').getAttribute('aria-hidden'),'true');assert.equal(d.getElementById('displayToggle').hidden,true);
});
test('rendered History rows show the newest completed or dropped update first',async t=>{
 const f=createFixture(widgetHtml,{prepareState(state,action){state.actions.push({...action,id:'completed-history',title:'Completed older',status:'completed',view:'completed',updated_at:'2026-10-01T13:00:00.000Z'},{...action,id:'dropped-history',title:'Dropped newer',status:'dropped',view:'cancelled',updated_at:'2026-10-01T15:00:00.000Z'});}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 d.querySelector('[data-view="history"]').click();await settle();assert.deepEqual([...d.querySelectorAll('#actions .action-row')].map(row=>row.dataset.actionId),['dropped-history','completed-history']);
});
test('saved dropped parent survives unrelated title save without detach or reorder',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 f.action.parent_id='parent';f.action.order=9;f.state.actions.push({...f.action,id:'parent',title:'取り下げた親',parent_id:null,status:'dropped',view:'cancelled'});d.getElementById('refresh').click();await settle();selectFirst(f);editText(f);assert.equal(d.getElementById('editParent'),null);assert.equal(d.getElementById('editOrder'),null);d.getElementById('editTitle').value='new title';d.getElementById('editTitle').dispatchEvent(new w.Event('input',{bubbles:true}));d.getElementById('editTitle').dispatchEvent(new w.Event('blur'));await settle();assertChange(f.requests.filter(r=>r.name==='preview_item_change').at(-1),{kind:'put_item',id:f.action.id,title:'new title'});assert.equal((await itemOf(f,f.action.id)).parent_id,'parent');assert.equal((await itemOf(f,f.action.id)).order,9);
});
test('unchanged list rows and focusable controls keep their DOM identity through a saving-only Notes update',async t=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;selectFirst(f);editText(f);const row=d.querySelector('.action-row'),controls=[...row.querySelectorAll('button')];d.getElementById('editNotes').value='exact notes only';d.getElementById('editNotes').dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));d.getElementById('editNotes').dispatchEvent(new f.dom.window.Event('blur'));await settle();assert.equal(d.querySelector('.action-row'),row);assert.deepEqual([...row.querySelectorAll('button')],controls);assert.equal((await itemOf(f,f.action.id)).notes,'exact notes only');});
test('control rendering avoids same-value disabled writes and preserves busy and completed states',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,complete=d.querySelector('.complete'),records=[],observer=new w.MutationObserver(changes=>records.push(...changes));assert.equal(complete.disabled,false,'an active action starts enabled');observer.observe(d.getElementById('actions'),{subtree:true,attributes:true,attributeFilter:['disabled']});
 f.setLost(true);complete.click();await settle();assert.equal(complete.disabled,false,'a save in progress leaves completion enabled so it can be queued');for(const fn of [...f.timers.values()])fn();await settle();assert.equal(complete.disabled,true,'an unknown outcome blocks completion');assert.equal(records.filter(record=>record.target.classList.contains('complete')).length,1,`a real blocked transition should write disabled once; disabled=${complete.disabled}; connected=${complete.isConnected}; records=${records.map(record=>record.target.className+':'+record.attributeName+':'+record.target.disabled+':'+record.target.isConnected)}; request=${f.requests.map(request=>request.name+':'+(request.args?.kind||''))}`);
 records.length=0;d.getElementById('refresh').click();await settle();await settle();assert.equal(records.length,0,'an unchanged busy render must not rewrite disabled');observer.disconnect();
 const completed=createFixture();t.after(()=>completed.dom.window.close());await settle();const cd=completed.dom.window.document;completed.action.status='completed';cd.querySelector('[data-view="history"]').click();cd.getElementById('refresh').click();await settle();const completedControl=cd.querySelector('.complete');assert.equal(completedControl.getAttribute('aria-checked'),'true');assert.equal(completedControl.disabled,true,'a completed action remains disabled after renderControls');
});
test('same-target pointer movement does not rewrite aria-live destination text but a changed target does',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;for(const [id,title] of [['destination-a','Destination A'],['destination-b','Destination B']]){f.state.actions.push({...f.action,id,title,order:f.state.actions.length});}d.getElementById('refresh').click();await settle();
 const rows=[...d.querySelectorAll('.action-row')],source=rows[0],first=rows[1],second=rows[2],status=d.getElementById('moveStatus');d.querySelector('.list-panel').getBoundingClientRect=()=>({left:0,right:300});d.getElementById('actions').getBoundingClientRect=()=>({left:0,right:300});rows.forEach((row,index)=>{const top=index*60;row.getBoundingClientRect=()=>({left:0,right:300,top,bottom:top+60,height:60});row.querySelector('.action-select').getBoundingClientRect=()=>({left:20,right:280,top:top+10,bottom:top+40,height:30});});d.elementFromPoint=(x,y)=>y<60?source.querySelector('.action-select'):y<120?first.querySelector('.action-select'):second.querySelector('.action-select');
 const statusMutations=[],observer=new w.MutationObserver(changes=>statusMutations.push(...changes));observer.observe(status,{childList:true});const pointer=(target,type,x,y)=>{const event=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{pointerId:{value:9},pointerType:{value:'mouse'},button:{value:0},clientX:{value:x},clientY:{value:y}});target.dispatchEvent(event);};pointer(source,'pointerdown',20,30);pointer(w,'pointermove',120,90);f.flushFrames();await settle();const firstStatus=status.textContent;assert.match(firstStatus,/Destination A/,`target status should reflect the first action destination; status=${firstStatus}; drops=${[...d.querySelectorAll('[data-drop-class]')].map(row=>row.dataset.actionId+':'+row.dataset.dropClass)}; frames=${f.frameCount()}; rows=${rows.map(r=>r.dataset.actionId+':'+r.getBoundingClientRect().top+'-'+r.getBoundingClientRect().bottom)}; select=${d.querySelector('.batch-selected')?.dataset.actionId}; active=${d.getElementById('selectionBar').hidden}`);assert(statusMutations.length>0,'initial target should announce its status');statusMutations.length=0;
 pointer(w,'pointermove',122,95);f.flushFrames();await settle();assert.equal(status.textContent,firstStatus);assert.equal(statusMutations.length,0,'same-target movement must not replace aria-live text');
 pointer(w,'pointermove',120,150);f.flushFrames();await settle();assert.match(status.textContent,/Destination B/);assert.notEqual(status.textContent,firstStatus);assert(statusMutations.length>0,'a semantic target change should update the status');observer.disconnect();
});
test('English UI keeps exact user text and maps server errors without leaking raw copy',async(t)=>{
 const f=createFixture(widgetHtml,{previewError:{code:'revision_conflict',message:'別画面で更新されました。秘密の内部文言'}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;selectFirst(f);editText(f);d.getElementById('editTitle').value='保存する原文';d.getElementById('editTitle').dispatchEvent(new w.Event('input',{bubbles:true}));d.getElementById('editTitle').dispatchEvent(new w.Event('blur'));await settle();
 assert.equal(d.documentElement.lang,'en');assert.equal(d.getElementById('saveProblem').hidden,false);assert(!d.getElementById('advisoryText').textContent.includes('秘密'));assert.equal(d.getElementById('editTitle').value,'保存する原文');assert.equal(d.getElementById('review'),null);assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);
});
test('completion affordance is unchecked until completed and closing details returns focus while retaining draft',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;assert.equal(d.querySelector('.complete').getAttribute('aria-checked'),'false');assert.equal(d.querySelector('.workspace').classList.contains('has-editor'),false);selectFirst(f);editText(f);d.getElementById('editNotes').value='exact raw メモ';d.getElementById('editNotes').dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.querySelector('.workspace').classList.contains('has-editor'),true);d.getElementById('backToList').click();assert.equal(d.querySelector('.workspace').classList.contains('has-editor'),false);assert.equal(d.activeElement,d.querySelector('.action-select'));d.querySelector('.action-select').click();assert.equal(d.getElementById('editNotes').value,'exact raw メモ');f.action.status='completed';d.querySelector('[data-view="history"]').click();d.getElementById('refresh').click();await settle();assert.equal(d.querySelector('.complete').getAttribute('aria-checked'),'true');
});

test('classification and saved perspective browsing preserves proposals and exact names without partial snapshot calls',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 f.action.project_id='p';f.action.project_path='Work';f.action.tags=[{order:0,id:'tag',name:'Focus',path:'Focus'}];f.action.is_deferred=false;f.action.status='on-hold';f.action.flagged=true;f.state.projects=[{order:0,id:'p',name:'Work',path:'Work',parent_id:null,description:'  exact\nProject context  '}];f.state.tags=[{order:0,id:'tag',name:'Focus',path:'Focus',parent_id:null}];f.state.perspectives=[{order:0,id:'all',name:'Everything <img>',description:'  saved 原文\n<script> context  ',query:{},definition_version:2},{order:0,id:'none',name:'No matches',description:'',query:{where:{field:'status',op:'eq',value:'dropped'}},definition_version:2}];d.getElementById('refresh').click();await settle();
 assert.deepEqual([...d.querySelectorAll('[data-view]')].map(b=>b.dataset.view),['inbox','flagged','projects','tags','changes','history']);d.querySelector('[data-view="projects"]').click();d.querySelector('[data-catalog-id="p"] .catalog-select').click();assert.equal(d.getElementById('scopeTitle').textContent,'Projects');assert.equal(d.getElementById('catalogEditDescription').value,'  exact\nProject context  ');assert.equal(d.getElementById('classificationPicker'),null);assert(d.querySelector('.badge.icon-only[title="Waiting"] svg'));assert.equal(d.querySelector('.badge.icon-only[title="Waiting"]').textContent,'Waiting');selectFirst(f);editText(f);
 d.getElementById('editNotes').value='  raw 未保存\n';d.getElementById('editNotes').dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.getElementById('actionClassification'),null);d.querySelector('[data-view="tags"]').click();assert.equal(d.querySelectorAll('.action-row').length,1);d.querySelector('[data-focus-key="perspective:none"]').click();assert.equal(d.querySelectorAll('.action-row').length,0);assert.equal(d.getElementById('targetMissing').hidden,true);assert.equal(d.getElementById('editNotes').value,'  raw 未保存\n');assert.equal(d.getElementById('retained').hidden,false);assert.equal(d.getElementById('scopeTitle').textContent,'No matches');assert.equal(d.getElementById('scopeSummary'),null);
 d.querySelector('[data-focus-key="perspective:all"]').click();assert.equal(d.getElementById('scopeTitle').textContent,'Everything <img>');assert.equal(d.getElementById('scopeDescription').textContent,'  saved 原文\n<script> context  ');assert.equal(d.querySelector('#scopeTitle img'),null);assert.equal(f.requests.some(r=>r.name==='query_perspective'||r.name==='query_actions'),false);
});
test('unknown save permits navigation and Back while retaining the exact recovery request',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;selectFirst(f);editText(f);d.getElementById('editNotes').value='retained proposal';d.getElementById('editNotes').dispatchEvent(new w.Event('input',{bubbles:true}));f.setLost(true);d.getElementById('editNotes').dispatchEvent(new w.Event('blur'));await settle();for(const fn of [...f.timers.values()])fn();await settle();const request=f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='edit').at(-1);assert.equal(d.getElementById('backToList').disabled,false);assert.equal(d.getElementById('closeEditor').disabled,false);d.querySelector('[data-view="history"]').click();assert.equal(d.getElementById('scopeTitle').textContent,'Done & dropped');assert.equal(d.getElementById('editNotes').value,'retained proposal');d.getElementById('backToList').click();assert.equal(d.getElementById('editor').hidden,true);assert.equal(d.getElementById('retained').hidden,false);d.getElementById('retained').querySelector('button').click();assert.equal(d.getElementById('editNotes').value,'retained proposal');f.setLost(false);d.getElementById('retry').click();await settle();assert.deepEqual(f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='edit').at(-1).args,request.args);assert.equal(d.getElementById('editNotes').value,'retained proposal');
});
test('modifier selection preserves an unknown write, proposal and exact retry request',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();f.state.actions.push({...f.action,id:'second',title:'Second action',notes:'Second notes',order:1});const d=f.dom.window.document,w=f.dom.window;d.getElementById('refresh').click();await settle();selectFirst(f);editText(f);const notes=d.getElementById('editNotes');notes.value='retained proposal';notes.dispatchEvent(new w.Event('input',{bubbles:true}));f.setLost(true);notes.dispatchEvent(new w.Event('blur'));await settle();for(const fn of [...f.timers.values()])fn();await settle();const request=f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='edit').at(-1);assert.equal(d.getElementById('unknown').hidden,false);d.querySelector('[data-action-id="second"] .action-select').dispatchEvent(new w.MouseEvent('click',{bubbles:true,ctrlKey:true}));assert.equal(d.querySelectorAll('.batch-selected').length,2);d.querySelector('[data-action-id="'+f.action.id+'"] .action-select').dispatchEvent(new w.MouseEvent('click',{bubbles:true,ctrlKey:true}));assert.deepEqual([...d.querySelectorAll('.batch-selected')].map(row=>row.dataset.actionId),['second']);assert.equal(d.getElementById('unknown').hidden,false);assert.equal(d.getElementById('editNotes').value,'retained proposal');f.setLost(false);d.getElementById('retry').click();await settle();assert.deepEqual(f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='edit').at(-1).args,request.args);assert.equal((await itemOf(f,f.action.id)).notes,'retained proposal');
});
test('deleted selected catalog keeps its inspector unavailable without broadening Add context',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.projects=[{order:0,id:'p',name:'Work',description:'saved',parent_id:null}];f.action.project_id='p';f.action.is_deferred=false;d.getElementById('refresh').click();await settle();d.querySelector('[data-view="projects"]').click();d.querySelector('[data-catalog-id="p"] .catalog-select').click();const input=d.getElementById('catalogEditDescription');input.value='unsaved exact';input.dispatchEvent(new w.Event('input',{bubbles:true}));f.state.projects=[];f.state.revision++;d.getElementById('refresh').click();await settle();assert.equal(d.getElementById('catalogEditor').hidden,false);assert.equal(d.getElementById('catalogMissing').hidden,false);assert.equal(input.value,'unsaved exact');assert.equal(input.disabled,true);assert.equal(d.getElementById('addAction').disabled,false);
});
test('returning to tree views retains action drafts and Defer settings without a classification dropdown',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.action.project_id='p';f.action.is_deferred=false;f.state.projects=[{order:0,id:'p',name:'Work',parent_id:null}];f.state.perspectives=[{order:0,id:'saved',name:'Exact view',description:'',query:{},definition_version:2}];d.getElementById('refresh').click();await settle();d.querySelector('[data-view="projects"]').click();d.querySelector('[data-catalog-id="p"] .catalog-select').click();d.querySelector('[data-display-choice="deferred"]').click();selectFirst(f);editText(f);d.getElementById('editNotes').value='retained raw';d.getElementById('editNotes').dispatchEvent(new w.Event('input',{bubbles:true}));d.querySelector('[data-view="inbox"]').click();d.querySelector('[data-view="projects"]').click();assert.equal(d.getElementById('classificationPicker'),null);assert.equal(d.querySelector('[data-display-choice="deferred"]').getAttribute('aria-checked'),'true');assert.equal(d.getElementById('editNotes').value,'retained raw');d.querySelector('[data-focus-key="perspective:saved"]').click();assert.equal(d.getElementById('scopeTitle').textContent,'Exact view');assert.equal(d.getElementById('editNotes').value,'retained raw');
});
test('minimal editor has no review or save controls; debounce/blur saves exact Notes and direct row controls persist',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window;assert.equal(d.querySelector('dialog'),null);assert.equal(d.getElementById('saveEdit'),null);assert.equal(d.getElementById('creationHint'),null);const notes=d.getElementById('editNotes');notes.value='  exact 日本語 <script>text</script>  ';notes.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);notes.dispatchEvent(new w.Event('blur'));await settle();assert.equal((await itemOf(f,f.action.id)).notes,notes.value);assert.equal(d.getElementById('noticeText').textContent,'Changes saved.');assert.equal(d.getElementById('refresh').dataset.state,'ready');f.requests.length=0;d.querySelector('.flag').click();await settle();assert.equal((await itemOf(f,f.action.id)).flagged,true);f.requests.length=0;d.querySelector('.complete').click();await settle();assert.equal((await itemOf(f,f.action.id)).status,'completed');assert.equal(f.requests.filter(r=>r.name==='preview_item_change'&&kindOf(f,r)==='complete').length,0);assert.equal(f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='complete').length,1);assert.equal(d.querySelector('dialog'),null);
});
test('autosave retains invalid raw input without retry and IME only sends final text through original target',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window;const due=d.getElementById('editDue');due.value='2026-11-01T01:30:00';Object.defineProperty(due.validity,'badInput',{value:true,configurable:true});due.dispatchEvent(new w.Event('input',{bubbles:true}));due.dispatchEvent(new w.Event('blur'));await settle();assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);assert.match(d.getElementById('dueError').textContent,/Finish choosing/);assert.equal(d.getElementById('saveProblem').hidden,true);Object.defineProperty(due.validity,'badInput',{value:false,configurable:true});due.value='2026-10-10T12:00:00';due.dispatchEvent(new w.Event('input',{bubbles:true}));due.dispatchEvent(new w.Event('blur'));await settle();const notes=d.getElementById('editNotes');notes.dispatchEvent(new w.Event('compositionstart'));notes.value='途中';notes.dispatchEvent(new w.Event('input',{bubbles:true}));notes.dispatchEvent(new w.Event('blur'));d.querySelector('[data-view="history"]').click();await settle();assert.equal((await itemOf(f,f.action.id)).notes,'');notes.value='日本語完成';notes.dispatchEvent(new w.Event('compositionend'));for(const fn of [...f.timers.values()])fn();await settle();assert.equal((await itemOf(f,f.action.id)).notes,'日本語完成');assert.equal(d.getElementById('editNotes'),notes);
});
test('external touched-field conflict pauses only target and uses explicit inline reconciliation',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window;const title=d.getElementById('editTitle');title.value='my title';title.dispatchEvent(new w.Event('input',{bubbles:true}));f.action.title='caller title';f.action.revision++;f.state.revision++;d.getElementById('refresh').click();await settle();title.dispatchEvent(new w.Event('blur'));await settle();assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);assert.equal(title.value,'my title');assert.equal(d.getElementById('useMine').hidden,false);d.getElementById('useMine').click();await settle();assert.equal((await itemOf(f,f.action.id)).title,'my title');assert.equal(d.getElementById('saveProblem').hidden,true);
});
test('IME action switch defers shared inspector rebinding until original final value is captured',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.actions.push({...f.action,id:'second',title:'Second title',notes:'Second notes'});d.getElementById('refresh').click();await settle();selectFirst(f);editText(f);const input=d.getElementById('editTitle');input.focus();input.dispatchEvent(new w.Event('compositionstart'));input.value='途中';input.dispatchEvent(new w.Event('input'));const second=d.querySelector('[data-action-id="second"] .action-select');second.focus();second.click();d.getElementById('refresh').click();await settle();assert.equal(input.value,'途中');input.value='元の完成';input.dispatchEvent(new w.Event('compositionend'));await settle();assert.equal((await itemOf(f,f.action.id)).title,'元の完成');assert.equal(f.state.actions.find(a=>a.id==='second').title,'Second title');assert.equal(input.value,'Second title');assert.equal(d.querySelector('.action-select[aria-pressed="true"]').closest('.action-row').dataset.actionId,'second');
});
test('the context menu of an action row opens the Move chooser, and Escape and Cancel restore the action after rows rerender',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;assert.equal(d.querySelector('.drag-handle'),null,'rows have no separate move handle');
 for(const close of ['Escape','Cancel']){const select=d.querySelector('.action-select');select.focus();const menu=new f.dom.window.MouseEvent('contextmenu',{bubbles:true,cancelable:true});select.dispatchEvent(menu);assert.equal(menu.defaultPrevented,true);assert.equal(d.getElementById('moveChooser').hidden,false);assert.equal(d.activeElement,d.getElementById('movePlacement'));if(close==='Escape')d.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));else d.getElementById('cancelMove').click();assert.equal(d.getElementById('moveChooser').hidden,true);assert.equal(d.activeElement.dataset.focusKey,'select:'+f.action.id);}
});
test('real pointer activation combines plain, Shift, Ctrl and Meta occurrence selection without checkboxes',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;for(const [id,title] of [['two','Two'],['three','Three'],['four','Four']]){f.state.actions.push({...f.action,id,title,order:f.state.actions.length});}d.getElementById('refresh').click();await settle();const click=(id,shift=false,ctrl=false,meta=false)=>{const title=d.querySelector('[data-action-id="'+id+'"] .action-select'),pointer=type=>{const event=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{pointerId:{value:1},pointerType:{value:'mouse'},button:{value:0},clientX:{value:20},clientY:{value:20}});return event;};title.dispatchEvent(pointer('pointerdown'));w.dispatchEvent(pointer('pointerup'));title.dispatchEvent(new w.MouseEvent('click',{bubbles:true,shiftKey:shift,ctrlKey:ctrl,metaKey:meta}));};click(f.action.id);click('three',true);assert.equal(d.querySelectorAll('.batch-selected').length,3);click('two',true);assert.equal(d.querySelectorAll('.batch-selected').length,2);click('four',false,true);assert.deepEqual([...d.querySelectorAll('.batch-selected')].map(row=>row.dataset.actionId),[f.action.id,'two','four']);assert.equal(d.querySelector('.action-select[aria-pressed="true"]').closest('.action-row').dataset.actionId,'four');click(f.action.id,false,false,true);assert.deepEqual([...d.querySelectorAll('.batch-selected')].map(row=>row.dataset.actionId),['two','four']);click('three',true,true);assert.deepEqual([...d.querySelectorAll('.batch-selected')].map(row=>row.dataset.actionId),[f.action.id,'two','three','four']);for(const id of [f.action.id,'two','three','four'])click(id,false,true);assert.equal(d.querySelectorAll('.batch-selected').length,0);assert.equal(d.getElementById('selectionBar').hidden,true);assert.equal(d.querySelector('.action-select[aria-pressed="true"]').closest('.action-row').dataset.actionId,'four');assert.equal(d.querySelector('.row-selection'),null);assert.equal(d.getElementById('editDue').type,'date');assert.equal(d.getElementById('deferDate').type,'date');});
test('duplicate Tag occurrences select only the clicked interval while sharing one Action editor and exact catalog inspector',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.tags=[{order:0,id:'first',name:'Focus',description:' exact first '},{order:0,id:'second',name:'Email',description:' second '}];f.action.tags=[{order:0,id:'first',name:'Focus'},{order:0,id:'second',name:'Email'}];f.action.is_deferred=false;d.getElementById('refresh').click();await settle();d.querySelector('[data-view="tags"]').click();const first='tag:first:action:'+f.action.id,second='tag:second:action:'+f.action.id;d.querySelector('[data-occurrence-key="'+first+'"] .action-select').click();assert.equal(d.querySelectorAll('.action-select[aria-pressed="true"]').length,1);assert.equal(d.querySelectorAll('.batch-selected').length,1);d.querySelector('[data-occurrence-key="'+second+'"] .action-select').dispatchEvent(new w.MouseEvent('click',{bubbles:true,shiftKey:true}));assert.equal(d.querySelectorAll('.batch-selected').length,2);assert.match(d.getElementById('selectionCount').textContent,/2 rows.*1 actions/);editText(f);const title=d.getElementById('editTitle');title.value='Same record';title.dispatchEvent(new w.Event('input',{bubbles:true}));assert.deepEqual([...d.querySelectorAll('.action-select span')].map(n=>n.textContent),['Same record','Same record']);d.querySelector('[data-catalog-id="second"] .catalog-select').click();assert.equal(d.getElementById('editor').hidden,true);assert.equal(d.getElementById('catalogEditor').hidden,false);assert.equal(d.getElementById('catalogEditName').value,'Email');assert.equal(d.querySelectorAll('.action-select[aria-pressed="true"]').length,0);assert.equal(d.querySelectorAll('.batch-selected').length,1);assert.equal(d.querySelector('[data-catalog-id="second"]').getAttribute('aria-selected'),'true');assert.equal(d.getElementById('classificationPicker'),null);
});
test('Ctrl and Meta toggles keep repeated Tag occurrences separate and Action movement identity deduplicated',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.tags=[{order:0,id:'one',name:'One'},{order:1,id:'two',name:'Two'}];f.action.tags=f.state.tags;f.action.is_deferred=false;d.getElementById('refresh').click();await settle();d.querySelector('[data-view="tags"]').click();const rows=[...d.querySelectorAll('.action-row')],first=rows[0].querySelector('.action-select'),second=rows[1].querySelector('.action-select');first.click();second.dispatchEvent(new w.MouseEvent('click',{bubbles:true,ctrlKey:true}));assert.equal(d.querySelectorAll('.batch-selected').length,2);assert.equal(d.getElementById('selectionCount').textContent,'2 rows · 1 actions');first.dispatchEvent(new w.MouseEvent('click',{bubbles:true,metaKey:true}));assert.deepEqual([...d.querySelectorAll('.batch-selected')].map(row=>row.dataset.occurrenceKey),[rows[1].dataset.occurrenceKey]);assert.equal(d.getElementById('selectionCount').textContent,'1 selected');second.dispatchEvent(new w.MouseEvent('click',{bubbles:true,ctrlKey:true}));assert.equal(d.querySelectorAll('.batch-selected').length,0);assert.equal(d.getElementById('selectionBar').hidden,true);
});
test('catalog IME keeps its original target through refresh and deferred Action selection',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.projects=[{order:0,id:'63620a50-eaa0-4e5c-8022-a8e84940a6b2',name:'Work',description:'saved'}];f.action.project_id='63620a50-eaa0-4e5c-8022-a8e84940a6b2';f.action.is_deferred=false;d.getElementById('refresh').click();await settle();d.querySelector('[data-view="projects"]').click();d.querySelector('[data-catalog-id="63620a50-eaa0-4e5c-8022-a8e84940a6b2"] .catalog-select').click();const description=d.getElementById('catalogEditDescription');description.focus();description.dispatchEvent(new w.Event('compositionstart'));description.value='途中';d.querySelector('.action-select').click();d.getElementById('refresh').click();await settle();assert.equal(description.value,'途中');assert.equal(f.requests.some(r=>r.name==='apply_item_change'&&kindOf(f,r)==='project_edit'),false);description.value=' 完成 日本語 <script>exact</script> ';description.dispatchEvent(new w.Event('compositionend'));await settle();for(const fn of [...f.timers.values()])fn();await settle();assert.equal((await f.readItems()).find(item=>item.type==='project').description,' 完成 日本語 <script>exact</script> ');assert.equal((await itemOf(f,f.action.id)).notes,'');assert.equal(d.getElementById('editor').hidden,false);assert.equal(d.getElementById('catalogEditDescription'),description);
});
test('header split Add consolidates creation and searchable pickers preserve UUID association and chip removal',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;const workId='63620a50-eaa0-4e5c-8022-a8e84940a6b2',websiteId='0b5a6f4e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';f.state.projects=[{order:0,id:workId,name:'Work',parent_id:null},{order:1,id:websiteId,name:'Website',parent_id:workId}];const focusId='2c7e9a10-5b3d-4f6a-9c8e-1d2f3a4b5c6d',emailId='8e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';f.state.tags=[{order:0,id:focusId,name:'Focus'},{order:0,id:emailId,name:'Email'}];const assignedTags=async()=>(await (await f.hostReady).store().tags()).assignments.filter(a=>a.item_id===f.action.id).map(a=>a.tag_id);d.getElementById('refresh').click();await settle();assert(d.querySelector('header #addAction'));assert(d.querySelector('header #addMenuToggle'));assert(d.querySelector('header #displayMenuToggle'));assert(d.querySelector('header #displayMenu'));for(const id of ['newCatalog','newProject','newTag','catalogChild','editProject'])assert.equal(d.getElementById(id),null);d.getElementById('addMenuToggle').click();d.getElementById('addMenuTag').click();await settle();assert.equal(d.getElementById('scopeTitle').textContent,'Tags');assert.equal(d.getElementById('catalogComposer').hidden,true);assert.equal(d.getElementById('catalogEditor').hidden,false);d.querySelector('[data-view="inbox"]').click();selectFirst(f);const search=d.getElementById('projectSearch');search.focus();search.value='wbs';search.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.querySelectorAll('#projectOptions [role="option"]').length,1);d.querySelector('#projectOptions [role="option"]').click();await settle();assert.equal((await itemOf(f,f.action.id)).project_id,websiteId);d.getElementById('tagPickerToggle').click();const tag=d.getElementById('tagSearch');tag.value='eml';tag.dispatchEvent(new w.Event('input',{bubbles:true}));d.querySelector('#tagOptions [role="option"]').click();await settle();assert.deepEqual(await assignedTags(),[emailId]);assert.equal(d.querySelectorAll('#editTags input').length,0);d.querySelector('#editTags button').click();await settle();assert.deepEqual(await assignedTags(),[]);tag.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(d.getElementById('tagPicker').hidden,true);assert.equal(d.activeElement,d.getElementById('tagPickerToggle'));
});
test('pointer cancellation, capture loss, Escape and unmount cancel the single queued drag frame',async t=>{for(const reason of ['pointercancel','lostpointercapture','Escape','pagehide']){const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,row=d.querySelector('.action-row');const captured=new Set();row.setPointerCapture=id=>captured.add(id);row.hasPointerCapture=id=>captured.has(id);row.releasePointerCapture=id=>captured.delete(id);const pointer=(target,type,x,y)=>{const event=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{pointerId:{value:7},pointerType:{value:'mouse'},button:{value:0},clientX:{value:x},clientY:{value:y}});target.dispatchEvent(event);};pointer(row,'pointerdown',20,120);pointer(w,'pointermove',40,130);assert.equal(f.frameCount(),1,reason);if(reason==='Escape')w.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));else if(reason==='pagehide')w.dispatchEvent(new w.Event('pagehide'));else if(reason==='lostpointercapture'){assert(captured.has(7),'pointer gesture should own its captured pointer before the browser reports loss');captured.delete(7);pointer(w,reason,40,130);}else pointer(w,reason,40,130);assert.equal(f.frameCount(),0,reason);f.flushFrames();await settle();assert.equal(f.requests.some(request=>request.name==='apply_item_change'&&kindOf(f,request)==='action_move'),false,reason);}});
test('edge drops finish once and ineffective auto-scroll leaves no queued frame',async t=>{
 for(const native of [false,true])for(const edge of ['top','bottom'])for(const limit of [0,100]){
  const label=JSON.stringify({native,edge,limit}),f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,targetId='66666666-6666-4666-8666-666666666666';
  f.state.actions.push({...f.action,id:targetId,title:'Destination',order:1});d.getElementById('refresh').click();await settle();
  const source=d.querySelector('.action-row[data-action-id="'+f.action.id+'"]'),target=d.querySelector('.action-row[data-action-id="'+targetId+'"]'),y=edge==='top'?20:748;
  const scroller=d.querySelector('.list-panel');let scroll=limit,scrollCalls=0;Object.defineProperty(scroller,'scrollTop',{get:()=>scroll});scroller.scrollBy=(_x,delta)=>{scrollCalls++;scroll=Math.max(0,Math.min(100,scroll+delta));};w.scrollBy=()=>assert.fail('The document must not scroll during a list drag');
  d.getElementById('actions').getBoundingClientRect=()=>({left:0,right:300});scroller.getBoundingClientRect=()=>({left:0,right:300,top:0,bottom:768});source.getBoundingClientRect=()=>({left:0,right:300,top:y-100,bottom:y-40,height:60});target.getBoundingClientRect=()=>({left:0,right:300,top:y-20,bottom:y+20,height:40});
  const dispatch=(node,type,coordinate)=>{const event=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{pointerId:{value:7},pointerType:{value:'mouse'},button:{value:0},clientX:{value:20},clientY:{value:coordinate},dataTransfer:{value:{setData(){},effectAllowed:'',dropEffect:''}}});node.dispatchEvent(event);};
  if(native){dispatch(source,'dragstart',120);dispatch(target,'dragover',y);}else{dispatch(source,'pointerdown',120);dispatch(w,'pointermove',y);}
  assert.equal(f.frameCount(),1,label);f.flushFrames();assert.equal(f.frameCount(),0,label);assert(scrollCalls>0&&scrollCalls<=10,label+' bounded list scrolling');
  if(native){dispatch(target,'drop',y);dispatch(source,'dragend',y);}else dispatch(w,'pointerup',y);
  assert.equal(f.frameCount(),1,label);f.flushFrames();await settle();assert.equal(f.frameCount(),0,label);
  const moves=f.requests.filter(request=>request.name==='apply_item_change'&&kindOf(f,request)==='action_move');assert.equal(moves.length,1,label);assert.equal(changeOf(moves[0]).parent_id,targetId,label);assert.equal(changeOf(moves[0]).id,f.action.id,label);
 }
});
test('native mouse drag survives pointercancel and pointer capture loss, then emits one shared movement operation',async(t)=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;const targetId='66666666-6666-4666-8666-666666666666';f.state.actions.push({...f.action,id:targetId,title:'Destination',order:1});d.getElementById('refresh').click();await settle();const source=d.querySelector('[data-action-id="'+f.action.id+'"]'),target=d.querySelector('[data-action-id="'+targetId+'"]');assert.equal(source.draggable,true);const captured=new Set();source.setPointerCapture=id=>captured.add(id);source.hasPointerCapture=id=>captured.has(id);source.releasePointerCapture=id=>captured.delete(id);d.querySelector('.list-panel').getBoundingClientRect=()=>({left:0,right:300});d.getElementById('actions').getBoundingClientRect=()=>({left:0,right:300});target.getBoundingClientRect=()=>({left:0,top:100,bottom:160,height:60});d.elementFromPoint=()=>target.querySelector('.action-select');const event=type=>{const e=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(e,{pointerId:{value:8},pointerType:{value:'mouse'},button:{value:0},clientX:{value:20},clientY:{value:120},dataTransfer:{value:{setData(){},effectAllowed:'',dropEffect:''}}});return e;};assert.equal(d.getElementById('selectionBar').hidden,true);source.dispatchEvent(event('pointerdown'));assert.equal(captured.has(8),false,'an ordinary press leaves native click targeting intact');source.dispatchEvent(event('dragstart'));assert.equal(captured.has(8),true,'capture begins once native drag claims the gesture');assert.equal(d.getElementById('selectionBar').hidden,true);w.dispatchEvent(event('pointercancel'));assert(captured.has(8),'native pointercancel must not release the active pointer gesture');captured.delete(8);w.dispatchEvent(event('lostpointercapture'));for(let i=0;i<5;i++)target.dispatchEvent(event('dragover'));assert.equal(f.frameCount(),1);target.dispatchEvent(event('drop'));assert.equal(f.frameCount(),1);source.dispatchEvent(event('dragend'));f.flushFrames();await settle();const moves=f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='action_move');assert.equal(moves.length,1);assert.equal(changeOf(moves[0]).parent_id,targetId);
});
test('tree catalog movement is keyboard reachable without a separate root drop region or Action selection',async(t)=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.projects=[{id:'p',name:'Work',order:0,parent_id:null},{id:'q',name:'Website',order:0,parent_id:'p'}];d.getElementById('refresh').click();await settle();d.querySelector('[data-view="projects"]').click();assert.equal(d.getElementById('rootDrop'),null);const source=d.querySelector('[data-catalog-id="q"] .catalog-select');assert.equal(source.closest('.catalog-row').draggable,true);source.focus();source.dispatchEvent(new w.KeyboardEvent('keydown',{key:' ',bubbles:true}));assert.equal(d.getElementById('moveChooser').hidden,false);assert.equal(d.getElementById('moveDestination').options.length,2);assert.equal(d.getElementById('selectionBar').hidden,true);d.getElementById('movePlacement').dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(d.getElementById('moveChooser').hidden,true);assert.equal(d.activeElement.dataset.focusKey,'project:q');});
test('native root outdent uses geometric list gutter even when DOM hit is padding and rejects nav/editor or outside bands',async(t)=>{for(const region of ['gutter','gutter-center','nav','editor','below','outside']){const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,parent='66666666-6666-4666-8666-666666666666';f.state.actions.unshift({...f.action,id:parent,title:'Parent',order:0});f.action.parent_id=parent;f.action.order=1;d.getElementById('refresh').click();await settle();const rows=[...d.querySelectorAll('.action-row')],source=rows.at(-1),panel=d.querySelector('.list-panel');panel.getBoundingClientRect=()=>({left:56,right:500});d.getElementById('actions').getBoundingClientRect=()=>({left:100,right:500});rows.forEach((r,i)=>r.getBoundingClientRect=()=>({left:100,top:100+i*50,bottom:150+i*50,height:50}));d.elementFromPoint=()=>region==='nav'?d.getElementById('viewRail'):region==='editor'?d.querySelector('.editor-panel'):panel;const x=region==='outside'?55:70,y=region==='below'?209:region==='gutter-center'?175:208;const event=type=>{const e=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(e,{clientX:{value:type==='dragstart'?180:x},clientY:{value:type==='dragstart'?175:y},dataTransfer:{value:{setData(){},effectAllowed:'',dropEffect:''}}});return e;};source.dispatchEvent(event('dragstart'));d.dispatchEvent(event('dragover'));d.dispatchEvent(event('drop'));source.dispatchEvent(event('dragend'));f.flushFrames();await settle();const moves=f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='action_move');assert.equal(moves.length,region.startsWith('gutter')?1:0,region);if(moves.length)assertChange(moves[0],{kind:'put_item',id:f.action.id,parent_id:null});}});
test('one view rail and the display menu expose exact selected states, restore focus and close without a duplicate navigation',async(t)=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.perspectives=[{order:0,id:'saved',name:'Focus <raw> 日本語',description:'exact raw',query:{},definition_version:2}];d.getElementById('refresh').click();await settle();assert.deepEqual([...d.querySelectorAll('nav')].map(node=>node.getAttribute('aria-label')),['Views']);assert.equal(d.getElementById('navigationMenu'),null);assert.equal(d.querySelectorAll('[data-view="inbox"]').length,1);assert.equal(d.querySelector('[role="menuitemradio"]'),null);assert.equal(d.getElementById('scopePicker'),null);assert.equal(d.getElementById('refresh').getAttribute('aria-label'),'Refresh');const toggle=d.getElementById('navigationToggle'),rail=d.getElementById('viewRail');assert.equal(toggle.getAttribute('aria-controls'),'viewRail');assert.equal(toggle.getAttribute('aria-expanded'),'false');assert.equal(d.querySelector('#viewRail [data-view="inbox"]').getAttribute('aria-current'),'page');toggle.click();assert.equal(toggle.getAttribute('aria-expanded'),'true');assert.equal(rail.dataset.open,'true');assert.equal(d.activeElement.dataset.view,'inbox');d.querySelector('#viewRail [data-view="flagged"]').click();assert.equal(d.getElementById('scopeTitle').textContent,'Flagged');assert.equal(d.activeElement,toggle);assert.equal(rail.dataset.open,'false');assert.equal(toggle.getAttribute('aria-expanded'),'false');assert.equal(d.querySelector('#viewRail [data-view="flagged"]').getAttribute('aria-current'),'page');assert.equal(d.querySelector('#viewRail [data-view="inbox"]').hasAttribute('aria-current'),false);const display=d.getElementById('displayMenuToggle');display.click();assert.equal(d.activeElement.dataset.displayChoice,'active');d.querySelector('[data-display-choice="deferred"]').click();assert.equal(d.querySelector('[data-display-choice="deferred"]').getAttribute('aria-checked'),'true');assert.equal(d.getElementById('displayMenu').hidden,false);d.getElementById('displayMenu').dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(d.activeElement,display);toggle.click();d.querySelector('[data-focus-key="perspective:saved"]').click();assert.equal(d.getElementById('scopeTitle').textContent,'Focus <raw> 日本語');assert.equal(d.querySelector('#scopeTitle raw'),null);assert.equal(rail.dataset.open,'false');toggle.click();d.querySelector('.list-panel').dispatchEvent(new w.Event('pointerdown',{bubbles:true}));assert.equal(rail.dataset.open,'false');toggle.click();rail.dispatchEvent(new w.Event('pointerdown',{bubbles:true}));assert.equal(rail.dataset.open,'true','pointing inside the open rail keeps it open');d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(d.activeElement,toggle);assert.equal(rail.dataset.open,'false');f.state.perspectives=[];d.getElementById('refresh').click();await settle();assert.equal(d.getElementById('scopeCount').textContent,'0');const unavailable=d.querySelector('#railPerspectiveButtons [aria-current="page"]');assert.equal(unavailable.disabled,true);assert.equal(unavailable.textContent,'Unavailable perspective');toggle.click();assert.equal(d.activeElement.dataset.view,'inbox','a disabled current item passes focus to the first view');});
test('header blank creation defers original IME and later explicit navigation cancels it',async(t)=>{for(const later of [false,true]){const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window,node=d.getElementById('editNotes');node.dispatchEvent(new w.Event('compositionstart'));node.value='途中';d.getElementById('addMenuToggle').click();d.getElementById('addMenuProject').click();assert.equal(f.requests.some(r=>kindOf(f,r)==='project_add'),false);if(later)d.querySelector('[data-view="tags"]').click();node.value=' exact 完成 日本語 ';node.dispatchEvent(new w.Event('compositionend'));for(const [id,fn] of [...f.timers]){f.timers.delete(id);fn();}await settle();assert.equal((await itemOf(f,f.action.id)).notes,' exact 完成 日本語 ');assert.equal(f.requests.some(r=>kindOf(f,r)==='project_add'),false);assert.equal(d.getElementById('scopeTitle').textContent,later?'Tags':'Projects');if(!later){assert.equal(d.activeElement,d.getElementById('catalogEditName'));assert.equal(d.getElementById('catalogEditName').value,'');}}});
test('unknown header blank catalog retries exact request without pulling newer navigation back',async(t)=>{for(const kind of ['project','tag']){const f=createFixture(verificationWidgetHtml);t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;d.getElementById('discardNext').checked=true;d.getElementById('addMenuToggle').click();d.getElementById(kind==='project'?'addMenuProject':'addMenuTag').click();await settle();await fillCreation(f,'catalogEditName','Created '+kind);for(const fn of [...f.timers.values()])fn();await settle();assert.equal(d.getElementById('unknown').hidden,false);const isAdd=r=>r.name==='apply_item_change'&&kindOf(f,r)===kind+'_add';const original=f.requests.find(isAdd).args;const created=itemChanges(f.requests.find(isAdd))[0];assert.equal(created.title??created.name,'Created '+kind);d.querySelector('[data-view="history"]').click();d.getElementById('retry').click();await settle();assert.deepEqual(f.requests.filter(isAdd).map(r=>r.args),[original,original]);assert.equal(d.getElementById('scopeTitle').textContent,'Done & dropped');assert.equal(d.getElementById('catalogComposer').hidden,true);assert.equal(d.getElementById('unknown').hidden,true);}});
test('display checkboxes toggle multiple choices in place without writes, instructions or combination labels',async(t)=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;d.querySelector('[data-view="projects"]').click();const before=f.requests.filter(r=>r.name==='apply_item_change').length;d.getElementById('displayMenuToggle').click();const active=d.querySelector('[data-display-choice="active"]');assert.equal(active.getAttribute('role'),'menuitemcheckbox');assert.equal(active.getAttribute('aria-checked'),'true');active.dispatchEvent(new w.KeyboardEvent('keydown',{key:' ',bubbles:true}));assert.equal(active.getAttribute('aria-checked'),'false');assert.equal(d.getElementById('displayMenu').hidden,false);assert.equal(d.activeElement,active);const done=d.querySelector('[data-display-choice="completed"]');done.focus();done.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));assert.equal(done.getAttribute('aria-checked'),'true');assert.equal(d.getElementById('displayMenu').hidden,false);assert.equal(d.activeElement,done);assert.equal(f.requests.filter(r=>r.name==='apply_item_change').length,before);assert.equal(d.getElementById('creationHint'),null);assert.equal(d.getElementById('addAction').hasAttribute('aria-describedby'),false);assert.equal(d.getElementById('scopeSummary'),null);assert.doesNotMatch(d.getElementById('displayMenu').textContent,/Not deferred|Any Defer|Completed \+ Dropped/);});
test('Action detail toolbar keeps status and Flag icon-only, date editors open from their chips and unified Defer preserves partial raw intent',async(t)=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);const d=f.dom.window.document,w=f.dom.window;assert.equal(d.querySelector('#editor details'),null);for(const id of ['classificationDetails','organizeDetails','deferDetails'])assert.equal(d.getElementById(id).tagName,'SECTION');assert.equal(d.getElementById('actionClassification'),null);assert.equal(d.getElementById('dateTimezone'),null);assert.equal(d.getElementById('saveState'),null);assert.equal(d.getElementById('catalogSaveState'),null);const flag=d.getElementById('editFlag');assert.equal(flag.parentElement,d.getElementById('statusIcons').parentElement);assert(flag.parentElement.classList.contains('editor-toolbar'));assert.equal(d.querySelectorAll('#statusIcons button').length,4);assert.equal(d.querySelector('#statusIcons #editFlag'),null);for(const [chip,editor] of [['dueChip','organizeDetails'],['deferChip','deferDetails']]){assert.equal(d.getElementById(editor).hidden,true);d.getElementById(chip).click();assert.equal(d.getElementById(editor).hidden,false);assert.equal(d.getElementById(chip).getAttribute('aria-expanded'),'true');}assert.equal(d.getElementById('organizeDetails').hidden,true,'one date editor at a time');assert.equal(flag.tagName,'BUTTON');assert.equal(flag.textContent,'');flag.click();await settle();assert.equal(flag.getAttribute('aria-pressed'),'true');assert.equal(f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='edit').length,1);const date=d.getElementById('deferDate'),time=d.getElementById('deferUntil');assert.equal(time.type,'text');assert.equal(time.parentElement.querySelector('.clock-tail').textContent,'--:--:--');time.value='1';time.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(time.parentElement.querySelector('.clock-tail').textContent,'-:--:--');d.getElementById('refresh').click();await settle();assert.equal(time.value,'1');date.value='';date.dispatchEvent(new w.Event('input',{bubbles:true}));date.value='2026-10-04';date.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(time.value,'09:00');time.value='12:34:56.123';time.dispatchEvent(new w.Event('input',{bubbles:true}));date.value='2026-10-05';date.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(time.value,'12:34:56.123');time.value='';time.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.getElementById('refresh').dataset.state,'ready');assert.equal(d.getElementById('localSaveText').textContent,'Changes need attention');d.getElementById('refresh').click();await settle();assert.equal(time.value,'');assert.equal(d.getElementById('refresh').dataset.state,'ready');assert.equal(d.getElementById('localSaveText').textContent,'Changes need attention');date.value='';date.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.getElementById('refresh').dataset.state,'ready');date.dispatchEvent(new w.Event('blur'));await settle();assert.equal(d.getElementById('refresh').dataset.state,'ready');});
test('v2 global perspective order is rendered flat without parent insertion or tree reordering',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 const childId='00000000-0000-4000-8000-000000000201',sortedId='00000000-0000-4000-8000-000000000202',childOnlyId='00000000-0000-4000-8000-000000000203';const child={...f.action,id:childId,title:'A child',revision:1,parent_id:f.action.id,order:1,status:'active',is_deferred:false,created_at:f.action.created_at,updated_at:f.action.updated_at};f.action.is_deferred=false;
 f.state.actions.push(child);f.state.perspectives=[{order:0,id:sortedId,name:'Sorted',definition_version:2,query:{where:{field:'status',op:'in',values:['active']},order_by:[{field:'title',direction:'asc'}]}}];
 d.getElementById('refresh').click();await settle();d.querySelector('[data-focus-key="perspective:'+sortedId+'"]').click();
 assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),[childId,f.action.id]);
 f.state.perspectives=[{order:0,id:childOnlyId,name:'Child only',definition_version:2,query:{where:{field:'project_id',op:'eq',value:null}}}];
 f.action.project_id='some-project';child.project_id=null;d.getElementById('refresh').click();await settle();d.querySelector('[data-focus-key="perspective:'+childOnlyId+'"]').click();
 assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),[childId]);
});
test('all-view Add reveals ordinary active actions without altering display choices and never reuses an off-view selection',async(t)=>{for(const view of ['inbox','projects','tags','flagged','history','perspective']){const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;selectFirst(f);if(view==='perspective'){f.state.perspectives=[{order:0,id:'none',name:'None',query:{where:{field:'status',op:'eq',value:'dropped'}},definition_version:2}];d.getElementById('refresh').click();await settle();d.querySelector('[data-focus-key="perspective:none"]').click();}else d.querySelector('[data-view="'+view+'"]').click();assert.equal(d.getElementById('addAction').disabled,false);d.getElementById('addAction').click();await settle();assert.equal(f.requests.some(r=>kindOf(f,r)==='add'),false);assert.equal(d.getElementById('editTitle').value,'');await fillCreation(f);const create=f.requests.find(r=>kindOf(f,r)==='add');assert.equal(changeOf(create).parent_id,null);assert.equal(changeOf(create).project_id,null);assert.equal(d.getElementById('editTitle').value,'New action');assert.equal(d.getElementById('editor').hidden,false);assert.equal(Boolean(d.querySelector('[data-action-id="'+((await f.readItems()).find(item=>item.title==='New action')?.id??'none')+'"]')),view!=='perspective');if(view==='perspective')assert.equal(d.querySelectorAll('.action-row').length,0);d.querySelector('[data-view="history"]').click();assert.equal(d.getElementById('retained').hidden,false);}});
test('Due and Defer use date plus explicit24h clocks and retain partial numeric input across refresh',async(t)=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);const d=f.dom.window.document,w=f.dom.window;for(const [dateId,timeId] of [['editDue','dueTime'],['deferDate','deferUntil']]){const date=d.getElementById(dateId),time=d.getElementById(timeId);assert.equal(date.type,'date');assert.equal(time.type,'text');assert.equal(time.getAttribute('inputmode'),'numeric');date.value='2026-10-08';date.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(time.value,'09:00');time.value='2315';time.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(time.value,'23:15');time.value='23';time.dispatchEvent(new w.Event('input',{bubbles:true}));d.getElementById('refresh').click();await settle();assert.equal(time.value,'23');assert.equal(d.getElementById('refresh').dataset.state,'ready');assert.equal(d.getElementById('localSaveText').textContent,'Changes need attention');}});

test('Action Add waits for original IME final text before serial creation',async(t)=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window,node=d.getElementById('editNotes');node.dispatchEvent(new w.Event('compositionstart'));node.value='途中';d.getElementById('addAction').click();assert.equal(f.requests.some(r=>kindOf(f,r)==='add'),false);node.value=' exact 完成 ';node.dispatchEvent(new w.Event('compositionend'));await settle();assert.equal(f.requests.some(r=>kindOf(f,r)==='add'),false);await fillCreation(f);const writes=f.requests.filter(r=>r.name==='apply_item_change');assert.equal(kindOf(f,writes[0]),'edit');assert.equal(changeOf(writes[0]).notes,' exact 完成 ');assert.equal(kindOf(f,writes[1]),'add');assert.equal(changeOf(writes[1]).parent_id,f.action.id);});
test('field validation stays beside its responsible input and Refresh owns one global status at header right',async(t)=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window,refresh=d.getElementById('refresh');assert.equal(d.getElementById('saveIndicator'),null);assert.equal(refresh.parentElement.lastElementChild,refresh);assert.equal(refresh.getAttribute('aria-label'),'Refresh');assert.equal(refresh.getAttribute('aria-describedby'),'refreshStatus');assert.equal(d.getElementById('refreshStatus').parentElement,refresh);assert.equal(refresh.querySelectorAll('svg').length,1);const date=d.getElementById('editDue'),time=d.getElementById('dueTime');assert.equal(time.placeholder,'HH:mm');assert.equal(time.value,'');date.value='2026-10-09';date.dispatchEvent(new w.Event('input',{bubbles:true}));time.value='13:';time.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(time.value,'13:');assert.equal(time.getAttribute('aria-invalid'),'true');assert.equal(time.getAttribute('aria-describedby'),'dueError');assert.equal(date.getAttribute('aria-invalid'),'false');assert.equal(d.getElementById('dueError').hidden,false);assert.equal(d.getElementById('dueError').closest('#organizeDetails').id,'organizeDetails');time.dispatchEvent(new w.Event('blur'));await settle();assert.equal(d.getElementById('saveProblem').hidden,true);assert.equal(refresh.dataset.state,'ready');assert.equal(d.getElementById('localSaveText').textContent,'Changes need attention');refresh.click();await settle();assert.equal(time.value,'13:');assert.equal(time.getAttribute('aria-invalid'),'true');time.value='1317';time.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(time.value,'13:17');assert.equal(time.getAttribute('aria-invalid'),'false');assert.equal(time.hasAttribute('aria-describedby'),false);assert.equal(d.getElementById('dueError').hidden,true);time.dispatchEvent(new w.Event('blur'));await settle();assert.equal(refresh.dataset.state,'ready');const title=d.getElementById('editTitle');title.value='x'.repeat(201);title.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(title.getAttribute('aria-invalid'),'true');assert.equal(title.getAttribute('aria-describedby'),'titleError');assert.equal(d.getElementById('titleError').parentElement,title.parentElement);title.dispatchEvent(new w.Event('blur'));await settle();assert.equal(d.getElementById('saveProblem').hidden,true);title.value='Corrected';title.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.getElementById('titleError').hidden,true);assert.equal(title.getAttribute('aria-invalid'),'false');});
test('repeated Add replaces local objects instead of creating unnamed parent chains',async t=>{for(const kind of ['action','project','tag']){const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;const add=()=>{if(kind==='action')d.getElementById('addAction').click();else d.getElementById('addMenu'+(kind==='project'?'Project':'Tag')).click();};add();const field=d.getElementById(kind==='action'?'editTitle':'catalogEditName');field.value='Discard selected draft';field.dispatchEvent(new w.Event('input',{bubbles:true}));add();await settle();const rows=d.querySelectorAll(kind==='action'?'.action-row[data-action-id^="local:"]':'.catalog-row[data-catalog-id^="local:"]');assert.equal(rows.length,1);assert.equal(rows[0].getAttribute('aria-level'),'1');assert.equal(field.value,'');assert.equal(f.requests.filter(r=>r.name==='apply_item_change').length,0);d.getElementById(kind==='action'?'closeEditor':'catalogClose').click();await settle();assert.equal(d.querySelectorAll('[data-action-id^="local:"],[data-catalog-id^="local:"]').length,0);}});
test('Tag keyboard chooser exposes relative before and after with one typed move request',async t=>{const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.tags=[{id:'1f0c2b3a-4d5e-4f60-8a71-2b3c4d5e6f70',name:'One',order:0,parent_id:null},{id:'2a1b3c4d-5e6f-4071-8b82-3c4d5e6f7081',name:'Two',order:1,parent_id:null}];d.getElementById('refresh').click();await settle();d.querySelector('[data-view="tags"]').click();const source=d.querySelector('[data-catalog-id="2a1b3c4d-5e6f-4071-8b82-3c4d5e6f7081"] .catalog-select');source.dispatchEvent(new w.KeyboardEvent('keydown',{key:' ',bubbles:true}));assert.equal(d.querySelector('#movePlacement option[value="before"]').hidden,false);assert.equal(d.querySelector('#movePlacement option[value="after"]').hidden,false);d.getElementById('movePlacement').value='before';d.getElementById('movePlacement').dispatchEvent(new w.Event('change'));d.getElementById('moveDestination').value='1f0c2b3a-4d5e-4f60-8a71-2b3c4d5e6f70';d.getElementById('moveDestination').dispatchEvent(new w.Event('change'));d.getElementById('applyMove').click();await settle();const moves=f.requests.filter(r=>r.name==='apply_item_change');assert.equal(moves.length,1);assert.deepEqual(Object.fromEntries(itemChanges(moves[0]).map(c=>[c.id,c.order])),{'2a1b3c4d-5e6f-4071-8b82-3c4d5e6f7081':0,'1f0c2b3a-4d5e-4f60-8a71-2b3c4d5e6f70':1},'before places the Tag at the destination rank');});
test('closing an untouched Project or Tag inspector removes only its local row without writes',async t=>{for(const kind of ['project','tag']){const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;d.getElementById('addMenu'+(kind==='project'?'Project':'Tag')).click();await settle();assert.equal(d.querySelectorAll('.catalog-row[data-catalog-id^="local:"]').length,1);d.getElementById('catalogClose').click();await settle();assert.equal(d.querySelectorAll('.catalog-row[data-catalog-id^="local:"]').length,0);assert.equal(f.requests.filter(r=>r.name==='apply_item_change').length,0);}});

test('selection and refreshed row content retain focused child controls and never scroll focus recovery',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,row=d.querySelector('.action-row'),flag=row.querySelector('.flag'),select=row.querySelector('.action-select'),complete=row.querySelector('.complete');
 flag.focus();select.dispatchEvent(new w.MouseEvent('click',{bubbles:true,shiftKey:true}));
 assert.equal(row.querySelector('.flag'),flag);assert.equal(row.querySelector('.action-select'),select);assert.equal(row.querySelector('.complete'),complete);assert.equal(d.activeElement,flag);
 f.action.title='Changed externally';f.state.revision++;d.getElementById('refresh').click();await settle();
 assert.equal(row.querySelector('.flag'),flag);assert.equal(row.querySelector('.action-select'),select);assert.equal(d.activeElement,flag);assert.equal(select.textContent,'Changed externally');assert.match(complete.getAttribute('aria-label'),/Changed externally/);
});
test('Escape after an unselected drag exposes retained selection without replacing the focused action',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,select=d.querySelector('.action-select');select.focus();
 const pointer=(node,type,x)=>{const event=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{pointerId:{value:7},pointerType:{value:'mouse'},button:{value:0},clientX:{value:x},clientY:{value:120}});node.dispatchEvent(event);};
 pointer(select.closest('.action-row'),'pointerdown',20);pointer(w,'pointermove',40);assert.equal(d.getElementById('selectionBar').hidden,true);w.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
 assert.equal(d.getElementById('selectionBar').hidden,false);assert.equal(d.getElementById('selectionCount').textContent,'1 selected');assert.equal(d.querySelectorAll('.batch-selected').length,1);assert.equal(d.querySelector('.action-select'),select);assert.equal(d.activeElement,select);assert.equal(f.requests.some(r=>kindOf(f,r)==='action_move'),false);
});

test('unfinished IME raw draft and newer final text retain external correction conflict across refresh',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window,notes=d.getElementById('editNotes');notes.focus();notes.dispatchEvent(new w.Event('compositionstart'));notes.value='途中';notes.dispatchEvent(new w.Event('input',{bubbles:true}));notes.setSelectionRange(1,2);
 f.action.notes='external correction';f.state.revision++;const refresh=d.getElementById('refresh'),reads=f.requests.filter(r=>r.name==='list_items').length;assert.equal(refresh.dataset.refreshing,undefined,'initial read is complete');refresh.click();await settle();assert.equal(f.requests.filter(r=>r.name==='list_items').length,reads,'refresh remains queued while IME is active');assert.equal(d.getElementById('editNotes'),notes);assert.equal(notes.value,'途中');assert.equal(notes.selectionStart,1);assert.equal(notes.selectionEnd,2);assert.equal(d.activeElement,notes);assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);
 notes.value='新しい完成';notes.dispatchEvent(new w.Event('compositionend'));await settle();assert.equal(f.requests.filter(r=>r.name==='list_items').length,reads+3,'the queued read checks the head, reads the changed state, and rereads the trimmed history head after final IME input');assert.equal((await itemOf(f,f.action.id)).notes,'external correction');assert.equal(d.getElementById('useMine').hidden,false);for(const fn of [...f.timers.values()])fn();await settle();assert.equal(notes.value,'新しい完成');assert.equal((await itemOf(f,f.action.id)).notes,'external correction');assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);d.getElementById('useMine').click();await settle();assert.equal((await itemOf(f,f.action.id)).notes,'新しい完成');
});

test('reordering a retained row restores its exact focused control without requesting scroll',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.actions.push({...f.action,id:'second',title:'Second',order:1});d.getElementById('refresh').click();await settle();
 const flag=d.querySelector('.flag'),calls=[],focus=w.HTMLElement.prototype.focus;w.HTMLElement.prototype.focus=function(options){calls.push(options);return focus.call(this,options);};flag.focus({preventScroll:true});calls.length=0;
 f.action.order=2;f.state.actions.reverse();f.state.revision++;d.getElementById('refresh').click();await settle();assert.equal(d.querySelectorAll('.flag')[1],flag);assert.equal(d.activeElement,flag);assert(calls.every(options=>options?.preventScroll===true));
});

test('canceled duplicate Tag gesture and same-view display changes preserve occurrence keys and visible selection controls',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.tags=[{id:'one',name:'One',order:0},{id:'two',name:'Two',order:1}];f.action.tags=f.state.tags;f.action.is_deferred=false;d.getElementById('refresh').click();await settle();d.querySelector('[data-view="tags"]').click();const rows=[...d.querySelectorAll('.action-row')],keys=rows.map(row=>row.dataset.occurrenceKey);rows[0].querySelector('.action-select').click();rows[1].querySelector('.action-select').dispatchEvent(new w.MouseEvent('click',{bubbles:true,shiftKey:true}));
 const pointer=(node,type,x)=>{const e=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(e,{pointerId:{value:3},pointerType:{value:'mouse'},button:{value:0},clientX:{value:x},clientY:{value:130}});node.dispatchEvent(e);};pointer(rows[0],'pointerdown',10);pointer(w,'pointermove',30);w.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
 const selected=()=>[...d.querySelectorAll('.batch-selected')].map(row=>row.dataset.occurrenceKey);assert.deepEqual(selected(),keys);assert.equal(d.getElementById('selectionCount').textContent,'2 rows · 1 actions');assert.equal(d.getElementById('selectionBar').hidden,false);
 d.querySelector('[data-display-choice="completed"]').click();assert.deepEqual(selected(),keys);assert.equal(d.getElementById('selectionBar').hidden,false);assert.equal(f.requests.some(r=>kindOf(f,r)==='action_move'),false);
});


test('Refresh retains read provenance while local save feedback and exact recovery remain separate',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window,refresh=d.getElementById('refresh'),live=d.getElementById('refreshStatus'),row=d.querySelector('.action-row'),notes=d.getElementById('editNotes');
 const shape=refresh.querySelector('svg').innerHTML;f.setLost(true);
 notes.value='Retain this proposal';notes.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.getElementById('localSaveText').textContent,'Changes waiting to save');
 notes.dispatchEvent(new w.Event('blur'));await settle();assert.equal(refresh.dataset.state,'ready');assert.equal(live.textContent,'Up to date.');assert.equal(d.getElementById('localSaveText').textContent,'Saving changes');assert.equal(refresh.getAttribute('aria-busy'),'false');assert.equal(d.querySelector('.action-row'),row);assert.equal(d.getElementById('editNotes'),notes);assert.equal(notes.disabled,false);
 const sent=f.requests.find(request=>request.name==='apply_item_change');assert(sent);for(const callback of [...f.timers.values()])callback();await settle();assert.equal(refresh.dataset.state,'ready');assert.equal(d.getElementById('unknown').hidden,false);assert.equal(d.getElementById('unknown').parentElement.id,'actionFeedback');
 f.setLost(false);d.getElementById('retry').click();await settle();assert.deepEqual(f.requests.filter(request=>request.name==='apply_item_change').at(-1).args,sent.args);assert.equal(d.getElementById('unknown').hidden,true);assert.equal(refresh.querySelector('svg').innerHTML,shape);assert.equal(d.getElementById('refresh'),refresh);assert.equal(d.getElementById('refreshStatus'),live);
 const title=d.getElementById('editTitle');title.value='x'.repeat(201);title.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(refresh.dataset.state,'ready');assert.equal(d.getElementById('localSaveText').textContent,'Changes need attention');assert.equal(d.getElementById('actionRecoveryToggle').hidden,false);
 const reads=f.requests.filter(request=>request.name==='list_items').length;refresh.click();await settle();assert.equal(f.requests.filter(request=>request.name==='list_items').length,reads+1);assert.equal(d.getElementById('localSaveText').textContent,'Changes need attention');
});


test('header resize invalidates active drag geometry while unchanged pointer motion retains the cache',async t=>{
 let resized;const observed=[];class ResizeObserver{constructor(callback){resized=callback;}observe(node){observed.push(node);}disconnect(){}}
 const f=createFixture(widgetHtml,{resizeObserver:ResizeObserver});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 for(const [index,title] of ['Destination A','Destination B'].entries()){const id='destination-'+index;f.state.actions.push({...f.action,id,title,order:index+1});}d.getElementById('refresh').click();await settle();assert(observed.includes(d.querySelector('header')));
 let offset=0,reads=0;const rows=[...d.querySelectorAll('.action-row')];for(const [index,row] of rows.entries()){row.getBoundingClientRect=()=>{reads++;return {left:0,right:300,top:offset+index*60,bottom:offset+(index+1)*60,height:60};};row.querySelector('.action-select').getBoundingClientRect=()=>({left:20,right:280,top:offset+index*60+10,bottom:offset+index*60+40,height:30});}
 d.getElementById('actions').getBoundingClientRect=()=>({left:0,right:300});d.querySelector('.list-panel').getBoundingClientRect=()=>({left:0,right:300});d.elementFromPoint=(x,y)=>rows[Math.min(rows.length-1,Math.max(0,Math.floor((y-offset)/60)))].querySelector('.action-select');
 const pointer=(target,type,x,y)=>{const event=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{pointerId:{value:9},pointerType:{value:'mouse'},button:{value:0},clientX:{value:x},clientY:{value:y}});target.dispatchEvent(event);};
 pointer(rows[0],'pointerdown',20,30);pointer(w,'pointermove',120,150);f.flushFrames();await settle();assert.match(d.getElementById('moveStatus').textContent,/Destination B/);const measured=reads;pointer(w,'pointermove',121,150);f.flushFrames();await settle();assert.equal(reads,measured);
 offset=60;resized([{target:d.querySelector('header')}]);assert.equal(f.frameCount(),1);f.flushFrames();await settle();assert(reads>measured);assert.match(d.getElementById('moveStatus').textContent,/Destination A/);assert.deepEqual([...d.querySelectorAll('.action-row')],rows);w.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
});
test('Action details open Title and Notes in view mode with structure, retained nodes and host-opened safe links',async t=>{
 const options={prepareState(state,action){action.title='Read https://example.com/a';action.notes='# Plan\n- [x] done\n- see [docs](https://example.com/docs)\n\n<img src=x onerror=alert(1)> [run](javascript:alert(1))';state.actions.push({...action,id:'empty',title:'Empty notes',notes:'',order:1});}};
 const f=createFixture(widgetHtml,options);t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;selectFirst(f);
 const toggle=d.getElementById('editText'),title=d.getElementById('titleView'),notes=d.getElementById('notesView');
 assert.equal(toggle.dataset.mode,'view');assert.equal(toggle.textContent,'Edit');assert.equal(toggle.getAttribute('aria-label'),'Edit Title and Notes');assert.equal(d.activeElement,toggle);
 assert.equal(d.getElementById('textEdit').hidden,true);assert.equal(d.getElementById('textView').hidden,false);
 assert.equal(title.textContent,'Read https://example.com/a');assert.equal(title.querySelector('a').getAttribute('href'),'https://example.com/a');
 assert.equal(notes.querySelector('h5').textContent,'Plan');assert.equal(notes.querySelector('.task-box').getAttribute('aria-label'),'Checked');
 assert.deepEqual([...notes.querySelectorAll('a')].map(a=>[a.textContent,a.getAttribute('href'),a.target,a.rel]),[['docs','https://example.com/docs','_blank','noopener noreferrer']]);
 assert.equal(notes.querySelector('img'),null);assert.match(notes.textContent,/<img src=x onerror=alert\(1\)> \[run\]\(javascript:alert\(1\)\)/);
 const nodes=[...notes.querySelectorAll('*')];d.getElementById('refresh').click();await settle();assert.deepEqual([...notes.querySelectorAll('*')],nodes);
 const click=new w.MouseEvent('click',{bubbles:true,cancelable:true});notes.querySelector('a').dispatchEvent(click);assert.equal(click.defaultPrevented,true);await settle();
 assert.deepEqual(f.requests.filter(r=>r.method==='ui/open-link').map(r=>r.args),[{url:'https://example.com/docs'}]);assert.equal(d.getElementById('refreshStatus').textContent,'Up to date.');
 options.openLink={isError:true};title.querySelector('a').click();await settle();assert.deepEqual(f.requests.filter(r=>r.method==='ui/open-link').at(-1).args,{url:'https://example.com/a'});assert.equal(d.getElementById('advisoryText').textContent,'The link could not be opened.');
 f.action.notes='Changed **elsewhere**';f.action.revision++;f.state.revision++;d.getElementById('refresh').click();await settle();assert.equal(notes.querySelector('strong').textContent,'elsewhere');
 d.querySelector('[data-action-id="empty"] .action-select').click();assert.equal(notes.textContent,'No notes');assert.equal(notes.querySelector('.text-placeholder').textContent,'No notes');
 assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);
});
test('explicit Edit and Done switch Title and Notes inputs, flush once and return focus to the toggle',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;selectFirst(f);
 const toggle=d.getElementById('editText'),title=d.getElementById('editTitle'),notes=d.getElementById('editNotes');
 toggle.click();assert.equal(toggle.dataset.mode,'edit');assert.equal(toggle.textContent,'Done');assert.equal(toggle.getAttribute('aria-label'),'Done editing Title and Notes');
 assert.equal(w.getComputedStyle(notes).minHeight,'240px');
 assert.equal(d.getElementById('textEdit').hidden,false);assert.equal(d.getElementById('textView').hidden,true);assert.equal(d.activeElement,title);assert.equal(title.selectionStart,title.value.length);
 notes.value='- first\n- https://example.com';notes.dispatchEvent(new w.Event('input',{bubbles:true}));toggle.click();
 assert.equal(toggle.dataset.mode,'view');assert.equal(d.activeElement,toggle);assert.deepEqual([...d.querySelectorAll('#notesView li')].map(li=>li.textContent),['first','https://example.com']);await settle();
 const edits=f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='edit');assert.equal(edits.length,1);assertChange(edits[0],{kind:'put_item',id:f.action.id,notes:'- first\n- https://example.com'});assert.equal((await itemOf(f,f.action.id)).notes,'- first\n- https://example.com');
 toggle.click();notes.dispatchEvent(new w.Event('compositionstart'));notes.value='途中';notes.dispatchEvent(new w.Event('input',{bubbles:true}));toggle.click();assert.equal(toggle.dataset.mode,'edit');
 notes.value='確定';notes.dispatchEvent(new w.Event('compositionend'));assert.equal(toggle.dataset.mode,'view');assert.equal(d.getElementById('notesView').textContent,'確定');await settle();
 assertChange(f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='edit').at(-1),{kind:'put_item',id:f.action.id,notes:'確定'});
});
test('invalid Title keeps Edit mode, selection change returns to view, and the invalid proposal reopens editable',async t=>{
 const f=createFixture(widgetHtml,{prepareState(state,action){state.actions.push({...action,id:'second',title:'Second',notes:'',order:1});}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;selectFirst(f);editText(f);
 const toggle=d.getElementById('editText'),title=d.getElementById('editTitle');title.value='';title.dispatchEvent(new w.Event('input',{bubbles:true}));toggle.focus();toggle.click();
 assert.equal(toggle.dataset.mode,'edit');assert.equal(d.activeElement,title);assert.equal(d.getElementById('titleError').hidden,false);
 d.querySelector('[data-action-id="second"] .action-select').click();assert.equal(toggle.dataset.mode,'view');assert.equal(d.getElementById('titleView').textContent,'Second');assert.equal(d.activeElement,toggle);
 d.querySelector('[data-action-id="'+f.action.id+'"] .action-select').click();assert.equal(toggle.dataset.mode,'edit');assert.equal(d.activeElement,title);assert.equal(title.value,'');
 title.value='Fixed';title.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(toggle.dataset.mode,'edit');toggle.click();assert.equal(toggle.dataset.mode,'view');assert.equal(d.getElementById('titleView').textContent,'Fixed');
 d.getElementById('closeEditor').click();await settle();assert.equal(d.getElementById('editor').hidden,true);selectFirst(f);assert.equal(toggle.dataset.mode,'view');
});
test('new Action starts in Edit mode and stays editing through local identity confirmation',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;d.getElementById('addAction').click();await settle();
 const toggle=d.getElementById('editText'),title=d.getElementById('editTitle');assert.equal(toggle.dataset.mode,'edit');assert.equal(d.activeElement,title);
 title.value='Created';title.dispatchEvent(new w.Event('input',{bubbles:true}));for(const fn of [...f.timers.values()])fn();await settle();
 const created=(await f.readItems()).find(item=>item.title==='Created');assert.ok(created);assert.equal(d.querySelector('.action-select[aria-pressed="true"]').closest('.action-row').dataset.actionId,created.id);
 assert.equal(toggle.dataset.mode,'edit');assert.equal(d.activeElement,title);toggle.click();assert.equal(toggle.dataset.mode,'view');assert.equal(d.getElementById('titleView').textContent,'Created');
});


test('the widget lands on Inbox and names the document after the view and what waits on the person, never Action text',async t=>{
 const f=createFixture(widgetHtml,{startView:'landing',prepareState:(state,action)=>{action.flagged=true;}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document;
 assert.equal(d.querySelector('#viewRail [data-view="inbox"]').getAttribute('aria-current'),'page');assert.equal(d.getElementById('scopeTitle').textContent,'Inbox');
 assert.equal(d.getElementById('nowView'),null);assert.equal(d.getElementById('nowCapture'),null);assert.equal(d.querySelector('#viewRail [data-view="now"]'),null);
 assert.equal(d.title,'Inbox');assert.equal(d.title.includes('保存済み'),false);
 assert.equal(d.querySelector('[data-rail-count="inbox"]').textContent,'1');assert.equal(d.querySelector('[data-rail-count="flagged"]').textContent,'1');

 d.querySelector('#viewRail [data-view="flagged"]').click();await settle();assert.equal(d.title,'Flagged');
 selectFirst(f);await settle();assert.equal(d.title,'Flagged','opening an Action keeps its text out of the title');
});

test('Changes restores the retained Item receipts newest first and reads them without writing',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 d.querySelector('[data-view="changes"]').click();await settle();
 const cards=[...d.querySelectorAll('#changesView .change-card')];
 assert(cards.length>=1,'the seeded receipt is shown');
 assert.doesNotMatch(d.body.textContent,/change history is not available/);
 assert.equal(f.requests.filter(r=>r.name==='undo_item_change').length,0);
 assert.equal(f.requests.filter(r=>r.name==='apply_item_change').length,0);
 assert(f.requests.some(r=>r.name==='get_changes'),'history is read through get_changes');
});
test('Changes shows Undo only for a save no later change conflicts with, and that button sends the exact undo',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();
 const host=await f.hostReady,row=itemRow(f.action,'action');
 const seeded='00000000-0000-4000-8000-000000000001',later='00000000-0000-4000-8000-000000000002';
 const d=f.dom.window.document;
 d.querySelector('[data-view="changes"]').click();await settle();
 await host.commitRows([{table:'items',before:row,after:{...row,title:'Later correction',revision:2,updated_at:'2026-10-02T04:00:00.000Z'}}]);
 d.getElementById('refresh').click();await settle();
 const card=id=>d.querySelector(`#changesView .change-card[data-operation-id="${id}"]`);
 assert.equal(card(seeded).querySelector('[data-undo]'),null,'a save a later change conflicts with offers no Undo');
 assert.match(card(seeded).textContent,/Can’t undo: a later change to the same item would be lost\./);
 assert.notEqual(card(later).querySelector(`[data-undo="${later}"]`),null,'the latest save offers Undo');
 card(later).querySelector(`[data-undo="${later}"]`).click();await settle();
 const undo=f.requests.filter(r=>r.name==='undo_item_change');
 assert.equal(undo.length,1);assert.equal(undo[0].args.undo_of,later);assert.equal(undo[0].args.schemaVersion,2);assert.equal(undo[0].args.expected_revision,2);
 assert.equal((await f.readItems()).find(item=>item.id===f.action.id).title,f.action.title,'the Undo restores the record the later save changed');
});
test('Action details name status choices by accessible label only, set Hide until with a quick date and show who added and changed it',async t=>{
 const f=createFixture(widgetHtml,{prepareState:(state,action)=>{action.created_by={id:'client-1',kind:'client'};action.updated_by={id:'owner',kind:'user'};}});t.after(()=>f.dom.window.close());await settle();
 selectFirst(f);await settle();const d=f.dom.window.document;
 assert.equal(d.getElementById('createdBy').textContent,'by AI');assert.equal(d.getElementById('updatedBy').textContent,'by you');for(const removed of ['#statusHint','.field-help','.notes-label'])assert.equal(d.querySelector(removed),null,removed);
 assert.deepEqual([...d.querySelectorAll('#statusIcons [data-status]')].map(b=>[b.getAttribute('aria-label'),b.textContent]),[['Open',''],['Waiting',''],['Done',''],['Dropped','']]);
 d.querySelector('[data-quick-date="defer:tomorrow"]').click();await settle();
 assert.match(d.getElementById('deferDate').value,/^\d{4}-\d{2}-\d{2}$/);assert.equal(d.getElementById('deferUntil').value,'09:00');
 for(const fn of [...f.timers.values()])fn();await settle();
 const defer=f.requests.filter(r=>r.name==='apply_item_change'&&kindOf(f,r)==='defer');assert.equal(defer.length,1,'one Defer save for the chosen date');
 d.querySelector('[data-status="on-hold"]').click();await settle();
 assert.equal(d.querySelector('[data-status="on-hold"]').getAttribute('aria-pressed'),'true');assert.equal(d.querySelector('#editor .status-hint'),null);
});

const activeTouches=new WeakMap();
const touchAt=(w,target,type,x,y=130,id=11,options={})=>{let contacts=activeTouches.get(w);if(!contacts){contacts=new Map();activeTouches.set(w,contacts);}let origin=contacts.get(id)?.target||target;if(type==='touchstart'){origin=target;contacts.set(id,{target:origin,x,y});}const point={identifier:id,target:origin,clientX:x,clientY:y};if(type==='touchmove'&&contacts.has(id))contacts.set(id,{target:origin,x,y});const touches=type==='touchend'||type==='touchcancel'?[]:[...contacts].map(([identifier,item])=>({identifier,target:item.target,clientX:item.x,clientY:item.y}));const event=new w.Event(type,{bubbles:true,cancelable:options.cancelable??true});Object.defineProperties(event,{touches:{value:touches},changedTouches:{value:[point]}});origin.dispatchEvent(event);if(type==='touchend'||type==='touchcancel')contacts.delete(id);return event;};
const runTimers=f=>{for(const [id,fn] of [...f.timers]){f.timers.delete(id);fn();}};

const mobileMatchMedia=query=>({matches:query.replaceAll(' ','')==='(max-width:850px)',media:query});
const wideMatchMedia=query=>({matches:false,media:query});
const penAt=(w,target,type,x,y,id=21)=>{const event=new w.Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{pointerType:{value:'pen'},pointerId:{value:id},isPrimary:{value:true},button:{value:0},clientX:{value:x},clientY:{value:y}});target.dispatchEvent(event);return event;};
test('touch swipes finish an action, Done first and Dropped further along, and the opposite swipe resists without choosing an action',async t=>{
 for(const [dx,expected] of [[100,'done'],[200,'drop'],[-100,null],[30,null]]){
  const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia});t.after(()=>f.dom.window.close());await settle();
  const d=f.dom.window.document,w=f.dom.window,row=d.querySelector('.action-row'),select=row.querySelector('.action-select');row.getBoundingClientRect=()=>({left:0,right:300,top:100,bottom:160,width:300,height:60});
  touchAt(w,select,'touchstart',20);const move=touchAt(w,w,'touchmove',20+dx);
  assert.equal(move.defaultPrevented,true,String(dx));assert.equal(row.classList.contains('swiping'),true);assert.equal(row.style.getPropertyValue('--swipe-offset'),(dx>0?dx:-16)+'px','a swipe that finishes follows the finger; the opposite one only resists');
  assert.equal(row.dataset.swipeSide,dx>0?'finish':undefined);assert.equal(row.dataset.swipe,expected??undefined);
  const scroll=touchAt(w,select,'touchmove',20+dx);assert.equal(scroll.defaultPrevented,true,'a swipe keeps the list from scrolling');
  touchAt(w,w,'touchend',20+dx);select.click();await settle();runTimers(f);await settle();
  assert.equal(row.classList.contains('swiping'),false);assert.equal(row.dataset.swipeSide,undefined);assert.equal(row.style.getPropertyValue('--swipe-offset'),'');
  const writes=f.requests.filter(r=>r.name==='apply_item_change');
  if(expected==='done'){assert.deepEqual(writes.map(r=>[kindOf(f,r),changeOf(r).id]),[['complete',f.action.id]]);assert.equal((await itemOf(f,f.action.id)).status,'completed');}
  else if(expected==='drop'){assert.deepEqual(writes.map(r=>[kindOf(f,r),changeOf(r).status]),[['status','dropped']]);assert.equal((await itemOf(f,f.action.id)).status,'dropped');}
  else assert.equal(writes.length,0,String(dx));
  assert.equal(d.getElementById('editor').hidden,true,'the tap the browser sends after a swipe does not open the action');
 }
});

test('finished actions only resist a finishing swipe',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia,prepareState:(state,action)=>{action.status='completed';}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,w=f.dom.window;d.querySelector('[data-view="history"]').click();await settle();const row=d.querySelector('.action-row');row.getBoundingClientRect=()=>({left:0,right:300,top:100,bottom:160,width:300,height:60});
 for(const dx of [200,-200]){touchAt(w,row.querySelector('.action-select'),'touchstart',150);touchAt(w,w,'touchmove',150+dx);assert.equal(row.dataset.swipeSide,undefined);assert.equal(row.dataset.swipe,undefined);assert.equal(row.style.getPropertyValue('--swipe-offset'),(dx>0?16:-16)+'px');touchAt(w,w,'touchend',150+dx);}
 await settle();runTimers(f);await settle();assert.equal(f.requests.filter(r=>r.name==='apply_item_change').length,0);assert.equal(d.getElementById('editor').hidden,true);
});

test('a long touch press lifts an action to move it: released in place it opens the Move chooser, dragged it moves',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,w=f.dom.window,row=d.querySelector('.action-row'),select=row.querySelector('.action-select');
 touchAt(w,select,'touchstart',20);touchAt(w,w,'touchmove',24,133);const early=touchAt(w,select,'touchmove',25,134);assert.equal(early.defaultPrevented,false,'a pending press still lets the list scroll');
 runTimers(f);assert.equal(row.classList.contains('lifted'),true);
 touchAt(w,w,'touchend',24,133);select.click();await settle();
 assert.equal(row.classList.contains('lifted'),false);assert.equal(d.getElementById('moveChooser').hidden,false);assert.equal(d.activeElement,d.getElementById('movePlacement'));assert.equal(d.getElementById('editor').hidden,true);
 d.getElementById('cancelMove').click();assert.equal(d.activeElement.dataset.focusKey,'select:'+f.action.id);
 assert.equal(d.querySelector('main').dataset.mobileScreen,'list');d.getElementById('moveStatus').textContent='';const currentSelect=d.querySelector('.action-row .action-select');touchAt(w,currentSelect,'touchstart',20,130,12);runTimers(f);assert.equal(d.querySelector('.action-row').classList.contains('lifted'),true,'the second contact reaches the held phase; status='+d.getElementById('moveStatus').textContent);touchAt(w,w,'touchmove',20,190,12);assert.equal(f.frameCount(),1,'moving the held row starts the ordinary drag');
 touchAt(w,w,'touchcancel',20,190,12);assert.equal(f.frameCount(),0);assert.equal(d.querySelector('.action-row').classList.contains('lifted'),false);assert.equal(f.requests.some(r=>kindOf(f,r)==='action_move'),false);
});

test('wide split keeps row touch and pen holds available while the Action inspector is open',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:wideMatchMedia});t.after(()=>f.dom.window.close());await settle();selectFirst(f);await settle();
 const d=f.dom.window.document,w=f.dom.window,row=d.querySelector('.action-row'),select=row.querySelector('.action-select');
 assert.equal(d.querySelector('main').hasAttribute('data-mobile-screen'),false);assert.equal(d.getElementById('editor').hidden,false);
 touchAt(w,select,'touchstart',20,130,31);runTimers(f);assert.equal(row.classList.contains('lifted'),true,'the visible wide-list row can begin a touch hold');
 touchAt(w,w,'touchend',20,130,31);await settle();assert.equal(d.getElementById('moveChooser').hidden,false);d.getElementById('cancelMove').click();
 const current=d.querySelector('.action-row .action-select');penAt(w,current,'pointerdown',20,130,32);runTimers(f);assert.equal(d.querySelector('.action-row').classList.contains('lifted'),true,'the visible wide-list row can begin a pen hold');
 penAt(w,d.body,'pointerup',20,130,32);await settle();assert.equal(d.getElementById('moveChooser').hidden,false,'pen release is observed at the window even outside the list');assert.equal(d.querySelector('.action-row').classList.contains('lifted'),false);d.getElementById('cancelMove').click();
 assert.equal(d.getElementById('editor').hidden,false,'wide inspector remains open through row movement');
});

test('a touch that scrolls first never becomes a swipe or a hold, and a plain tap still opens the action',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,w=f.dom.window,row=d.querySelector('.action-row'),select=row.querySelector('.action-select'),list=d.querySelector('.list-panel');list.scrollTop=100;
 touchAt(w,select,'touchstart',20,130);touchAt(w,w,'touchmove',26,170);runTimers(f);
 const scroll=touchAt(w,select,'touchmove',26,171);assert.equal(scroll.defaultPrevented,false);
 assert.equal(row.classList.contains('lifted'),false);assert.equal(row.classList.contains('swiping'),false);touchAt(w,w,'touchcancel',26,170);
 touchAt(w,select,'touchstart',20,130,12);touchAt(w,w,'touchend',21,131,12);select.click();await settle();assert.equal(d.getElementById('editor').hidden,false);
});

test('Sign out sits at the end of the views only when the host offers it and asks the host to sign out',async t=>{
 const f=createFixture(widgetHtml,{initialize:{hostCapabilities:{experimental:{signOut:{}}},hostContext:{platform:'web',displayMode:'fullscreen',availableDisplayModes:['fullscreen']}}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,signOut=d.getElementById('signOut');assert.equal(signOut.hidden,false);assert.equal(signOut.closest('nav'),d.getElementById('viewRail'));assert.equal(d.getElementById('viewRail').lastElementChild,signOut);
 signOut.click();await settle();assert.deepEqual(f.requests.filter(r=>r.method==='web/sign-out'),[{method:'web/sign-out'}]);
 const plain=createFixture(widgetHtml,{initialize:{hostCapabilities:{},hostContext:{platform:'web',displayMode:'inline',availableDisplayModes:['inline','fullscreen']}}});t.after(()=>plain.dom.window.close());await settle();
 assert.equal(plain.dom.window.document.getElementById('signOut').hidden,true);
});

test('a long touch press on a Tag row lifts it and, released in place, opens the Tag Move chooser without swiping',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;f.state.tags=[{id:'one',name:'One',order:0,parent_id:null},{id:'two',name:'Two',order:1,parent_id:null}];d.getElementById('refresh').click();await settle();d.querySelector('[data-view="tags"]').click();
 const row=d.querySelector('[data-catalog-id="two"]'),captured=new Set();row.setPointerCapture=id=>captured.add(id);row.hasPointerCapture=id=>captured.has(id);row.releasePointerCapture=id=>captured.delete(id);
 touchAt(w,row.querySelector('.catalog-select'),'touchstart',20);touchAt(w,w,'touchmove',80,131);assert.equal(row.classList.contains('swiping'),false,'catalog rows do not swipe');runTimers(f);assert.equal(row.classList.contains('lifted'),false,'a sideways move cancelled the hold');
 touchAt(w,w,'touchcancel',80,131);touchAt(w,row.querySelector('.catalog-select'),'touchstart',20,130,13);runTimers(f);assert.equal(row.classList.contains('lifted'),true);touchAt(w,w,'touchend',20,130,13);await settle();
 assert.equal(d.getElementById('moveChooser').hidden,false);assert.equal(d.querySelector('#movePlacement option[value="before"]').hidden,false);assert.equal(d.getElementById('movePlacement').value,'inside');assert.equal(f.requests.some(r=>r.name==='apply_item_change'),false);
});

test('narrow details preserve the independent list position, hide the global header and retain pane-local recovery without a footer',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia,prepareState:state=>{state.projects=[{id:'project-one',name:'Work',parent_id:null,order:0}];state.tags=[{id:'tag-one',name:'Focus',parent_id:null,order:0}];}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 const list=d.querySelector('.list-panel');Object.defineProperties(list,{scrollHeight:{value:1200},clientHeight:{value:500}});list.scrollTop=420;d.querySelector('.detail-content').scrollTop=90;
 selectFirst(f);await settle();assert(d.querySelector('.workspace').classList.contains('has-editor'));assert.equal(d.querySelector('.detail-content').scrollTop,0);assert.equal(d.querySelector('main').dataset.mobileScreen,'action');
 d.getElementById('backToList').click();f.flushFrames();await settle();assert.equal(d.querySelector('.workspace').classList.contains('has-editor'),false);assert.equal(list.scrollTop,420);assert(d.activeElement?.classList.contains('action-select'));assert.equal(d.querySelector('main').dataset.mobileScreen,'list');
 d.querySelector('[data-view="projects"]').click();const project=d.querySelector('[data-catalog-id="project-one"] .catalog-select'),projectKey=project.dataset.focusKey;project.focus();project.click();assert.equal(d.querySelector('main').dataset.mobileScreen,'catalog');d.getElementById('catalogBack').click();f.flushFrames();await settle();assert.equal(d.activeElement?.dataset.focusKey,projectKey,'Project Back returns focus to its selected outline row');
 d.querySelector('[data-view="tags"]').click();const tag=d.querySelector('[data-catalog-id="tag-one"] .catalog-select'),tagKey=tag.dataset.focusKey;tag.focus();tag.click();assert.equal(d.querySelector('main').dataset.mobileScreen,'catalog');d.getElementById('catalogBack').click();f.flushFrames();await settle();assert.equal(d.activeElement?.dataset.focusKey,tagKey,'Tag Back returns focus to its selected outline row');
 assert.equal(d.querySelector('footer'),null);assert.equal(d.getElementById('unknown').parentElement.id,'listFeedback');assert.equal(d.getElementById('recoveryPanel').parentElement.id,'listFeedback');
 assert.match(d.querySelector('style').textContent,/main\[data-mobile-screen="action"\]>header,main\[data-mobile-screen="catalog"\]>header\{display:none\}/,'the shared mobile layout owns global-header visibility for both Detail screen kinds');
});

test('global Action Search filters the saved snapshot and retained proposals while the wide inspector stays open',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:wideMatchMedia});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 f.action.notes='needle in saved Notes';
 const onHold={...f.action,id:'on-hold',title:'Needle waiting',status:'on-hold',view:'normal',is_deferred:false,order:5};
 const deferred={...f.action,id:'deferred',title:'Ｎｅｅｄｌｅ later',notes:'',status:'active',view:'normal',is_deferred:true,defer_until:'2099-01-01T09:00:00.000Z',order:1};
 const completed={...f.action,id:'completed',title:'Finished',notes:'needle in saved Notes',status:'completed',view:'completed',is_deferred:false,order:2};
 const dropped={...f.action,id:'dropped',title:'Needle dropped',notes:'',status:'dropped',view:'dropped',is_deferred:false,order:3};
 const other={...f.action,id:'other',title:'Other action',notes:'',status:'active',view:'normal',is_deferred:false,order:4};
 f.state.actions.push(deferred,completed,dropped,other,onHold);
 d.getElementById('refresh').click();await settle();
 const list=d.querySelector('.list-panel');Object.defineProperties(list,{scrollHeight:{value:1500},clientHeight:{value:500}});list.scrollTop=320;
 d.querySelector('[data-action-id="'+f.action.id+'"] .action-select').click();await settle();
 assert(d.querySelector('.workspace').classList.contains('has-editor'));
 editText(f);const notes=d.getElementById('editNotes');notes.value='unsaved proposal needle';notes.dispatchEvent(new w.Event('input',{bubbles:true}));
 const writes=f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length,reads=f.requests.filter(request=>request.name==='list_items').length;
 d.getElementById('searchToggle').click();
 assert.equal(d.getElementById('searchQuery').getAttribute('aria-label'),'Search actions by title or notes');assert.equal(d.activeElement,d.getElementById('searchQuery'));
 assert.equal(d.querySelector('.workspace').classList.contains('has-editor'),true,'wide Search leaves the inspector open');assert.equal(w.getComputedStyle(d.querySelector('.editor-panel')).display,'flex');assert.equal(list.scrollTop,320);
 const query=d.getElementById('searchQuery');query.value='  needle  ';query.dispatchEvent(new w.Event('input',{bubbles:true}));
 assert.equal(d.getElementById('searchStatus').textContent,'2 results.');assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),[f.action.id,'on-hold']);
 assert.equal(f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length,writes,'query entry and typing do not persist');assert.equal(f.requests.filter(request=>request.name==='list_items').length,reads,'query entry and typing do not read');
 d.getElementById('displayMenuToggle').click();const menu=d.getElementById('displayMenu');assert.equal(menu.hidden,false);assert.equal(d.querySelector('[data-display-choice="active"]').getAttribute('aria-checked'),'true');assert.equal(d.querySelector('[data-display-choice="on-hold"]').getAttribute('aria-checked'),'true');assert.equal(d.querySelector('[data-display-choice="completed"]').getAttribute('aria-checked'),'false');
 const menuEscape=new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true});menu.dispatchEvent(menuEscape);assert.equal(menuEscape.defaultPrevented,true);assert.equal(menu.hidden,true);assert.equal(d.getElementById('searchControls').hidden,false,'menu Escape does not close Search');assert.equal(query.value,'  needle  ','menu Escape retains the Search query');
 d.getElementById('displayMenuToggle').click();d.querySelector('[data-display-choice="completed"]').click();assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),[f.action.id,'completed','on-hold']);
 d.querySelector('[data-display-choice="deferred"]').click();assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),[f.action.id,'deferred','completed','on-hold']);
 d.querySelector('[data-display-choice="dropped"]').click();assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),[f.action.id,'deferred','completed','dropped','on-hold']);
 d.querySelector('[data-display-choice="active"]').click();assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),['completed','dropped','on-hold'],'status choices intersect with deferred inclusion');
 d.querySelector('[data-display-choice="active"]').click();assert.equal(query.value,'  needle  ');assert.equal(d.getElementById('editNotes').value,'unsaved proposal needle');assert.equal(d.getElementById('editor').hidden,false,'Search display toggles retain the inspector and unsaved draft');
 assert.equal(f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length,writes,'Search display toggles do not autosave');assert.equal(f.requests.filter(request=>request.name==='list_items').length,reads,'Search display toggles do not read');d.getElementById('displayMenuToggle').click();
 query.dispatchEvent(new w.CompositionEvent('compositionstart',{bubbles:true}));query.value='not committed';query.dispatchEvent(new w.Event('input',{bubbles:true}));d.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(d.getElementById('searchControls').hidden,false,'Escape during composition leaves Search open');
 query.value='needle';query.dispatchEvent(new w.CompositionEvent('compositionend',{bubbles:true}));assert.equal(d.getElementById('searchStatus').textContent,'5 results.');
 query.value='no match';query.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.getElementById('searchStatus').textContent,'No results.');assert.equal(d.querySelector('.action-row'),null);
 query.value='   ';query.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(d.getElementById('searchStatus').textContent,'No results.','whitespace-only query is a real zero-result search');
 d.getElementById('clearSearch').click();assert.equal(query.value,'');assert.equal(d.getElementById('searchStatus').textContent,'Search actions by title or notes.');d.getElementById('displayMenuToggle').click();assert.equal(d.querySelector('[data-display-choice="completed"]').getAttribute('aria-checked'),'true');assert.equal(d.querySelector('[data-display-choice="deferred"]').getAttribute('aria-checked'),'true');d.getElementById('displayMenuToggle').click();
 query.value='other';query.dispatchEvent(new w.Event('input',{bubbles:true}));assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),['other']);
 const writesBeforeClose=f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length;d.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(d.getElementById('searchControls').hidden,true);assert.equal(d.activeElement,d.getElementById('searchToggle'));assert.equal(d.querySelector('[data-view="inbox"]').getAttribute('aria-current'),'page');
 assert.equal(f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length,writesBeforeClose,'closing Search does not persist');
 d.getElementById('searchToggle').click();assert.equal(query.value,'','a fresh Search resets the prior Search query');assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),[]);d.getElementById('closeSearch').click();
});

test('mobile Action Search stays on the List and Back restores its query and scroll position',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 const other={...f.action,id:'other',title:'Other action',notes:'',status:'active',view:'normal',is_deferred:false,order:1};f.state.actions.push(other);d.getElementById('refresh').click();await settle();
 const list=d.querySelector('.list-panel');Object.defineProperties(list,{scrollHeight:{value:1500},clientHeight:{value:500}});list.scrollTop=320;
 d.querySelector('[data-action-id="'+f.action.id+'"] .action-select').click();await settle();assert.equal(d.querySelector('main').dataset.mobileScreen,'action');
 d.getElementById('backToList').click();f.flushFrames();await settle();assert.equal(d.querySelector('main').dataset.mobileScreen,'list');assert.equal(list.scrollTop,320);assert.equal(d.activeElement?.dataset.focusKey,'select:'+f.action.id);
 const writes=f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length,reads=f.requests.filter(request=>request.name==='list_items').length;
 d.getElementById('searchToggle').click();const query=d.getElementById('searchQuery');assert.equal(d.activeElement,query);f.flushFrames();assert.equal(d.activeElement,query,'opening Search preserves explicit focus after restoring the mobile List');
 query.value='other';query.dispatchEvent(new w.Event('input',{bubbles:true}));assert.deepEqual([...d.querySelectorAll('.action-row')].map(row=>row.dataset.actionId),['other']);
 assert.equal(f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length,writes,'mobile Search does not persist');assert.equal(f.requests.filter(request=>request.name==='list_items').length,reads,'mobile Search does not read');
 d.querySelector('[data-action-id="other"] .action-select').click();await settle();assert.equal(d.querySelector('main').dataset.mobileScreen,'action');assert.equal(d.getElementById('editor').hidden,false);
 d.getElementById('backToList').click();f.flushFrames();await settle();assert.equal(d.querySelector('main').dataset.mobileScreen,'list');assert.equal(list.scrollTop,320);assert.equal(query.value,'other','Back preserves the Search query');
 const writesBeforeClose=f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length;d.getElementById('closeSearch').click();assert.equal(d.getElementById('searchControls').hidden,true);assert.equal(f.requests.filter(request=>request.name==='apply_item_change'||request.name==='preview_item_change').length,writesBeforeClose,'closing Search does not persist');
});

test('Deadline and Hide until editors open from their chips, show the draft on the chip and close on Escape or an outside press',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);await settle();const d=f.dom.window.document,w=f.dom.window;
 const chip=d.getElementById('dueChip'),editor=d.getElementById('organizeDetails');
 assert.equal(chip.dataset.empty,'true');assert.equal(chip.getAttribute('aria-label'),'Deadline');assert.equal(editor.hidden,true);
 chip.click();assert.equal(editor.hidden,false);assert.equal(d.activeElement,d.getElementById('editDue'));
 const date=d.getElementById('editDue');date.value='2026-11-06';date.dispatchEvent(new w.Event('input',{bubbles:true}));await settle();
 assert.equal(chip.dataset.empty,'false');assert.match(chip.getAttribute('aria-label'),/^Deadline: /);assert.match(chip.querySelector('.chip-text').textContent,/Nov|2026-11-06/);
 w.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(editor.hidden,true);assert.equal(d.activeElement,chip);
 chip.click();assert.equal(editor.hidden,false);d.getElementById('editDue').dispatchEvent(new w.Event('pointerdown',{bubbles:true}));assert.equal(editor.hidden,false,'a press inside keeps it open');
 d.getElementById('titleView').dispatchEvent(new w.Event('pointerdown',{bubbles:true}));assert.equal(editor.hidden,true,'a press outside closes it');
 chip.click();chip.click();assert.equal(editor.hidden,true,'the chip toggles its editor');
});

test('foreground refresh retains an invalid unsaved editor draft',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);
 const d=f.dom.window.document,input=d.getElementById('editTitle');input.value='';input.dispatchEvent(new f.dom.window.Event('input',{bubbles:true}));await settle();
 const before=f.requests.filter(r=>r.name==='list_items').length;
 for(const visibility of ['hidden','visible']){Object.defineProperty(d,'visibilityState',{configurable:true,value:visibility});d.dispatchEvent(new f.dom.window.Event('visibilitychange'));}
 f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));await settle();
 assert.equal(f.requests.filter(r=>r.name==='list_items').length,before+1);assert.equal(input.value,'');assert.equal(d.getElementById('textEdit').hidden,false);
 f.dom.window.dispatchEvent(new f.dom.window.PageTransitionEvent('pagehide',{persisted:true}));f.dom.window.dispatchEvent(new f.dom.window.PageTransitionEvent('pageshow',{persisted:true}));await settle();assert.equal(f.requests.filter(r=>r.name==='list_items').length,before+2);assert.equal(input.value,'');
});

test('row touch scrolling is blocked only while a swipe or long press owns the gesture',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window,row=d.querySelector('.action-row'),target=row.querySelector('.action-select'),list=d.querySelector('.list-panel');list.scrollTop=80;
 const blocked=(x=20,y=130,id=41)=>touchAt(w,target,'touchmove',x,y,id).defaultPrevented;
 assert.equal(blocked(),false);touchAt(w,target,'touchstart',20,130,30);assert.equal(blocked(21,131,30),false);touchAt(w,target,'touchmove',26,170,30);assert.equal(blocked(26,171,30),false);touchAt(w,target,'touchcancel',26,170,30);
 touchAt(w,target,'touchstart',20,130,31);touchAt(w,target,'touchmove',100,131,31);assert.equal(blocked(100,131,31),true);touchAt(w,target,'touchcancel',100,131,31);assert.equal(blocked(100,131,31),false);
 touchAt(w,target,'touchstart',20,130,32);runTimers(f);assert.equal(blocked(25,134,32),true);touchAt(w,target,'touchcancel',25,134,32);assert.equal(blocked(25,134,32),false);
});

test('contextual Undo survives reads, dismisses explicitly and never reserves idle footer space',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 assert.equal(d.querySelector('footer'),null);assert.equal(d.getElementById('operationNotice').hidden,true);
 d.querySelector('.flag').click();await settle();const notice=d.getElementById('operationNotice'),identity=notice.dataset.noticeId;
 assert.equal(notice.hidden,false);assert.equal(d.getElementById('undo').hidden,false);d.getElementById('refresh').click();await settle();assert.equal(notice.dataset.noticeId,identity);assert.equal(notice.hidden,false);
 selectFirst(f);editText(f);const notes=d.getElementById('editNotes');notes.focus();notes.value='Composition';notes.setSelectionRange(3,3);notes.dispatchEvent(new w.CompositionEvent('compositionstart',{bubbles:true}));notes.dispatchEvent(new w.Event('input',{bubbles:true}));
 d.getElementById('dismissNotice').click();assert.equal(notice.hidden,true);assert.equal(d.getElementById('editNotes'),notes);assert.equal(d.activeElement,notes);assert.equal(notes.selectionStart,3);
 notes.dispatchEvent(new w.CompositionEvent('compositionend',{bubbles:true}));
});

test('retained catalog edits stay reachable from narrow Action and List toolbars',async t=>{
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia,prepareState:state=>{state.projects=[{id:'p',name:'Project',description:'',parent_id:null,order:0}];}});t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;
 d.querySelector('[data-view="projects"]').click();d.querySelector('[data-catalog-id="p"] .catalog-select').click();const name=d.getElementById('catalogEditName');name.value='x'.repeat(201);name.dispatchEvent(new w.Event('input',{bubbles:true}));d.getElementById('catalogBack').click();await settle();
 assert.equal(d.getElementById('recoveryToggle').hidden,false);d.getElementById('recoveryToggle').click();assert.equal(d.getElementById('recoveryPanel').hidden,false);const retained=d.querySelector('[data-recovery-key="project:p"]');assert(retained);assert.match(retained.textContent,/Needs attention/);retained.click();assert.equal(d.querySelector('main').dataset.mobileScreen,'catalog');assert.equal(name.value,'x'.repeat(201));
 d.getElementById('catalogBack').click();d.querySelector('[data-view="inbox"]').click();selectFirst(f);assert.equal(d.getElementById('actionRecoveryToggle').hidden,false);d.getElementById('actionRecoveryToggle').click();if(d.getElementById('recoveryPanel').hidden)d.getElementById('actionRecoveryToggle').click();assert.equal(d.getElementById('recoveryPanel').parentElement.id,'actionFeedback');assert.equal(d.querySelector('[data-recovery-key="project:p"]'),retained);
});

test('unknown feedback waits for claimed swipe settlement while retaining exact request and editor nodes',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,w=f.dom.window;selectFirst(f);editText(f);const notes=d.getElementById('editNotes');f.setLost(true);notes.value='Retain while swiping';notes.dispatchEvent(new w.Event('input',{bubbles:true}));notes.dispatchEvent(new w.Event('blur'));await settle();
 const row=d.querySelector('.action-row'),target=row.querySelector('.action-select');touchAt(w,target,'touchstart',20,130,91);touchAt(w,target,'touchmove',100,131,91);assert.equal(row.classList.contains('swiping'),true);
 for(const callback of [...f.timers.values()])callback();await settle();assert.equal(d.getElementById('unknown').hidden,true,'no feedback geometry change during the claimed gesture');
 touchAt(w,target,'touchcancel',100,131,91);assert.equal(d.getElementById('unknown').hidden,false);assert.equal(d.getElementById('operationFailure').hidden,true);assert.equal(d.getElementById('advisoryNotice').hidden,true);assert.equal(d.getElementById('editNotes'),notes);assert.equal(notes.value,'Retain while swiping');
 const sent=f.requests.find(request=>request.name==='apply_item_change');f.setLost(false);d.getElementById('retry').click();await settle();assert.deepEqual(f.requests.filter(request=>request.name==='apply_item_change').at(-1).args,sent.args);
});

test('unchanged read feedback does not repeat live announcements on draft publications',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();selectFirst(f);editText(f);const d=f.dom.window.document,w=f.dom.window,live=d.getElementById('refreshStatus');const records=[];const observer=new w.MutationObserver(items=>records.push(...items));observer.observe(live,{childList:true,characterData:true,subtree:true});
 const notes=d.getElementById('editNotes');notes.value='One';notes.dispatchEvent(new w.Event('input',{bubbles:true}));notes.value='Two';notes.dispatchEvent(new w.Event('input',{bubbles:true}));await settle();assert.equal(records.length,0);observer.disconnect();
 notes.dispatchEvent(new w.Event('blur'));await settle();for(const id of ['undo','dismissNotice']){assert.equal(d.getElementById(id).textContent,'');assert(d.getElementById(id).getAttribute('aria-label'));assert(d.getElementById(id).title);}
});
test('completing another action while a completion is saving queues it instead of dropping it',async t=>{
 const second={id:'4f1c2c3a-5b6d-4e7f-8a9b-0c1d2e3f4a5b',title:'次の行動'};
 const f=createFixture(widgetHtml,{prepareState(state,action){state.actions.push({...action,...second,order:1});}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,host=await f.hostReady,invoke=host.invoke.bind(host);let release;const gate=new Promise(resolve=>{release=resolve;});let held=false;
 host.invoke=async(name,args)=>{if(name==='apply_item_change'&&!held){held=true;await gate;}return invoke(name,args);};
 const button=id=>d.querySelector(`.action-row[data-action-id="${id}"] .complete`);
 button(f.action.id).click();await settle();
 assert.equal(held,true,'the first save is in flight');assert.equal(button(second.id).disabled,false,'a save in progress does not disable completing another action');
 button(second.id).click();await settle();release();for(let turn=0;turn<20;turn++)await settle();
 assert.deepEqual((await f.readItems()).map(item=>item.status),['completed','completed'],'both completions are saved in order');
 assert.equal(d.querySelectorAll('.action-row').length,0,'neither completed action stays in the list');
});
const second={id:'4f1c2c3a-5b6d-4e7f-8a9b-0c1d2e3f4a5b',title:'次の行動'};
const withSecond=(options={})=>createFixture(widgetHtml,{...options,prepareState(state,action){state.actions.push({...action,...second,order:1});}});
/** The first apply waits on a gate, so later input arrives while a save is in progress. */
async function gateFirstApply(f){const host=await f.hostReady,invoke=host.invoke.bind(host);let release;const gate=new Promise(resolve=>{release=resolve;});let held=false;host.invoke=async(name,args)=>{if(name==='apply_item_change'&&!held){held=true;await gate;}return invoke(name,args);};return {release:()=>release(),isHeld:()=>held};}
test('a swipe to finish another action during a save is queued and saved after it',async t=>{
 const f=withSecond({matchMedia:mobileMatchMedia});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,w=f.dom.window,gate=await gateFirstApply(f);
 d.querySelector(`.action-row[data-action-id="${f.action.id}"] .complete`).click();await settle();assert.equal(gate.isHeld(),true,'the first save is in flight');
 const row=d.querySelector(`.action-row[data-action-id="${second.id}"]`),select=row.querySelector('.action-select');row.getBoundingClientRect=()=>({left:0,right:300,top:100,bottom:160,width:300,height:60});
 touchAt(w,select,'touchstart',20);touchAt(w,w,'touchmove',120);assert.equal(row.dataset.swipe,'done','a save in progress still offers the finish swipe');touchAt(w,w,'touchend',120);select.click();await settle();
 gate.release();for(let turn=0;turn<20;turn++)await settle();
 assert.deepEqual((await f.readItems()).map(item=>item.status),['completed','completed']);assert.equal(d.querySelectorAll('.action-row').length,0);
});
test('a completed action created in this session leaves the list, also after Refresh and with other saves in flight',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 d.getElementById('addAction').click();await settle();await fillCreation(f,'editTitle','新しい行動');await settle();
 const created=(await f.readItems()).find(item=>item.id!==f.action.id);assert.ok(created,'the action is created');
 const row=()=>d.querySelector(`.action-row[data-action-id="${created.id}"]`);
 assert.notEqual(row(),null,'a new action is shown');
 row().querySelector('.complete').click();for(let turn=0;turn<10;turn++)await settle();
 assert.equal((await itemOf(f,created.id)).status,'completed');assert.equal(row(),null,'a completed new action leaves the Inbox');
 d.getElementById('refresh').click();await settle();await settle();assert.equal(row(),null,'it stays gone after Refresh');
});
test('completing the same action twice during a save sends one write and Undo restores it',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,gate=await gateFirstApply(f);
 const button=()=>d.querySelector(`.action-row[data-action-id="${f.action.id}"] .complete`);
 button().click();await settle();button()?.click();await settle();gate.release();for(let turn=0;turn<20;turn++)await settle();
 const writes=f.requests.filter(r=>r.name==='apply_item_change');assert.equal(writes.length,1,'the repeated completion is not sent again');
 assert.equal((await itemOf(f,f.action.id)).status,'completed');
 const operation=writes[0].args.operation_id;d.querySelector('[data-view="changes"]').click();await settle();
 d.querySelector(`#changesView [data-undo="${operation}"]`).click();for(let turn=0;turn<10;turn++)await settle();
 assert.equal((await itemOf(f,f.action.id)).status,'active','Undo of the one completion reopens the action');
});
test('completing another action twice while a different save is in flight queues one write for it',async t=>{
 const f=withSecond();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document,gate=await gateFirstApply(f);
 const button=id=>d.querySelector(`.action-row[data-action-id="${id}"] .complete`);
 button(f.action.id).click();await settle();assert.equal(gate.isHeld(),true);
 button(second.id).click();await settle();button(second.id)?.click();await settle();
 gate.release();for(let turn=0;turn<20;turn++)await settle();
 const writes=f.requests.filter(r=>r.name==='apply_item_change');
 assert.deepEqual(writes.map(r=>changeOf(r).id).sort(),[f.action.id,second.id].sort(),'each action is completed by exactly one write');
 assert.deepEqual((await f.readItems()).map(item=>item.status),['completed','completed']);
});
test('an action completed again after its completion was undone is saved again',async t=>{
 const f=createFixture();t.after(()=>f.dom.window.close());await settle();const d=f.dom.window.document;
 const button=()=>d.querySelector(`.action-row[data-action-id="${f.action.id}"] .complete`);
 button().click();for(let turn=0;turn<10;turn++)await settle();assert.equal((await itemOf(f,f.action.id)).status,'completed');
 const first=f.requests.filter(r=>r.name==='apply_item_change')[0].args.operation_id;
 d.querySelector('[data-view="changes"]').click();await settle();d.querySelector(`#changesView [data-undo="${first}"]`).click();for(let turn=0;turn<10;turn++)await settle();
 assert.equal((await itemOf(f,f.action.id)).status,'active');
 d.querySelector('[data-view="inbox"]').click();await settle();button().click();for(let turn=0;turn<10;turn++)await settle();
 assert.equal(f.requests.filter(r=>r.name==='apply_item_change').length,2,'the second completion is sent, not dropped as a repeat');
 assert.equal((await itemOf(f,f.action.id)).status,'completed');
});

test('saved timeline perspective renders matches in saved order with date, full Notes, Tags, attention and opens the Inspector', async t => {
 const timelineId='00000000-0000-4000-8000-000000000301',parentTag='00000000-0000-4000-8000-000000000302',childTag='00000000-0000-4000-8000-000000000303';
 const f=createFixture(widgetHtml,{initialize:{hostContext:{locale:'en-US',timeZone:'UTC'}}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,w=f.dom.window,base=f.action;
 Object.assign(base,{title:'Oldest digest',notes:'# Week 12\n\n- shipped **A** and `https://example.test/raw`\n- [docs](https://example.test/docs)\n\n<img src=x onerror=alert(1)>',created_at:'2026-10-01T12:00:00.000Z',updated_at:'2026-10-01T12:00:00.000Z',defer_until:'2099-01-01T00:00:00.000Z',tags:[{id:childTag}]});
 const newer={...base,id:'00000000-0000-4000-8000-000000000304',title:'Newer digest',notes:'Newer notes',created_at:'2026-10-03T12:00:00.000Z',updated_at:'2026-10-03T12:00:00.000Z',defer_until:null,status:'on-hold',order:1};
 const dropped={...base,id:'00000000-0000-4000-8000-000000000305',title:'Dropped digest',notes:'Dropped notes',created_at:'2026-10-02T12:00:00.000Z',updated_at:'2026-10-02T12:00:00.000Z',defer_until:null,status:'dropped',order:2};
 const completed={...base,id:'00000000-0000-4000-8000-000000000306',title:'Completed digest',notes:'Done notes',created_at:'2026-10-04T12:00:00.000Z',updated_at:'2026-10-04T12:00:00.000Z',defer_until:null,status:'completed',order:3};
 f.state.actions.push(newer,dropped,completed);
 f.state.tags.push({id:parentTag,name:'Reading',description:'',parent_id:null,order:0},{id:childTag,name:'Digest',description:'',parent_id:parentTag,order:0});
 f.state.perspectives=[{order:0,id:timelineId,name:'Reading',description:'Weekly reading',view:'timeline',definition_version:2,query:{where:{field:'status',op:'in',values:['active','on-hold','completed','dropped']},order_by:[{field:'created_at',direction:'desc'}]}}];
 d.getElementById('refresh').click();await settle();
 d.querySelector('[data-focus-key="perspective:'+timelineId+'"]').click();await settle();
 const list=d.getElementById('actions');assert.equal(list.classList.contains('timeline'),true);assert.equal(list.getAttribute('role'),'list');
 const items=[...d.querySelectorAll('#actions .timeline-item')];
 assert.deepEqual(items.map(item=>item.querySelector('.timeline-title').textContent),['Completed digest','Newer digest','Dropped digest','Oldest digest'],'reads in the saved order');
 assert.deepEqual(items.map(item=>item.querySelector('time').getAttribute('datetime')),
  ['2026-10-04T12:00:00.000Z','2026-10-03T12:00:00.000Z','2026-10-02T12:00:00.000Z','2026-10-01T12:00:00.000Z']);
 for(const time of items.map(item=>item.querySelector('time')))assert.match(time.textContent,/2026/,'the visible day names the year');
 assert.equal(items[0].querySelector('.timeline-status').textContent,'Done');
 assert.equal(items[1].querySelector('.timeline-status').textContent,'Waiting');
 assert.equal(items[2].querySelector('.timeline-status').textContent,'Dropped');
 assert.equal(items[3].querySelector('.timeline-status'),null);
 const notes=items[3].querySelector('.timeline-notes');
 assert.equal(notes.querySelector('h5').textContent,'Week 12');assert.equal(notes.querySelector('strong').textContent,'A');assert.equal(notes.querySelector('code').textContent.includes('https://example.test/'),true);
 assert.deepEqual([...notes.querySelectorAll('a')].map(a=>[a.textContent,a.getAttribute('href'),a.target,a.rel]),[['docs','https://example.test/docs','_blank','noopener noreferrer']]);
 assert.equal(notes.querySelector('img'),null);assert.match(notes.textContent,/<img src=x onerror=alert\(1\)>/);
 assert.deepEqual([...items[3].querySelectorAll('.timeline-tags .badge')].map(node=>node.textContent),['Reading/Digest']);
 assert.ok(items[3].querySelector('.timeline-attention[title="Later"]'),'the deferred row keeps the same attention badge as the row');
 assert.equal(items[0].draggable,false);assert.equal(items[0].querySelector('.action-select'),null);
 assert.match(d.querySelector('style').textContent,/\.timeline-item\{/);
 items[3].querySelector('.timeline-open').click();await settle();
 assert.equal(d.getElementById('editor').hidden,false);assert.equal(d.getElementById('editTitle').value,'Oldest digest');
 assert.deepEqual([...d.querySelectorAll('#actions .timeline-item')].map(node=>node.classList.contains('selected')),[false,false,false,true]);
 const beforeLink=f.requests.length,link=items[3].querySelector('.timeline-notes a');
 link.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));await settle();
 assert.equal(d.getElementById('editTitle').value,'Oldest digest');
 assert.ok(f.requests.slice(beforeLink).some(request=>request.method==='ui/open-link'&&request.args.url==='https://example.test/docs'));
 d.querySelector('[data-view="inbox"]').click();await settle();
 assert.equal(list.classList.contains('timeline'),false);assert.equal(d.querySelectorAll('#actions .timeline-item').length,0);assert.ok(d.querySelector('#actions .action-row'));
});

test('timeline date choice handles title order, empty date columns and distinguishable years', async t => {
 const titleId='00000000-0000-4000-8000-000000000311',dueId='00000000-0000-4000-8000-000000000312';
 const f=createFixture(widgetHtml,{initialize:{hostContext:{locale:'en-US',timeZone:'UTC'}}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,base=f.action;
 Object.assign(base,{title:'Beta',notes:'beta',created_at:'2025-12-31T12:00:00.000Z',updated_at:'2025-12-31T12:00:00.000Z',due_at:null});
 const alpha={...base,id:'00000000-0000-4000-8000-000000000313',title:'Alpha',notes:'alpha',created_at:'2026-01-02T12:00:00.000Z',updated_at:'2026-01-02T12:00:00.000Z',due_at:'2026-01-05T09:00:00.000Z',order:1};
 const gamma={...base,id:'00000000-0000-4000-8000-000000000314',title:'Gamma',notes:'gamma',created_at:'2026-01-01T12:00:00.000Z',updated_at:'2026-01-01T12:00:00.000Z',due_at:null,order:2};
 f.state.actions.push(alpha,gamma);
 f.state.perspectives=[
  {order:0,id:titleId,name:'By title',view:'timeline',definition_version:2,query:{where:{field:'status',op:'in',values:['active']},order_by:[{field:'title',direction:'asc'}]}},
  {order:1,id:dueId,name:'By deadline',view:'timeline',definition_version:2,query:{where:{field:'status',op:'in',values:['active']},order_by:[{field:'due_at',direction:'asc'}]}},
 ];
 d.getElementById('refresh').click();await settle();
 d.querySelector('[data-focus-key="perspective:'+titleId+'"]').click();await settle();
 let items=[...d.querySelectorAll('#actions .timeline-item')];
 assert.deepEqual(items.map(item=>item.querySelector('.timeline-title').textContent),['Alpha','Beta','Gamma'],'title order is the reading order');
 assert.deepEqual(items.map(item=>item.querySelector('time').textContent),['Fri, Jan 2, 2026','Wed, Dec 31, 2025','Thu, Jan 1, 2026'],'dates show the year and need not be chronological');
 d.querySelector('[data-focus-key="perspective:'+dueId+'"]').click();await settle();
 items=[...d.querySelectorAll('#actions .timeline-item')];
 assert.equal(items[0].querySelector('.timeline-title').textContent,'Alpha');
 assert.equal(items[0].querySelector('time').getAttribute('datetime'),'2026-01-05T09:00:00.000Z');
 assert.equal(items[1].querySelector('time'),null,'an empty due date shows no date instead of another column');
 assert.equal(items[2].querySelector('time'),null);
});

test('refresh keeps unchanged timeline nodes, text selection, scroll and unsaved reading edits while changing only changed items', async t => {
 const timelineId='00000000-0000-4000-8000-000000000321';
 const f=createFixture(widgetHtml,{initialize:{hostContext:{locale:'en-US',timeZone:'UTC'}}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,w=f.dom.window,base=f.action;
 Object.assign(base,{title:'First digest',notes:'# Heading one\n\nBody',created_at:'2026-10-01T12:00:00.000Z',updated_at:'2026-10-01T12:00:00.000Z'});
 const second={...base,id:'00000000-0000-4000-8000-000000000322',title:'Second digest',notes:'# Heading two\n\nOther',created_at:'2026-10-02T12:00:00.000Z',updated_at:'2026-10-02T12:00:00.000Z',order:1};
 f.state.actions.push(second);
 f.state.perspectives=[{order:0,id:timelineId,name:'Reading',view:'timeline',definition_version:2,query:{order_by:[{field:'created_at',direction:'asc'}]}}];
 d.getElementById('refresh').click();await settle();
 d.querySelector('[data-focus-key="perspective:'+timelineId+'"]').click();await settle();
 let items=[...d.querySelectorAll('#actions .timeline-item')];
 items[0].querySelector('.timeline-open').click();await settle();editText(f);
 const firstNode=d.querySelectorAll('#actions .timeline-item')[0],secondNode=d.querySelectorAll('#actions .timeline-item')[1],heading=firstNode.querySelector('.timeline-notes h5');
 const notes=d.getElementById('editNotes');notes.focus();notes.value='Retained while reading';notes.dispatchEvent(new w.Event('input',{bubbles:true}));
 const range=d.createRange();range.selectNodeContents(heading);const selection=w.getSelection();selection.removeAllRanges();selection.addRange(range);
 const list=d.querySelector('.list-panel');list.scrollTop=140;
 second.title='Second digest renamed';second.revision=(second.revision??1)+1;f.state.revision=(f.state.revision??1)+1;
 d.getElementById('refresh').click();await settle();
 items=[...d.querySelectorAll('#actions .timeline-item')];
 assert.equal(items[0],firstNode,'the unchanged item keeps its node');assert.notEqual(items[1],secondNode,'the changed node is replaced');
 assert.equal(items[0].querySelector('.timeline-notes h5'),heading);
 assert.equal(selection.toString(),'Heading one');assert.equal(list.scrollTop,140);assert.equal(notes.value,'Retained while reading');assert.equal(d.activeElement,notes);
 assert.equal(items[1].querySelector('.timeline-title').textContent,'Second digest renamed');
 notes.value='Retained while reading';notes.dispatchEvent(new w.Event('blur'));await settle();
});

test('a changed Timeline notes link opens its new URL and a selection inside an item does not swallow the open control', async t => {
 const timelineId='00000000-0000-4000-8000-000000000331';
 const f=createFixture(widgetHtml);t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,w=f.dom.window;
 f.action.title='Linked digest';f.action.notes='See [old](https://example.test/old)';
 f.state.perspectives=[{order:0,id:timelineId,name:'Reading',view:'timeline',definition_version:2,query:{order_by:[{field:'created_at',direction:'desc'}]}}];
 d.getElementById('refresh').click();await settle();
 d.querySelector('[data-focus-key="perspective:'+timelineId+'"]').click();await settle();
 const heading=d.querySelector('.timeline-notes p');const range=d.createRange();range.selectNodeContents(heading);const selection=w.getSelection();selection.removeAllRanges();selection.addRange(range);
 let item=d.querySelector('.timeline-item');
 item.querySelector('.timeline-body').dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));await settle();
 assert.equal(d.getElementById('editor').hidden,true,'a body press inside a text selection does not open the Inspector');
 // The open control always opens it even while that selection remains.
 item.querySelector('.timeline-open').click();await settle();
 assert.equal(d.getElementById('editor').hidden,false);assert.equal(d.getElementById('editTitle').value,'Linked digest');
 f.action.notes='See [new](https://example.test/new)';f.action.revision++;f.state.revision=(f.state.revision??1)+1;
 d.getElementById('refresh').click();await settle();
 item=d.querySelector('.timeline-item');const before=f.requests.length,link=item.querySelector('.timeline-notes a');
 assert.equal(link.textContent,'new');link.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));await settle();
 assert.ok(f.requests.slice(before).some(request=>request.method==='ui/open-link'&&request.args.url==='https://example.test/new'));
});

test('timeline honours multi-key saved order and mobile Back restores focus to the timeline item', async t => {
 const timelineId='00000000-0000-4000-8000-000000000341';
 const f=createFixture(widgetHtml,{matchMedia:mobileMatchMedia,initialize:{hostContext:{locale:'en-US',timeZone:'UTC'}}});t.after(()=>f.dom.window.close());await settle();
 const d=f.dom.window.document,base=f.action,stamp='2026-10-02T12:00:00.000Z';
 Object.assign(base,{title:'Delta digest',created_at:'2026-10-02T12:00:00.000Z',updated_at:stamp});
 const alpha={...base,id:'00000000-0000-4000-8000-000000000342',title:'Alpha digest',order:1};
 const older={...base,id:'00000000-0000-4000-8000-000000000343',title:'Charlie digest',created_at:'2026-10-01T12:00:00.000Z',updated_at:'2026-10-01T12:00:00.000Z',order:2};
 f.state.actions.push(alpha,older);
 f.state.perspectives=[{order:0,id:timelineId,name:'Reading',view:'timeline',definition_version:2,query:{order_by:[{field:'created_at',direction:'desc'},{field:'title',direction:'asc'}]}}];
 d.getElementById('refresh').click();await settle();
 d.getElementById('navigationToggle').click();d.querySelector('[data-focus-key="perspective:'+timelineId+'"]').click();await settle();
 const titles=()=>[...d.querySelectorAll('#actions .timeline-title')].map(node=>node.textContent);
 assert.deepEqual(titles(),['Alpha digest','Delta digest','Charlie digest'],'later title key separates equal creation times');
 const first=d.querySelector('#actions .timeline-item');
 first.querySelector('.timeline-open').click();await settle();
 assert.equal(d.querySelector('main').dataset.mobileScreen,'action');assert.equal(d.getElementById('editor').hidden,false);
 d.getElementById('backToList').click();await settle();
 assert.equal(d.querySelector('main').dataset.mobileScreen,'list');
 assert.equal(d.activeElement.dataset.focusKey,'select:'+alpha.id);
});
