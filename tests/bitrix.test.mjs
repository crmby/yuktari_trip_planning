import {filterWarehouse,warehouseRows} from '../public/js/warehouse.js';
import {calendarBase} from '../public/js/planner.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createAuthenticator, createVibeClient } from '../src/bitrix/client.js';
import { createCrm } from '../src/bitrix/crm.js';
import { createStore } from '../src/bitrix/store.js';
import { createPlanningService } from '../src/bitrix/service.js';
import { createApp } from '../src/app.js';
import { version } from '../src/build.js';
import { AppError } from '../src/bitrix/errors.js';
import { fixture, context } from './fixtures/crm.mjs';
import { accessFor } from '../src/bitrix/access.js';

async function setup(t) {
  const directory=await mkdtemp(join(tmpdir(),'yuktari-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture(),store=createStore(directory);
  await store.transaction(async(state,persist)=>{state.masters=f.masters;state.groups=f.groups;await persist(state);});
  return {...f,store,directory,service:createPlanningService({crm:f.crm,store,appUrl:'https://test.invalid'})};
}
async function input(f,id='101') {
  const deal=await f.crm.getDeal(id,context);
  return {operationId:randomUUID(),expectedRevision:deal.revision,draft:{...deal,dealId:id,date:'2026-11-25',windowStart:'09:00',windowEnd:'10:00',duration:60,route:'81',address:'Новый адрес',apartment:'25',installationDate:'2022-05-10',comment:'Позвонить перед приездом'}};
}

test('дата ручного выезда не меняется и выезд не исчезает после изменения или очистки даты в CRM',async t=>{
 const f=await setup(t),saved=await f.service.save({...await input(f),assignedMasterId:'m1'},context);
 const before=await f.store.read(),writes=f.writes.length;
 for(const date of ['2026-11-27','']){
  f.deals.get('101')[f.dealKeys.date]=date;
  const page=await f.service.calendar('2026-11-25',null,context);assert.equal(page.bookings[0].id,saved.booking.id);assert.equal(page.bookings[0].date,'2026-11-25');assert.deepEqual(page.bookings[0].masterIds,['m1']);
  const detail=await f.service.deal('101',context);assert.equal(detail.booking.date,'2026-11-25');assert.equal(detail.deal.date,date);
  assert.deepEqual((await f.service.calendar('2026-11-27',null,context)).bookings,[]);
 }
 assert.deepEqual(await f.store.read(),before);assert.equal(f.writes.length,writes);
});

test('только явное сохранение переносит выезд; отменённый выезд не возвращается из CRM',async t=>{
 const f=await setup(t),saved=await f.service.save(await input(f),context);
 const request=await input(f);request.draft.date='2026-11-27';await f.service.save(request,context);
 assert.deepEqual((await f.service.calendar('2026-11-25',null,context)).bookings,[]);
 assert.equal((await f.service.calendar('2026-11-27',null,context)).bookings[0].id,saved.booking.id);
 f.deals.get('101')[f.dealKeys.date]='2026-11-30';
 await f.service.cancelBooking(saved.booking.id,{operationId:randomUUID()},context);
 f.deals.get('101')[f.dealKeys.date]='2026-11-30';
 assert.equal((await f.service.calendar('2026-11-27',null,context)).bookings[0].status,'cancelled');
 assert.deepEqual((await f.service.calendar('2026-11-30',null,context)).bookings,[]);
});

test('ранее сохранённые записи со старым crm-ID остаются доступны без повторного импорта',async t=>{
 const f=await setup(t);await f.service.save(await input(f),context);
 await f.store.transaction(async(state,persist)=>{state.bookings[0].id='crm-101';await persist(state);});
 f.deals.get('101')[f.dealKeys.date]='2026-11-27';const writes=f.writes.length;
 const assigned=await f.service.assignMaster('crm-101',{masterId:'m1',revision:(await f.store.read()).revision},context);
 assert.equal(assigned.booking.date,'2026-11-25');assert.equal((await f.service.calendar('2026-11-25',null,context)).bookings[0].id,'crm-101');assert.equal(f.writes.length,writes+1);assert.deepEqual(f.writes.at(-1).body,{stageId:'UC_TEST',ufCrm1553179535:'8'});
});

test('страница двух выездов: один запрос карточек, один общий контакт, услуги только нужных сделок',async t=>{
 const f=await setup(t);f.deals.get('102').contactId='201';
 await f.service.save(await input(f),context);await f.service.save(await input(f,'102'),context);
 f.deals.set('999',{...structuredClone(f.deals.get('101')),id:'999'});
 const paths=[],crm=createCrm(async(path,options)=>{paths.push(path);return f.call(path,options);});
 const service=createPlanningService({crm,store:f.store});await crm.metadata(context);paths.length=0;
 const page=await service.calendar('2026-11-25',null,context);assert.equal(page.bookings.length,2);
 assert.equal(paths.filter(p=>p.startsWith('/deals?')).length,1);assert.equal(paths.filter(p=>/^\/deals\/\d+$/.test(p)).length,0);
 assert.equal(paths.filter(p=>p==='/contacts/201').length,1);assert.equal(paths.filter(p=>p.endsWith('/products')).length,2);assert.ok(!paths.some(p=>p.includes('/999')));
 assert.equal(paths.length,4);
});

test('пагинация ручных выездов и скрытые CRM-записи не пропускают следующий доступный выезд',async t=>{
 const f=await setup(t),draft=(await input(f)).draft;
 for(let id=103;id<=123;id++)f.deals.set(String(id),{...structuredClone(f.deals.get('101')),id:String(id)});
 await f.store.transaction(async(s,p)=>{s.bookings=[...f.deals.keys()].map(id=>({...draft,id:'b'+id,dealId:id,actualStart:'09:00',masterIds:[],status:'planned'}));await p(s);});
 const crm=createCrm(async(path,options)=>{const response=await f.call(path,options);if(path.startsWith('/deals?'))response.data=response.data.filter(row=>row.id!=='105');return response;});
 const service=createPlanningService({crm,store:f.store});let page=await service.calendar('2026-11-25',null,context);
 assert.equal(page.bookings.length,19);assert.equal(page.next,'0:120');assert.equal(page.unavailable,1);
 page=await service.calendar('2026-11-25',page.next,context);assert.deepEqual(page.bookings.map(b=>b.dealId),['121','122','123']);assert.equal(page.next,null);
});

test('назначение не загружает услуги, сохранение сохраняет прежнюю проверку данных и результата',async t=>{
 const f=await setup(t),paths=[],crm=createCrm(async(path,options)=>{paths.push(path);return f.call(path,options);}),service=createPlanningService({crm,store:f.store});
 const result=await service.save(await input(f),context);assert.equal(result.deal.products.length,2);assert.equal(paths.filter(p=>p.endsWith('/products')).length,2);
 paths.length=0;await service.assignMaster(result.booking.id,{masterId:'m1',revision:(await f.store.read()).revision},context);
 assert.ok(paths.some(p=>p==='/deals/101'));assert.equal(paths.filter(p=>p.endsWith('/products')).length,0);
});

test('отказ доступа к услугам перед сохранением по-прежнему запрещает запись CRM',async t=>{
 const f=await setup(t),crm=createCrm(async(path,options)=>{if(path.endsWith('/products'))throw new AppError(403,'SCOPE_DENIED','test refusal');return f.call(path,options);});
 const service=createPlanningService({crm,store:f.store});await assert.rejects(service.save(await input(f),context),{code:'SCOPE_DENIED'});assert.equal(f.writes.length,0);
});

test('таймаут товаров повторяется один раз; повторное чтение может восстановить услуги',async()=>{
 const f=fixture();let calls=0;
 const crm=createCrm(async(path,options)=>{if(path==='/deals/101/products' && ++calls===1)throw new AppError(502,'BITRIX_TIMEOUT','test timeout');return f.call(path,options);});
 const deal=await crm.getDeal('101',context);assert.equal(calls,2);assert.equal(deal.productsUnavailable,false);assert.equal(deal.products.length,2);assert.equal(f.writes.length,0);
});

test('диагностика BITRIX_TIMEOUT называет сделку и не раскрывает ответ портала',async()=>{
 const client=createVibeClient({appKey:'vibe_app_test',fetchImpl:async()=>new Response(JSON.stringify({success:false,error:{code:'BITRIX_TIMEOUT',message:'private portal detail'}}),{status:504})});
 await assert.rejects(client('/deals/101/products',{authorization:context.authorization}),error=>error.code==='BITRIX_TIMEOUT' && error.message.includes('№101') && error.message.includes('не успел ответить') && !error.message.includes('private'));
});

test('постоянный таймаут услуг одной сделки не прерывает календарь; следующее чтение получает свежие товары',async()=>{
 const f=fixture();for(const deal of f.deals.values())deal[f.dealKeys.date]='2026-12-09';
 let fail=true;const counts=new Map();
 const crm=createCrm(async(path,options)=>{if(path.endsWith('/products'))counts.set(path,(counts.get(path)||0)+1);if(fail && path==='/deals/101/products')throw new AppError(502,'BITRIX_TIMEOUT','test timeout');return f.call(path,options);});
 let page=await crm.getDealsByIds(['101','102'],context);assert.equal(page.deals.length,2);
 const a=page.deals.find(d=>d.id==='101'),b=page.deals.find(d=>d.id==='102');
 assert.equal(a.productsUnavailable,true);assert.equal(a.productsErrorCode,'BITRIX_TIMEOUT');assert.deepEqual(a.products,[]);assert.ok(a.address);assert.equal(b.products.length,2);
 assert.equal(counts.get('/deals/101/products'),2);assert.equal(counts.get('/deals/102/products'),1);
 fail=false;page=await crm.getDealsByIds(['101','102'],context);assert.equal(page.deals[0].productsUnavailable,false);assert.equal(page.deals[0].products.length,2);assert.equal(f.writes.length,0);
});

test('ошибки авторизации услуг и прерывание задачи не превращаются в пустые товары; сетевой сбой локализуется явно',async()=>{
 const f=fixture();
 for(const code of ['AUTH_REQUIRED','SCOPE_DENIED','BITRIX_ERROR']){
  let count=0;const crm=createCrm(async(path,options)=>{if(path.endsWith('/products')){count++;throw new AppError(403,code,'test refusal');}return f.call(path,options);});
  await assert.rejects(crm.getDeal('101',context),{code});assert.equal(count,1);
 }
 const controller=new AbortController();let requests=0;
 const aborted=createCrm(async(path,options)=>{if(path.endsWith('/products')){requests++;controller.abort();throw new AppError(502,'BITRIX_TIMEOUT','test aborted');}return f.call(path,options);});
 await assert.rejects(aborted.getDeal('101',{...context,signal:controller.signal}),{code:'BITRIX_TIMEOUT'});assert.equal(requests,1);
 const network=createCrm(async(path,options)=>{if(path.endsWith('/products'))throw new AppError(502,'VIBE_UNAVAILABLE','test network');return f.call(path,options);});
 assert.equal((await network.getDeal('101',context)).productsErrorCode,'VIBE_UNAVAILABLE');
});

test('сохранение полей выезда при недоступных услугах не очищает товарные позиции CRM',async t=>{
 const f=await setup(t),crm=createCrm(async(path,options)=>{if(path.endsWith('/products'))throw new AppError(502,'BITRIX_TIMEOUT','test timeout');return f.call(path,options);});
 const service=createPlanningService({crm,store:f.store});const request=await input(f);
 const result=await service.save(request,context);assert.equal(result.booking.source,'application');assert.equal(result.deal.productsUnavailable,true);
 assert.equal(f.writes.length,2);assert.ok(f.writes.every(w=>!w.path.endsWith('/products')));
 assert.equal((await f.crm.getDeal('101',context)).products.length,2);
});

test('календарь сохраняет одного мастера без запросов сотрудников и без изменения чужих данных',async t=>{
 const f=await setup(t);let calls=[];
 const crm=createCrm(async(path,options)=>{calls.push(path);if(path.startsWith('/users'))throw new Error('Список сотрудников недоступен');return f.call(path,options);});
 const service=createPlanningService({crm,store:f.store});
 await f.store.transaction(async(s,p)=>{s.masters.push({...structuredClone(s.masters[0]),id:'other'});await p(s);});
 const before=await f.store.read(),edit=async payload=>service.updateCalendar('m1',{revision:(await f.store.read()).revision,...payload},context);
 await edit({kind:'routes',dates:['2026-12-03','2026-12-04'],routes:['82']});
 assert.ok(calls.length>0);assert.ok(!calls.some(path=>path.startsWith('/users')));calls=[];
 await edit({kind:'hours',dates:['2026-12-04'],shift:null});
 await edit({kind:'pattern',rule:{mode:'2/2',startDate:'2026-12-01',start:'08:00',end:'17:00'}});
 assert.deepEqual(calls,[]);
 const after=await f.store.read();assert.deepEqual(after.bookings,before.bookings);assert.deepEqual(after.operations,before.operations);assert.deepEqual(after.masters[1],before.masters[1]);
 assert.deepEqual(after.masters[0].routeOverrides['2026-12-03'],['82']);assert.equal(after.masters[0].exceptions['2026-12-04'],null);assert.equal(after.masters[0].scheduleRules[0].mode,'2/2');
 await assert.rejects(service.updateCalendar('m1',{revision:before.revision,kind:'hours',dates:['2026-12-03'],shift:null},context),{code:'STATE_CHANGED'});
 for(const payload of [{kind:'routes',dates:['bad'],routes:['81']},{kind:'hours',dates:[],shift:null},{kind:'hours',dates:['2026-12-03'],shift:{start:'18:00',end:'09:00'}},{kind:'routes',dates:['2026-12-03'],routes:['999']}])await assert.rejects(edit(payload));
 await assert.rejects(service.updateCalendar('m1',{kind:'hours',dates:['2026-12-03'],shift:null},{...context,id:'999',isAdmin:false}),{code:'APP_ADMIN_REQUIRED'});
 assert.equal(f.writes.length,0);
});

test('назначение скрывает кандидатов, снятие пересчитывает их; маршрут даты нельзя обойти',async t=>{
 const f=await setup(t),saved=await f.service.save(await input(f),context);
 const assign=async masterId=>f.service.assignMaster(saved.booking.id,{masterId,revision:(await f.store.read()).revision},context);
 assert.deepEqual((await assign('m1')).booking.candidateIds,[]);
 assert.deepEqual((await f.service.calendar('2026-11-25',null,context)).bookings[0].candidateIds,[]);
 assert.deepEqual((await f.service.deal('101',context)).booking.settingsMasterIds,[]);
 assert.deepEqual((await assign('')).booking.candidateIds,['m1']);
 await f.service.updateCalendar('m1',{revision:(await f.store.read()).revision,kind:'routes',dates:['2026-11-25'],routes:['82']},context);
 await assert.rejects(assign('m1'),{code:'MASTER_UNAVAILABLE'});
});

test('из формы нельзя назначить мастера вне направления или воронки',async t=>{
 const f=await setup(t);await f.store.transaction(async(s,p)=>{s.masters[0].directions=['82'];s.masters[0].funnels=[];await p(s);});
 await assert.rejects(f.service.save({...await input(f),assignedMasterId:'m1'},context),{code:'NO_CAPACITY'});
 assert.equal(f.writes.length,0);
});
test('воронка для подбора берётся из CRM, подмена в форме не разрешает мастера юрлиц',async t=>{
 const f=await setup(t);await f.store.transaction(async(s,p)=>{s.masters[0].funnels=['6'];await p(s);});
 const request=await input(f);request.draft.funnel='6';
 await assert.rejects(f.service.save(request,context),{code:'NO_CAPACITY'});assert.equal(f.writes.length,0);
 await f.store.transaction(async(s,p)=>{s.masters[0].funnels=['0'];await p(s);});
 const saved=await f.service.save({...await input(f),assignedMasterId:'m1'},context);
 assert.deepEqual(saved.booking.masterIds,['m1']);assert.equal((await f.store.read()).bookings[0].funnel,'0');
});
test('без выбранного направления сервер запрещает новую заявку даже резервному мастеру',async t=>{const f=await setup(t),request=await input(f);request.draft.route='';await assert.rejects(f.service.save(request,context),{code:'INVALID_BOOKING'});assert.equal(f.writes.length,0);});

test('заполненная дата CRM больше не создаёт строку и не вызывает чтение сделок пустого дня',async t=>{
 const f=await setup(t);f.deals.get('101')[f.dealKeys.date]='2026-11-25';f.contacts.get('201')[f.contactKeys.address]='';
 const before=await f.store.read();f.crm.getDealsByIds=async()=>{throw new Error('Empty day must not read CRM deals');};
 const page=await f.service.calendar('2026-11-25',null,context);assert.deepEqual(page.bookings,[]);assert.deepEqual(page.deals,[]);
 assert.equal((await f.service.deal('101',context)).booking,null);
 const after=await f.store.read();assert.deepEqual(after.bookings,before.bookings);assert.deepEqual(after.audit,before.audit);assert.equal(f.writes.length,0);
});

test('API календаря проверяет права и CSRF, фоновое сохранение не обращается к сотрудникам',async t=>{
 const f=await setup(t);let user=context;
 const server=createServer(createApp({mode:'bitrix',portal:context.portal,dataDir:f.directory,appUrl:'https://test.invalid'},{call:f.call,store:f.store,authenticate:async()=>user}));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const base=`http://127.0.0.1:${server.address().port}`,path='/api/masters/m1/calendar',headers={'x-vibe-authorization':context.authorization,'Content-Type':'application/json','x-requested-with':'yuktari-planner',Origin:'https://test.invalid'},payload={revision:(await f.store.read()).revision,kind:'hours',dates:['2026-12-03'],shift:null};
 const post=extra=>fetch(base+path,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(payload)});
 assert.equal((await post({Origin:'https://other.invalid'})).status,403);
 user={...context,id:'999',isAdmin:false};assert.equal((await post({})).status,403);user=context;
 const start=await post({'X-Planner-Async':'1'});assert.equal(start.status,202);const job=await start.json();let response;
 for(let i=0;i<40;i++){response=await fetch(base+'/api/read-jobs/'+job.jobId,{headers});if(response.status!==202)break;await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal(response.status,200);assert.equal((await response.json()).data.master.exceptions['2026-12-03'],null);
});

test('2/7: сервер не пишет CRM без адреса, длительности или подходящих мастеров',async t=>{
 const f=await setup(t);
 for(const changes of [{address:''},{duration:''},{duration:undefined},{duration:0},{duration:45},{route:'82'}]){
  const request=await input(f);Object.assign(request.draft,changes);
  await assert.rejects(f.service.save(request,context),{code:changes.route?'NO_CAPACITY':'INVALID_BOOKING'});
 }
 assert.equal(f.writes.length,0);assert.equal((await f.store.read()).bookings.length,0);
});

test('8/10/11: графики и маршруты дат сохраняются, пустой маршрут отклоняется без записи в контакт',async t=>{
 const f=await setup(t);let state=await f.store.read();
 let result=await f.service.settings({revision:state.revision,masters:[{...state.masters[0],reserve:true,directions:['82'],scheduleRules:[{mode:'2/2',startDate:'2026-11-25',start:'09:00',end:'18:00'}],routeOverrides:{'2026-11-25':['81'],'2026-11-26':['81']}}]},context);
 assert.deepEqual(result.masters[0].reserveGroups,['0','6']);assert.equal(result.masters[0].scheduleRules[0].mode,'2/2');
 let saved=await f.service.save(await input(f),context);assert.deepEqual(saved.booking.dayRouteMasterIds,['m1']);assert.deepEqual(saved.booking.masterIds,[]);
 const blank=await input(f,'102');blank.draft.route='';await assert.rejects(f.service.save(blank,context),{code:'INVALID_BOOKING'});
 assert.equal(f.contacts.get('202')[f.contactKeys.route],81);
 state=await f.store.read();await assert.rejects(f.service.settings({revision:state.revision,masters:[{...state.masters[0],routeOverrides:{'bad':['81']}}]},context),{code:'INVALID_DAY_ROUTES'});
 await assert.rejects(f.service.settings({revision:state.revision,masters:[{...state.masters[0],scheduleRules:[{mode:'2/2',startDate:'2026-11-25',start:'18:00',end:'09:00'}]}]},context),{code:'INVALID_SCHEDULE'});
});

test('1/4: назначение проверяет маршрут и воронку, отмена из листа подтверждает освобождение',async t=>{
 const f=await setup(t);await f.store.transaction(async(s,p)=>{s.masters.push({...structuredClone(s.masters[0]),id:'other',bitrixUserId:'9',directions:['82'],funnels:['8']});await p(s);});
 const a=await f.service.save(await input(f),context),b=await f.service.save(await input(f,'102'),context);
 assert.deepEqual(a.booking.candidateIds,['m1']);
 const assign=(id,masterId)=>f.store.read().then(s=>f.service.assignMaster(id,{masterId,revision:s.revision},context));
 await assert.rejects(assign(a.booking.id,'other'),{code:'MASTER_UNAVAILABLE'});
 await f.store.transaction(async(s,p)=>{const m=s.masters.find(m=>m.id==='other');m.directions=['81'];m.funnels=['0'];await p(s);});
 await assign(a.booking.id,'other');await assert.rejects(assign(b.booking.id,'other'),{code:'MASTER_UNAVAILABLE'});
 await f.service.cancelBooking(a.booking.id,{operationId:randomUUID()},context);
 assert.equal((await assign(b.booking.id,'other')).booking.masterId,'other');
 const user={...context,id:'9',isAdmin:false};await f.store.transaction(async(s,p)=>{s.access=[{userId:'9',role:'master',sections:['booking']}];await p(s);});
 await assert.rejects(f.service.cancelBooking(b.booking.id,{operationId:randomUUID()},user),{code:'SECTION_FORBIDDEN'});
 const state=await f.store.read();await f.service.settings({revision:state.revision,masters:state.masters.map(m=>m.id==='other'?{...m,exceptions:{'2026-11-25':null}}:m)},context);
 await assert.rejects(assign(b.booking.id,'other'),{code:'MASTER_UNAVAILABLE'});
});

test('4: потерянный ответ отмены подтверждается календарём без повторной записи CRM',async t=>{
 const f=await setup(t),saved=await f.service.save({...await input(f),assignedMasterId:'m1'},context);
 f.setLostReply(true);await assert.rejects(f.service.cancelBooking(saved.booking.id,{operationId:randomUUID()},context),{code:'CRM_SYNC_UNCERTAIN'});
 const writes=f.writes.length,page=await f.service.calendar('2026-11-25',null,context);
 assert.equal(page.bookings[0].status,'cancelled');assert.equal(page.bookings[0].syncState,'synced');assert.equal(f.writes.length,writes);
});

test('выезд без ручного сохранения нельзя импортировать назначением или отменой',async t=>{
 const f=await setup(t);f.deals.get('101')[f.dealKeys.date]='2026-11-25';f.deals.get('101')[f.dealKeys.windowStart]='09:00';f.deals.get('101')[f.dealKeys.windowEnd]='10:00';
 assert.deepEqual((await f.service.calendar('2026-11-25',null,context)).bookings,[]);
 await assert.rejects(f.service.assignMaster('crm-101',{masterId:'m1',revision:(await f.store.read()).revision},context),{code:'BOOKING_NOT_FOUND'});
 await assert.rejects(f.service.cancelBooking('crm-101',{operationId:randomUUID()},context),{code:'BOOKING_NOT_FOUND'});
 await assert.rejects(f.service.save({...await input(f),cancel:true},context),{code:'BOOKING_NOT_FOUND'});
 assert.equal(f.writes.length,0);assert.deepEqual((await f.store.read()).bookings,[]);
});

test('9: новых ручных мастеров добавить нельзя, существующие записи и история сохраняются',async t=>{
 const f=await setup(t),state=await f.store.read(),manual={...f.masters[0],id:'new',source:'manual',bitrixUserId:'',name:'Внешний мастер'};
 await assert.rejects(f.service.settings({revision:state.revision,masters:[...state.masters,manual]},context),{code:'BITRIX_EMPLOYEE_REQUIRED'});
 await f.store.transaction(async(s,p)=>{s.masters[0].source='manual';s.masters[0].bitrixUserId='';await p(s);});
 const old=await f.store.read(),result=await f.service.settings({revision:old.revision,masters:old.masters},context);
 assert.equal(result.masters[0].source,'manual');assert.equal(result.masters[0].id,'m1');assert.equal(f.writes.length,0);
});

test('удаление сохраняет историю, закрывает новые назначения и позволяет снова добавить сотрудника',async t=>{
  const f=await setup(t);await f.service.save(await input(f),context);
  let state=await f.store.read();const originalBookings=structuredClone(state.bookings),originalOperations=structuredClone(state.operations);
  const deleted=await f.service.deleteMaster('m1',{revision:state.revision},context);
  assert.ok(deleted.masters[0].deletedAt);assert.equal(deleted.masters[0].active,false);
  state=await f.store.read();assert.deepEqual(state.bookings,originalBookings);assert.deepEqual(state.operations,originalOperations);
  assert.equal((await f.service.bootstrap(context)).state.masters[0].name,f.masters[0].name);
  await assert.rejects(f.service.save(await input(f,'102'),context),{code:'NO_CAPACITY'});
  await assert.rejects(f.service.settings({revision:state.revision,masters:[{...state.masters[0],active:true,deletedAt:undefined}]},context),{code:'MASTER_DELETED'});
  const result=await f.service.settings({revision:state.revision,masters:[{...f.masters[0],id:'new'}]},context);
  assert.equal(result.masters.length,2);assert.equal(result.masters.filter(m=>!m.deletedAt).length,1);
  assert.equal(result.masters.find(m=>m.deletedAt).id,'m1');assert.notEqual(result.masters.find(m=>!m.deletedAt).id,'m1');
  assert.equal(f.writes.length,2,'удаление и настройка не меняют CRM');
});

test('удаление мастера защищено правами и версией, pending-выезды остаются неизменными',async t=>{
  const f=await setup(t),state=await f.store.read(),user={...context,id:'9',isAdmin:false};
  await assert.rejects(f.service.deleteMaster('m1',{revision:state.revision},user),{code:'APP_ADMIN_REQUIRED'});
  await assert.rejects(f.service.deleteMaster('m1',{revision:-1},context),{code:'STATE_CHANGED'});
  await assert.rejects(f.service.deleteMaster('missing',{revision:state.revision},context),{code:'MASTER_NOT_FOUND'});
  await f.store.transaction(async(s,p)=>{s.bookings=[{id:'pending',masterIds:['other','m1'],status:'cancelled',syncState:'pending'}];await p(s);});
  const originalBookings=structuredClone((await f.store.read()).bookings);
  const result=await f.service.deleteMaster('m1',{revision:(await f.store.read()).revision},context);
  assert.equal((await f.service.deleteMaster('m1',{revision:result.revision},context)).revision,result.revision);
  assert.deepEqual((await f.store.read()).bookings,originalBookings);
  assert.equal(f.writes.length,0);
});

test('1: ожидание не резервирует мастеров, назначение, замена и снятие пересчитывают доступность',async t=>{
 const f=await setup(t);await f.store.transaction(async(s,p)=>{s.masters.push({...structuredClone(s.masters[0]),id:'m2',bitrixUserId:'9'});await p(s);});
 const first=await f.service.save(await input(f),context),second=await f.service.save(await input(f,'102'),context);
 assert.deepEqual(first.booking.masterIds,[]);assert.deepEqual(first.booking.candidateIds,['m1','m2']);assert.deepEqual(second.booking.candidateIds,['m1','m2']);
 const assign=(id,masterId)=>f.store.read().then(s=>f.service.assignMaster(id,{masterId,revision:s.revision},context));
 await assign(first.booking.id,'m1');await assert.rejects(assign(second.booking.id,'m1'),{code:'MASTER_UNAVAILABLE'});
 let page=await f.service.calendar('2026-11-25',null,context);assert.deepEqual(page.bookings.find(b=>b.id===second.booking.id).candidateIds,['m2']);
 await assign(first.booking.id,'m2');await assign(second.booking.id,'m1');
 const unassigned=await assign(first.booking.id,'');assert.deepEqual(unassigned.booking.masterIds,[]);assert.deepEqual(unassigned.booking.candidateIds,['m2']);
 assert.equal(f.writes.length,9);
 assert.deepEqual(f.writes.at(-2).body,{ufCrm1553179535:''});
 assert.equal(f.writes.at(-1).path,'/timelines');
 assert.deepEqual(f.writes.at(-1).body,{entityType:'deal',entityId:101,comment:'Мастер '+f.masters[0].name+' снят с заявки'});
 assert.deepEqual(f.writes.slice(4,7).map(w=>[w.path,w.body.ufCrm1553179535,w.body.stageId]),[
  ['/deals/101','8','UC_TEST'],['/deals/101','9','UC_TEST'],['/deals/102','8','UC_TEST']
 ]);
});

test('старые группы преобразуются в личные направления и воронки, история назначения сохраняется',async t=>{
  const f=await setup(t);
  await f.store.transaction(async(state,persist)=>{
    delete state.masters[0].funnels;state.masters[0].groupIds=['old'];state.masters[0].directions=[];
    state.groups=[{id:'old',active:true,routes:['82'],types:['individual']}];
    state.bookings=[{id:'legacy',masterId:'m1',date:'2026-11-25',status:'done'}];await persist(state);
  });
  const state=await f.store.read();assert.deepEqual(state.groups,[]);
  assert.deepEqual(state.masters[0].directions,['82']);assert.deepEqual(state.masters[0].funnels,['0','8','10']);
  assert.deepEqual(state.bookings[0].masterIds,['m1']);assert.equal(state.bookings[0].status,'done');
  await f.store.transaction(async(s,p)=>{delete s.masters[0].funnels;s.groups=[{id:'old',active:false,routes:['82'],types:['individual']}];await p(s);});
  const inactive=await f.store.read();assert.deepEqual(inactive.masters[0].directions,[]);assert.deepEqual(inactive.masters[0].funnels,[]);
});

test('список прав включает мастеров по умолчанию, сохранение ограничивает реальный доступ и переживает перечитывание',async t=>{
 const f=await setup(t),master={...context,id:'8',isAdmin:false};
 let list=await f.service.accessList(context);assert.equal(list.entries.find(row=>row.userId==='8').role,'master');
 await assert.rejects(f.service.authorize(master,'/api/settings'),{code:'APP_ADMIN_REQUIRED'});
 const saved=await f.service.saveAccess({revision:list.revision,entries:[{userId:'8',role:'master',sections:['schedule','masters']}]},context);
 assert.deepEqual((await f.service.permissions(master)).sections,['schedule','masters']);
 await assert.rejects(f.service.authorize(master,'/api/settings'),{code:'APP_ADMIN_REQUIRED'});
 await assert.rejects(f.service.accessList(master),{code:'APP_ADMIN_REQUIRED'});
 list=await f.service.accessList(context);assert.equal(list.revision,saved.revision);assert.equal(list.entries[0].role,'master');
 const reopened=createPlanningService({crm:f.crm,store:createStore(f.directory)});assert.deepEqual((await reopened.permissions(master)).sections,['schedule','masters']);
 await f.service.saveAccess({revision:list.revision,entries:[{userId:'8',role:'admin',sections:[]}]},context);
 assert.equal((await reopened.permissions(master)).role,'admin');assert.equal(f.writes.length,0);
});

test('ограничение собственных прав сохраняется, прежний административный ответ не выдаётся',async t=>{
 const f=await setup(t),user={...context,id:'8',isAdmin:false};
 await f.store.transaction(async(s,p)=>{s.access=[{userId:'8',role:'admin',sections:[]}];await p(s);});
 const server=createServer(createApp({mode:'bitrix',portal:context.portal,dataDir:f.directory,appUrl:'https://test.invalid'},{call:f.call,store:f.store,authenticate:async()=>user}));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const base=`http://127.0.0.1:${server.address().port}`,response=await fetch(base+'/api/access',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://test.invalid','X-Requested-With':'yuktari-planner'},body:JSON.stringify({revision:(await f.store.read()).revision,entries:[{userId:'8',role:'master',sections:['schedule']}]})});
 assert.equal(response.status,403);assert.equal((await response.json()).error.code,'ACCESS_CHANGED');
 const fresh=await (await fetch(base+'/api/bootstrap')).json();assert.deepEqual(fresh.data.appAccess.sections,['schedule']);assert.equal(fresh.data.canManage,false);
 assert.equal((await fetch(base+'/api/access')).status,403);
});

test('права назначаются только администратором, проверяются сотрудники, роли, разделы и версия',async t=>{
  const f=await setup(t),user={...context,id:'9',isAdmin:false};
  let state=await f.store.read();const entries=[{userId:'9',role:'master',sections:['schedule'],name:'Подмена'}];
  await assert.rejects(f.service.saveAccess({entries,revision:state.revision},user),{code:'APP_ADMIN_REQUIRED'});
  for(const row of [{...entries[0],role:'owner'},{...entries[0],sections:['access']}])await assert.rejects(f.service.saveAccess({entries:[row],revision:state.revision},context),{code:'INVALID_ACCESS'});
  await assert.rejects(f.service.saveAccess({entries:[...entries,...entries],revision:state.revision},context),{code:'DUPLICATE_ACCESS'});
  await assert.rejects(f.service.saveAccess({entries,revision:-1},context),{code:'STATE_CHANGED'});
  const result=await f.service.saveAccess({entries,revision:state.revision},context);
  assert.equal(result.entries.find(row=>row.userId==='9').name,'Сотрудник Иван');
  assert.deepEqual((await f.service.permissions(user)).sections,['schedule']);
  assert.equal(accessFor(context,{access:[{userId:context.id,role:'master',sections:[]}]}).portalAdmin,true);
  await f.service.saveAccess({entries:[{userId:'9',role:'admin',sections:[]}],revision:result.revision},context);
  const appAdmin=await f.service.authorize(user,'/api/settings');assert.equal(appAdmin.appAccess.role,'admin');
  state=await f.store.read();await f.service.settings({revision:state.revision,masters:state.masters},appAdmin);
});

test('API закрывает недоступные разделы и отозванные результаты фоновых задач',async t=>{
  const f=await setup(t),user={...context,id:'9',isAdmin:false};
  let crmCalls=0;const call=async(...args)=>{crmCalls++;return f.call(...args);};
  const server=createServer(createApp({mode:'bitrix',portal:context.portal,dataDir:f.directory,appUrl:'https://test.invalid'},{call,store:f.store,authenticate:async()=>user}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const base=`http://127.0.0.1:${server.address().port}`,headers={'x-vibe-authorization':context.authorization};
  const bootstrap=await (await fetch(base+'/api/bootstrap',{headers})).json();
  assert.deepEqual(bootstrap.data.appAccess.sections,[]);assert.deepEqual(bootstrap.data.state.masters,[]);assert.equal(crmCalls,0);
  await f.store.transaction(async(state,persist)=>{state.access=[{userId:'9',role:'master',sections:['sheet','schedule']}];await persist(state);});
  for(const path of ['/api/deals?q=test','/api/deals/101','/api/employees','/api/access'])assert.equal((await fetch(base+path,{headers})).status,403,path);
  for(const path of ['/api/bookings','/api/settings','/api/access'])assert.equal((await fetch(base+path,{method:'POST',headers:{...headers,'Content-Type':'application/json',Origin:'https://test.invalid','X-Requested-With':'yuktari-planner'},body:JSON.stringify({isAdmin:true,role:'admin'})})).status,403,path);
  assert.equal((await fetch(base+'/api/calendar?date=2026-11-25',{headers})).status,200);
  const start=await (await fetch(base+'/api/bootstrap',{headers:{...headers,'X-Planner-Async':'1'}})).json();
  const poll=()=>fetch(base+'/api/read-jobs/'+start.jobId,{headers});let result;
  for(let i=0;i<40;i++){result=await poll();if(result.status!==202)break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(result.status,200);assert.equal((await result.json()).data.appAccess.role,'master');
  await f.store.transaction(async(state,persist)=>{state.access=[];await persist(state);});
  result=await poll();assert.equal(result.status,403);assert.equal((await result.json()).error.code,'ACCESS_CHANGED');
  assert.equal(f.writes.length,0);
});

test('для мастера отдельно назначаются все четыре раздела, запись разрешается только своим флажком',async t=>{
  const f=await setup(t),user={...context,id:'9',isAdmin:false};
  let revision=(await f.store.read()).revision;
  for(const sections of [['masters'],['booking'],['sheet','booking','schedule','masters']]){
    const result=await f.service.saveAccess({revision,entries:[{userId:'9',role:'master',sections}]},context);revision=result.revision;
    assert.deepEqual((await f.service.permissions(user)).sections,sections);
    const bootstrap=await f.service.bootstrap(user);assert.equal(bootstrap.canManage,false);assert.equal(bootstrap.state.masters.length,1);
    if(sections.includes('booking'))await f.service.authorize(user,'/api/deals/101');
    else await assert.rejects(f.service.authorize(user,'/api/deals/101'),{code:'SECTION_FORBIDDEN'});
    await assert.rejects(f.service.authorize(user,'/api/settings'),{code:'APP_ADMIN_REQUIRED'});
    await assert.rejects(f.service.authorize(user,'/api/access'),{code:'APP_ADMIN_REQUIRED'});
  }
  const request=await input(f);assert.equal((await f.service.save(request,user)).booking.syncState,'synced');
  const state=await f.store.read();await f.service.saveAccess({revision:state.revision,entries:[{userId:'9',role:'master',sections:['masters']}]},context);
  await assert.rejects(f.service.save(await input(f,'102'),user),{code:'SECTION_FORBIDDEN'});
});
test('авторизация проверяет сессию через VibeCode; ID, роль и URL не подтверждают вход',async()=>{
  let requests=0;
  const call=createVibeClient({appKey:'vibe_app_test',fetchImpl:async()=>{requests++;throw new Error();}});
  const auth=createAuthenticator(call,context.portal);
  await assert.rejects(auth({headers:{'x-vibe-user-id':'7','x-vibe-user-role':'admin'}}),{code:'AUTH_REQUIRED'});
  assert.equal(requests,0);
  const f=fixture(),valid=createAuthenticator(f.call,context.portal);
  assert.equal((await valid({headers:{'x-vibe-authorization':context.authorization}})).id,'7');
  await assert.rejects(createAuthenticator(f.call,'foreign.bitrix24.by')({headers:{'x-vibe-authorization':context.authorization}}),{code:'PORTAL_MISMATCH'});
  await assert.rejects(valid({headers:{'x-vibe-caller-kind':'external-api'}}),{code:'AUTH_REQUIRED'});
});
test('канонические UF-поля, все услуги и ID инфоблока загружаются без демонстрационных значений',async()=>{
  const f=fixture(),meta=await f.crm.metadata(context),deal=await f.crm.getDeal('101',context);
  assert.deepEqual(meta.routes.map(r=>r.id),['81','82']);
  assert.equal(deal.apartment,'14');assert.equal(deal.route,undefined);assert.equal(deal.phone,'+375000000000');
  assert.equal(deal.products.length,2);assert.equal(deal.products[0].quantity,2);
  assert.equal(deal.installationDate,'2023-05-10');assert.equal(deal.comment,'Отдельный комментарий');
});
test('7: разрешены 30/60 минут, координаты адресного поля не теряются',async t=>{
  const f=await setup(t);f.contacts.get('201')[f.contactKeys.address]='Тестовый адрес|53.9;27.5';
  const request=await input(f);request.draft.address='Тестовый адрес';request.draft.duration=75;request.draft.windowEnd='11:00';
  await assert.rejects(f.service.save(request,context),{code:'INVALID_BOOKING'});request.draft.duration=60;
  const result=await f.service.save(request,context);
  assert.equal(result.booking.duration,60);assert.equal(result.deal.duration,undefined);assert.equal(result.deal.address,'Тестовый адрес');
  assert.equal(f.contacts.get('201')[f.contactKeys.address],'Тестовый адрес|53.9;27.5');
});
test('календарь читает свежие поля из списка без отдельного get каждой сделки и переживает недоступный контакт',async()=>{
  const f=fixture(),requests=[];for(const d of f.deals.values())d[f.dealKeys.date]='2026-11-25';
  const crm=createCrm(async(path,options)=>{requests.push(path);if(path==='/contacts/202')throw new AppError(404,'ENTITY_NOT_FOUND','Нет контакта');return f.call(path,options);});
  const page=await crm.getDealsByIds(['101','102'],context);
  assert.deepEqual(page.deals.map(d=>d.id),['101']);assert.equal(page.unavailable,1);
  assert.equal(requests.filter(path=>/^\/deals\/\d+$/.test(path)).length,0);
});
test('страница запрашивает только точные ID ручных выездов, без фильтра даты CRM',async()=>{
  const f=fixture(),key=f.dealKeys.date,requests=[];
  f.deals.get('101')[key]='2026-11-25T23:30:00+03:00';f.deals.get('102')[key]='2026-11-26T09:00:00+03:00';
  const crm=createCrm(async(path,options)=>{
    if(path.startsWith('/deals?')){
      const params=new URL(path,'https://test.invalid').searchParams;
      assert.equal([...params.keys()].some(k=>k.startsWith('filter[')),false);
      const filter=JSON.parse(params.get('filter'));assert.deepEqual(Object.keys(filter).sort(),['categoryId','id']);
      assert.deepEqual(filter.categoryId.$in,[6,0,8,10]);assert.deepEqual(filter.id.$in,[101]);assert.equal(filter[key],undefined);
      assert.equal(options.operationLabel,'calendar');requests.push(path);
    }
    const result=await f.call(path,options);if(path==='/deals/fields')result.data.fields[key].type='datetime';return result;
  });
  assert.deepEqual((await crm.getDealsByIds(['101'],context)).deals.map(d=>d.id),['101']);assert.equal(requests.length,1);
});
test('отказ фильтра CRM не скрывает сохранённый выезд; поля и права перечитываются по ID',async t=>{
  const f=await setup(t);await f.service.save(await input(f),context);const writes=f.writes.length;
  f.deals.get('101')[f.dealKeys.comment]='Актуальный комментарий';
  let denied=false;
  const crm=createCrm(async(path,options)=>{if(path.startsWith('/deals?'))throw new AppError(400,'UNKNOWN_FILTER_FIELD','Отклонён фильтр');if(denied && path==='/deals/101')throw new AppError(403,'ACCESS_DENIED','Нет доступа');return f.call(path,options);});
  f.crm.getDealsByIds=crm.getDealsByIds;
  const page=await f.service.calendar('2026-11-25',null,context);
  assert.equal(page.bookings[0].dealId,'101');assert.equal(page.bookings[0].comment,'Актуальный комментарий');
  denied=true;
  assert.deepEqual((await f.service.calendar('2026-11-25',null,context)).bookings,[]);assert.equal(f.writes.length,writes);
});
test('ошибка фильтра различает поиск и календарь и раскрывает только переданное имя поля',async()=>{
  const call=createVibeClient({appKey:'vibe_app_test',fetchImpl:async()=>new Response(JSON.stringify({success:false,error:{code:'UNKNOWN_FILTER_FIELD',message:'Unknown filter field "ufCrm1612779971491". private value vibe_session_secret',field:'ufCrm1612779971491'}}),{status:400})});
  const path='/deals?'+new URLSearchParams({filter:JSON.stringify({categoryId:{$in:[0]},ufCrm1612779971491:'private-date'})});
  for(const [operationLabel,label] of [['search','поиск сделок'],['calendar','календарь выездов']])await assert.rejects(call(path,{authorization:context.authorization,operationLabel}),e=>e.message.includes(label)&&e.message.includes('Отклонённое поле фильтра: ufCrm1612779971491')&&!e.message.includes('private')&&!e.message.includes('vibe_session_'));
});
test('частично сохранённый выезд виден из календаря; чужая незавершённая сделка не блокирует выбранную',async t=>{
  const f=await setup(t),request=await input(f);f.setFailure(true);
  await assert.rejects(f.service.save(request,context),{code:'CRM_SYNC_UNCERTAIN'});
  const page=await f.service.calendar('2026-11-25',null,context);
  assert.equal(page.bookings[0].dealId,'101');assert.equal(page.bookings[0].date,'2026-11-25');assert.equal(page.bookings[0].syncState,'pending');
  const independent=await f.service.deal('102',context);assert.equal(independent.pendingOperation,null);assert.equal(independent.deal.id,'102');
  const originalGet=f.crm.getDeal;
  f.crm.getDeal=async(id,ctx)=>{if(id==='999')throw new AppError(404,'ENTITY_NOT_FOUND','Сделка недоступна');return originalGet(id,ctx);};
  await f.store.transaction(async(state,persist)=>{state.bookings.push({...state.bookings[0],id:'old',dealId:'999'});await persist(state);});
  assert.deepEqual((await f.service.calendar('2026-11-25',null,context)).bookings.map(b=>b.dealId),['101']);
  assert.equal(f.writes.length,2);
});
test('потерянный ответ подтверждается автоматически при чтении текущей сделки без повторной записи',async t=>{
  const f=await setup(t),request=await input(f);f.setLostReply(true);
  await assert.rejects(f.service.save(request,context),{code:'CRM_SYNC_UNCERTAIN'});
  const result=await f.service.deal('101',context);
  assert.equal(result.pendingOperation,null);assert.equal(result.booking.syncState,'synced');assert.equal(f.writes.length,2);
});
test('фильтры используют заданные ID воронок, контекст сделки и права CRM независимы от названия',async()=>{
  const f=fixture(),requests=[];
  const crm=createCrm(async(path,options)=>{
    requests.push(path);
    if(path.startsWith('/categories/2?')) return {data:[{id:0,name:'Продажа и аренда'},{id:42,name:'Новая воронка'}]};
    return f.call(path,options);
  });
  f.deals.get('101').categoryId=0;f.deals.get('102').categoryId=42;f.deals.get('102').companyId=10;
  const first=await crm.getDeal('101',context),second=await crm.getDeal('102',context);
  assert.equal(first.funnel,'0');assert.equal(first.funnelName,'Продажа и аренда');assert.equal(first.type,'individual');
  assert.equal(second.funnel,'42');assert.equal(second.funnelName,'Воронка №42');assert.equal(second.type,'company');
  assert.equal((await crm.searchDeals('Тест',context)).length,1);
  for(const deal of f.deals.values()) deal[f.dealKeys.date]='2026-11-25';
  assert.equal((await crm.getDealsByIds(['101','102'],context)).deals.length,1);
  assert.ok(requests.filter(path=>path.startsWith('/deals?')).every(path=>!new URL(path,'https://test.invalid').searchParams.has('filter[categoryId]')));
  f.deals.get('101').categoryId=500;
  assert.equal((await crm.getDeal('101',context)).funnel,'500');
  const denied=createCrm(async(path,options)=>{if(path==='/deals/101')throw Object.assign(new Error('Нет доступа'),{status:403});return f.call(path,options);});
  await assert.rejects(denied.getDeal('101',context),{status:403});
});
test('воронки выбираются по четырём ID из полного постраничного справочника',async()=>{
  const f=fixture(),offsets=[];
  const crm=createCrm(async(path,options)=>{
    if(path.startsWith('/categories/2?')) {
      const offset=Number(new URL(path,'https://test.invalid').searchParams.get('offset'));offsets.push(offset);
      return {data:Array.from({length:offset===0?50:1},(_,i)=>({id:offset+i,name:`Воронка ${offset+i}`}))};
    }
    return f.call(path,options);
  });
  assert.deepEqual((await crm.metadata(context)).funnels.map(f=>f.id),['6','0','8','10']);assert.deepEqual(offsets,[0,50]);
});
test('справочники сохраняются между запусками, изолированы по сотруднику и обновляются явно',async t=>{
  const f=await setup(t),referenceStore=createStore(join(f.directory,'references'));let calls=0,renamed=false,fail=false;
  const call=async(path,options)=>{
    calls++;if(fail)throw new Error('Недоступно');
    if(path.startsWith('/categories/2?'))return {data:[{id:0,name:renamed?'Новое имя':'Старое имя'},{id:88,name:'Не показывать'}]};
    if(path.startsWith('/lists/55/elements') && renamed)return {data:[{ID:'98',NAME:'Новый маршрут'}]};
    return f.call(path,options);
  };
  const first=createCrm(call,{referenceStore});await first.metadata(context);const count=calls;
  renamed=true;
  const restarted=createCrm(call,{referenceStore});
  assert.equal((await restarted.metadata({...context,authorization:'Bearer vibe_session_rotated'})).funnels[0].name,'Старое имя');assert.equal(calls,count);
  const updated=await restarted.metadata(context,{refresh:true});assert.equal(updated.funnels[0].name,'Новое имя');assert.deepEqual(updated.routes.map(r=>r.id),['98']);
  const afterRefresh=calls;await restarted.metadata({...context,id:'9'});assert.ok(calls>afterRefresh);
  fail=true;await assert.rejects(restarted.metadata(context,{refresh:true}));
  assert.equal((await restarted.metadata(context)).funnels[0].name,'Новое имя');assert.equal(f.writes.length,0);
});
test('поиск без текста даёт 10 активных, по названию читает все страницы четырёх воронок',async()=>{
  const f=fixture(),template=f.deals.get('101');f.deals.clear();
  for(let i=1;i<=75;i++)f.deals.set(String(100+i),{...template,id:String(100+i),categoryId:[6,0,8,10,99][i%5],title:'Поиск '+i,closed:i%3===0,stageSemanticId:i%3===0?'S':'P'});
  const initial=await f.crm.searchDeals('',context);assert.equal(initial.length,10);
  assert.ok(initial.every(d=>['6','0','8','10'].includes(d.funnel) && f.deals.get(d.id).closed===false));
  const found=await f.crm.searchDeals('Поиск',context);assert.equal(found.length,60);assert.equal(new Set(found.map(d=>d.id)).size,60);
  assert.ok(found.some(d=>f.deals.get(d.id).closed));assert.equal((await f.crm.searchDeals('104',context)).length,0);
  assert.equal((await f.crm.searchDeals('101',context))[0].id,'101');
});
test('весь список сотрудников листается и кэшируется, поиск по ФИО выполняется без новых CRM-запросов',async()=>{
  const f=fixture();let calls=0;
  const crm=createCrm(async(path,options)=>{
    if(path.startsWith('/users?')){
      calls++;const params=new URL(path,'https://test.invalid').searchParams;assert.equal(params.get('filter[active]'),'true');
      const offset=Number(params.get('offset'));return {data:Array.from({length:offset===0?50:2},(_,i)=>({id:offset+i+1,name:'Иван',lastName:offset+i===50?'Петров':'Сотрудник '+(offset+i),active:offset+i!==51})),meta:{hasMore:offset===0}};
    }
    return f.call(path,options);
  });
  assert.equal((await crm.employees('',context)).length,51);
  assert.deepEqual((await crm.employees('петров иВан',context)).map(p=>p.id),['51']);assert.equal(calls,2);
  await crm.employeeDirectory(context,{refresh:true});assert.equal(calls,4);
});
test('маршруты используют подтверждённый тип инфоблока, без предположения lists и серверного фильтра',async()=>{
  const f=fixture(),requests=[];
  const crm=createCrm(async(path,options)=>{
    requests.push(path);
    if (path==='/lists/55/type') return {data:{iblockTypeId:'bitrix_processes'}};
    if (path.startsWith('/lists/55/elements')) {
      const query=new URL(path,'https://test.invalid').searchParams;
      assert.equal(query.get('iblockTypeId'),'bitrix_processes');assert.equal(query.has('filter'),false);
      if(query.get('start')==='0') return {data:[{ID:'81',NAME:'Рабочий маршрут',ACTIVE:'Y'},{ID:'88',NAME:'Неактивный',ACTIVE:'N'}],meta:{next:50}};
      return {data:[{ID:'82',NAME:'Второй маршрут'}],meta:{}};
    }
    return f.call(path,options);
  },{routeIblockType:'lists'});
  const meta=await crm.metadata(context);
  assert.deepEqual(meta.routes.map(r=>r.id),['81','82']);
  assert.equal(requests.filter(p=>p==='/lists/55/type').length,1);
  assert.ok(requests.indexOf('/lists/55/type')<requests.findIndex(p=>p.startsWith('/lists/55/elements')));
});
test('неизвестный тип или отказ определения типа не вызывают перебор справочников',async()=>{
  const f=fixture();
  for (const result of [{data:{iblockTypeId:'catalog'}},null]) {
    const requests=[];
    const crm=createCrm(async(path,options)=>{requests.push(path);if(path==='/lists/55/type'){if(result)return result;throw Object.assign(new Error('denied'),{code:'SCOPE_DENIED'});}return f.call(path,options);});
    await assert.rejects(crm.metadata(context),{code:result?'ROUTE_LIST_NOT_CONFIGURED':'SCOPE_DENIED'});
    assert.equal(requests.some(p=>p.includes('/elements')),false);
  }
});
test('ошибки ключа, несовпадения приложения и сессии различаются без утечки ответа API',async()=>{
  for (const [status,code,expected] of [[401,'INVALID_API_KEY',/не принимает ключ/],[401,'KEY_EXPIRED',/не принимает ключ/],[403,'SESSION_APP_MISMATCH',/другому OAuth-приложению/],[401,'INVALID_SESSION',/заново войти или выдать/],[401,'TOKEN_MISSING',/При первом входе/]]) {
    const call=createVibeClient({appKey:'vibe_app_test',fetchImpl:async()=>new Response(JSON.stringify({success:false,error:{code,message:'private remote response',details:{secret:'private'}}}),{status})});
    await assert.rejects(call('/me',{authorization:context.authorization}),error=>{
      assert.equal(error.code,code);assert.match(error.message,expected);assert.match(error.message,/проверка ключа и сессии/);
      assert.equal(error.message.includes('private'),false);assert.equal(error.message.includes('vibe_session_'),false);return true;
    });
  }
});
test('отказ начальной загрузки сообщает этап и код Битрикс24 без текста CRM и параметров',async()=>{
  const call=createVibeClient({appKey:'vibe_app_test',fetchImpl:async()=>new Response(JSON.stringify({success:false,error:{code:'BITRIX_ERROR',b24Code:'ACCESS_DENIED_EXTEND',cause:'b24_permission',message:'private client address',details:{token:'private token'}}}),{status:422})});
  for (const [path,label] of [['/deals/fields','загрузка полей сделок'],['/contacts/fields','загрузка полей контактов'],['/userfields/contacts','загрузка настроек пользовательских полей контакта'],['/categories/2?offset=0','загрузка воронок сделок'],['/lists/123/elements?filter=private-search','загрузка справочника маршрутов']]) {
    await assert.rejects(call(path,{authorization:context.authorization}),error=>{
      assert.equal(error.status,422);assert.equal(error.code,'BITRIX_ERROR');assert.equal(error.message.includes(label),true);
      assert.match(error.message,/ACCESS_DENIED_EXTEND/);assert.match(error.message,/прав сотрудника/);
      assert.equal(error.message.includes('private'),false);assert.equal(error.message.includes('123'),false);return true;
    });
  }
});
test('произвольные подробности в коде причины Битрикс24 не отображаются',async()=>{
  const call=createVibeClient({appKey:'vibe_app_test',fetchImpl:async()=>new Response(JSON.stringify({success:false,error:{code:'BITRIX_ERROR',b24Code:'vibe_session_private',cause:'private explanation',message:'private description'}}),{status:422})});
  await assert.rejects(call('/contacts/fields',{authorization:context.authorization}),error=>!error.message.includes('private')&&error.message.includes('загрузка полей контактов'));
});
test('сетевой отказ сообщает этап и безопасную причину, не превращая запись в повтор',async()=>{
  for (const [failure,expected] of [[Object.assign(new Error('private'),{name:'TimeoutError'}),'TIMEOUT'],[Object.assign(new Error('private'),{cause:{code:'ENOTFOUND',message:'private'}}),'DNS'],[Object.assign(new Error('private'),{cause:{code:'CERT_HAS_EXPIRED'}}),'TLS']]) {
    const call=createVibeClient({appKey:'vibe_app_test',fetchImpl:async()=>{throw failure;}});
    await assert.rejects(call('/lists/55/type',{authorization:context.authorization}),error=>error.code==='VIBE_UNAVAILABLE'&&error.message.includes(expected)&&error.message.includes('определение типа инфоблока маршрутов')&&!error.message.includes('private'));
    await assert.rejects(call('/deals/101',{authorization:context.authorization,method:'PATCH',body:{}}),{code:'CRM_WRITE_UNCERTAIN'});
  }
});
test('сохранение обновляет только согласованные поля контакта и сделки и проверяет чтением',async t=>{
  const f=await setup(t),request=await input(f),result=await f.service.save(request,context);
  assert.equal(result.booking.syncState,'synced');assert.equal(result.booking.masterId,'');assert.deepEqual(result.booking.candidateIds,['m1']);
  assert.equal(result.deal.address,'Новый адрес');assert.equal(result.deal.installationDate,'2022-05-10');
  assert.equal(result.deal.windowStart,'09:00');assert.equal(result.deal.comment,request.draft.comment);
  assert.deepEqual(Object.keys(f.writes[0].body).sort(),[f.contactKeys.address,f.contactKeys.apartment,f.contactKeys.installationDate].sort());
  assert.deepEqual(Object.keys(f.writes[1].body).sort(),Object.values(f.dealKeys).filter(key=>key!==f.dealKeys.duration).sort());
  assert.equal(f.writes.some(w=>/products|wialon/i.test(w.path)),false);
  assert.equal(f.writes.some(w=>'stageId' in w.body),false);
  await f.service.save(request,context);assert.equal(f.writes.length,2,'повтор операции не повторяет PATCH');
  const persisted=await readFile(join(f.directory,'planning.json'),'utf8');
  assert.equal(persisted.includes('vibe_session_'),false);assert.equal(persisted.includes('vibe_app_'),false);
});
test('изменение CRM после открытия формы не затирается',async t=>{
  const f=await setup(t),request=await input(f);
  f.contacts.get('201')[f.contactKeys.address]='Адрес изменён другим менеджером';
  await assert.rejects(f.service.save(request,context),{code:'CRM_CHANGED'});assert.equal(f.writes.length,0);
});
test('два одновременных сохранения не занимают последнее окно дважды',async t=>{
  const f=await setup(t),a=await input(f),b=await input(f,'102');
  a.assignedMasterId='m1';b.assignedMasterId='m1';
  const results=await Promise.allSettled([f.service.save(a,context),f.service.save(b,context)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'NO_CAPACITY');
});
test('частичная запись сохраняет резерв; проверка результата не повторяет запись',async t=>{
  const f=await setup(t),request=await input(f);f.setFailure(true);
  await assert.rejects(f.service.save(request,context),{code:'CRM_SYNC_UNCERTAIN'});
  assert.equal((await f.store.read()).bookings[0].syncState,'pending');
  const count=f.writes.length;
  await assert.rejects(f.service.reconcile(request,context),{code:'CRM_RECONCILIATION_REQUIRED'});assert.equal(f.writes.length,count);
  assert.equal((await f.service.bootstrap(context)).pendingOperations[0].operationId,request.operationId);
  assert.equal((await f.service.pending(request.operationId,context)).draft.comment,request.draft.comment);
  await assert.rejects(f.service.pending(request.operationId,{...context,id:'9'}),{code:'OPERATION_NOT_FOUND'});
});
test('потерянный ответ после записи подтверждается чтением без дубликата',async t=>{
  const f=await setup(t),request=await input(f);f.setLostReply(true);
  await assert.rejects(f.service.save(request,context),{code:'CRM_SYNC_UNCERTAIN'});
  const result=await f.service.reconcile(request,context);
  assert.equal(result.booking.syncState,'synced');assert.equal(f.writes.length,2);
});
test('отмена очищает дату и окно сделки, сохраняет контакт, услуги и комментарий',async t=>{
  const f=await setup(t);await f.service.save(await input(f),context);
  const request=await input(f);request.cancel=true;
  const result=await f.service.save(request,context);
  assert.equal(result.booking.status,'cancelled');assert.equal(result.deal.date,'');
  assert.equal(f.writes.length,3);assert.equal(f.writes.at(-1).path,'/deals/101');
  assert.deepEqual(Object.keys(f.writes.at(-1).body).sort(),['date','windowStart','windowEnd'].map(p=>f.dealKeys[p]).sort());
});
test('мастер проверяется по сотруднику CRM, сохраняет направления и доступ ограничен',async t=>{
  const f=await setup(t),state=await f.store.read();
  await assert.rejects(f.service.settings({revision:state.revision,masters:state.masters,groups:state.groups},{...context,isAdmin:false}),{code:'APP_ADMIN_REQUIRED'});
  const result=await f.service.settings({revision:state.revision,masters:[{...state.masters[0],name:'Поддельное имя'}],groups:state.groups},context);
  assert.equal(result.masters[0].name,'Сотрудник Иван');assert.deepEqual(result.masters[0].directions,['81']);assert.equal(f.writes.length,0);
});
test('API защищает запись от другого сайта, не отдаёт токены и приватное хранилище',async t=>{
  const f=await setup(t),server=createServer(createApp({mode:'bitrix',portal:context.portal,dataDir:f.directory,appUrl:'https://test.invalid'},{call:f.call}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const base=`http://127.0.0.1:${server.address().port}`,headers={'x-vibe-authorization':context.authorization};
  const runtime=await fetch(base+'/api/runtime');
  assert.equal(runtime.status,200);assert.equal((await runtime.json()).version,version);
  const bootstrap=await fetch(base+'/api/bootstrap',{headers});assert.equal(bootstrap.status,200);
  assert.equal((await bootstrap.text()).includes('vibe_session_'),false);
  assert.equal((await fetch(base+'/api/settings',{method:'POST',headers:{...headers,'Content-Type':'application/json',Origin:'https://other.invalid'},body:'{}'})).status,403);
  assert.equal((await fetch(base+'/var/planning/planning.json',{headers})).status,404);
});
test('фоновое чтение отвечает до авторизации, результат закрыт до проверки и изолирован по сессии',async t=>{
  const f=await setup(t);let release,authCalls=0,authOptions;
  const gate=new Promise(resolve=>{release=resolve;});
  const server=createServer(createApp({mode:'bitrix',portal:context.portal,dataDir:f.directory,appUrl:'https://test.invalid'},{call:f.call,authenticate:async(req,options)=>{authCalls++;authOptions=options;await gate;return context;}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{release();server.close(resolve);server.closeAllConnections();}));
  const base=`http://127.0.0.1:${server.address().port}`,headers={'x-vibe-authorization':context.authorization,'x-planner-async':'1'};
  const initial=await fetch(base+'/api/bootstrap',{headers,signal:AbortSignal.timeout(2000)});
  assert.equal(initial.status,202);const {jobId}=await initial.json();
  const poll=()=>fetch(base+'/api/read-jobs/'+jobId,{headers});
  assert.equal((await poll()).status,202);
  assert.equal((await (await fetch(base+'/api/bootstrap',{headers})).json()).jobId,jobId);assert.equal(authCalls,1);
  assert.equal((await fetch(base+'/api/read-jobs/'+jobId,{headers:{'x-vibe-authorization':'Bearer vibe_session_other'}})).status,404);
  assert.equal((await fetch(base+'/api/read-jobs/'+jobId)).status,401);
  assert.equal(authOptions.timeoutMs,150000);assert.ok(authOptions.signal instanceof AbortSignal);
  release();
  let result;
  for(let i=0;i<30;i++){result=await poll();if(result.status!==202)break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(result.status,200);const text=await result.text();assert.ok(text.includes('funnelOptions'));assert.equal(text.includes('vibe_session_'),false);assert.equal(authCalls,1);assert.equal(f.writes.length,0);
});
test('фоновое сохранение быстро подтверждает приём, защищено от CSRF и опрос не повторяет PATCH',async t=>{
  const f=await setup(t),request=await input(f);let release;const gate=new Promise(resolve=>{release=resolve;});
  const call=async(path,options)=>{if(path==='/contacts/201'&&options?.method==='PATCH')await gate;return f.call(path,options);};
  const server=createServer(createApp({mode:'bitrix',portal:context.portal,dataDir:f.directory,appUrl:'https://test.invalid'},{call,store:f.store}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{release();server.close(resolve);server.closeAllConnections();}));
  const base=`http://127.0.0.1:${server.address().port}`,headers={'x-vibe-authorization':context.authorization,'X-Planner-Async':'1','Content-Type':'application/json','X-Requested-With':'yuktari-planner',Origin:'https://test.invalid'};
  const post=()=>fetch(base+'/api/bookings',{method:'POST',headers,body:JSON.stringify(request),signal:AbortSignal.timeout(2000)});
  assert.equal((await fetch(base+'/api/bookings',{method:'POST',headers:{...headers,Origin:'https://other.invalid'},body:JSON.stringify(request)})).status,403);
  const accepted=await post();assert.equal(accepted.status,202);const {jobId}=await accepted.json();
  assert.equal((await (await post()).json()).jobId,jobId);
  const poll=()=>fetch(base+'/api/read-jobs/'+jobId,{headers:{'x-vibe-authorization':context.authorization}});
  assert.equal((await poll()).status,202);release();let result;
  for(let i=0;i<60;i++){result=await poll();if(result.status!==202)break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(result.status,200);assert.equal((await result.json()).data.booking.syncState,'synced');
  await poll();assert.equal(f.writes.length,2);
});

test('Пустой адрес заполняется из контакта, точка и дата установки сохраняются в контакт',async t=>{
  const f=await setup(t),contact=f.contacts.get('201');
  Object.assign(contact,{[f.contactKeys.address]:'',UF_CRM_1532084091817:'Минск',UF_CRM_1532084121161:'ул. Тестовая',UF_CRM_1532084137274:'13/3'});
  const deal=await f.crm.getDeal('101',context);
  assert.equal(deal.address,'Минск, ул. Тестовая, 13/3');assert.equal(deal.apartment,'14');
  const req=await input(f);Object.assign(req.draft,{address:deal.address,lat:'53.9',lon:'27.56'});
  await f.service.save(req,context);
  assert.equal(contact[f.contactKeys.address],'Минск, ул. Тестовая, 13к3|53.9;27.56');
  assert.equal(contact[f.contactKeys.installationDate],'2022-05-10');
  assert.equal(contact.UF_CRM_1532084137274,'13/3');
  contact.UF_CRM_1532084137274='99';
  assert.equal((await f.crm.getDeal('101',context)).address,'Минск, ул. Тестовая, 13к3');
});

test('Маршрут и длительность остаются у выезда при изменении CRM до и после записи',async t=>{
  const f=await setup(t),request=await input(f),contact=f.contacts.get('201'),deal=f.deals.get('101');
  contact[f.contactKeys.route]=82;deal[f.dealKeys.duration]=15;
  const result=await f.service.save(request,context);
  assert.equal(contact[f.contactKeys.route],82);assert.equal(deal[f.dealKeys.duration],15);
  contact[f.contactKeys.route]=99;deal[f.dealKeys.duration]=120;
  const reread=await f.service.deal('101',context);
  assert.equal(reread.deal.revision,result.deal.revision);
  const page=await f.service.calendar(request.draft.date,null,context);
  for(const b of [result.booking,reread.booking,page.bookings[0]]){
    assert.equal(b.route,'81');assert.equal(b.duration,60);
  }
});
test('Резерв сохраняется в приложении и не меняет направление контакта',async t=>{
  const f=await setup(t),request=await input(f);request.draft.route='reserve';
  await f.store.transaction(async(s,p)=>{s.masters[0].reserve=true;await p(s);});
  const result=await f.service.save(request,context);
  assert.deepEqual(result.booking.candidateIds,['m1']);
  assert.equal((await f.service.deal('101',context)).booking.route,'reserve');
  assert.equal(f.contacts.get('201')[f.contactKeys.route],81);
});
test('Рабочий день восстанавливает часы действующего графика для каждой выделенной даты',async t=>{
  const f=await setup(t),dates=['2026-12-01','2026-12-02'];
  const edit=async data=>f.service.updateCalendar('m1',{revision:(await f.store.read()).revision,...data},context);
  for(const [i,startDate] of dates.entries())await edit({kind:'pattern',rule:{mode:'5/2',startDate,start:i?'10:00':'08:00',end:'17:00'}});
  await edit({kind:'hours',dates,shift:null});
  const {master}=await edit({kind:'working',dates});
  assert.deepEqual(dates.map(date=>master.exceptions[date].start),['08:00','10:00']);
});

test('Отзыв последнего доступа сохраняется для связанного мастера до явного добавления',async t=>{
  const f=await setup(t),employee={...context,id:'8',isAdmin:false};
  const before=await f.store.read();
  const removed=await f.service.saveAccess({entries:[],revision:before.revision},context);
  assert.deepEqual(removed.entries,[]);
  const reopened=createPlanningService({crm:f.crm,store:createStore(f.directory)});
  assert.equal((await reopened.permissions(employee)).role,'none');
  await assert.rejects(reopened.authorize(employee,'/api/calendar'),{code:'SECTION_FORBIDDEN'});
  assert.deepEqual((await f.store.read()).masters,before.masters);
  const added=await reopened.saveAccess({entries:[{userId:'8',role:'master',sections:['schedule']}],revision:removed.revision},context);
  assert.deepEqual(added.entries[0].sections,['schedule']);
  assert.deepEqual((await reopened.permissions(employee)).sections,['schedule']);
  assert.equal((await reopened.permissions({...employee,isAdmin:true})).role,'admin');
});

test('Изменения выездов, других дней и направлений не блокируют график, конфликт тех же часов блокируется',async t=>{
  const f=await setup(t),initial=await f.store.read(),master=initial.masters[0];
  const edit=payload=>f.service.updateCalendar('m1',{...payload,revision:initial.revision,calendarBase:calendarBase(master,payload)},context);
  await f.store.transaction(async(s,p)=>{s.wialonSnapshotAt=123;await p(s);});
  const dates=['2026-12-16'];
  await edit({kind:'hours',dates,shift:null});
  await edit({kind:'routes',dates,routes:['81']});
  await edit({kind:'hours',dates:['2026-12-17'],shift:null});
  await assert.rejects(edit({kind:'hours',dates,shift:{start:'08:00',end:'17:00'}}),{code:'STATE_CHANGED'});
  await assert.rejects(edit({kind:'routes',dates,routes:['82']}),{code:'STATE_CHANGED'});
  assert.deepEqual((await f.store.read()).masters[0].routeOverrides[dates[0]],['81']);
});

test('календарь обрабатывает лишний курсор и дочитывает пропуски с проверкой доступа',async()=>{
 const f=fixture();
 for(const kind of ['full','missing','partial','denied']){
   const reads=[];
   const crm=createCrm(async(path,options)=>{
     if(/^\/deals\/\d+$/.test(path)){
       reads.push(path);
       if(kind==='denied')throw new AppError(403,'ACCESS_DENIED','Нет доступа');
     }
     const response=await f.call(path,options);
     if(path.startsWith('/deals?')){
       response.meta=kind==='partial'?{warnings:[{code:'PARTIAL'}]}:{hasMore:true};
       if(kind!=='full')response.data.pop();
     }
     return response;
   });
   const page=await crm.getDealsByIds(['101','102'],context);
   assert.equal(page.unavailable,kind==='denied'?1:0);
   assert.deepEqual(page.deals.map(d=>d.id),kind==='denied'?['101']:['101','102']);
   assert.equal(reads.length,kind==='full'?0:kind==='partial'?2:1);
 }
});
for(const stageSemanticId of ['S','F'])test('Назначение в закрытой сделке сохраняет этап '+stageSemanticId,async t=>{
  const f=await setup(t);
  const deal=f.deals.get('101');
  Object.assign(deal,{stageSemanticId,stageId:'C6:CUSTOM_FINAL',categoryId:'6'});
  const req={...await input(f),assignedMasterId:'m1'};
  await f.service.save(req,context);
  assert.equal(f.writes[1].body.ufCrm1553179535,'8');
  assert.ok(!Object.hasOwn(f.writes[1].body,'stageId'));
  assert.equal(deal.stageId,'C6:CUSTOM_FINAL');
});

for(const funnel of ['0','6','8','10'])test('назначение из формы по ID этапа воронки '+funnel,async t=>{
 const f=await setup(t);
 f.deals.get('101').categoryId=funnel;
 const req={...await input(f),assignedMasterId:'m1'};
 await f.service.save(req,context);
 assert.equal(f.writes[1].body.stageId,(funnel==='0'?'':'C'+funnel+':')+'UC_TEST');
 assert.equal(f.writes[1].body.ufCrm1553179535,'8');
 await f.service.save(req,context);
 assert.equal(f.writes.length,2);
});
test('нет единственного этапа — нет записи в CRM и бронирования',async t=>{
 const f=await setup(t);
 const crm=createCrm(async(path,opt)=>{
   const response=await f.call(path,opt);
   if(path.startsWith('/statuses?'))response.data.push({...response.data[0],statusId:'UC_SECOND'});
   return response;
 });
 const service=createPlanningService({crm,store:f.store});
 await assert.rejects(service.save({...await input(f),assignedMasterId:'m1'},context),{code:'STAGE_NOT_UNIQUE'});
 assert.equal(f.writes.length,0);
 assert.equal((await f.store.read()).bookings.length,0);
});
test('раздельный резерв сохраняется при настройке мастера',async t=>{
 const f=await setup(t),state=await f.store.read();
 await f.service.settings({revision:state.revision,masters:[{...state.masters[0],reserveGroups:['6']}]},context);
 assert.deepEqual((await f.store.read()).masters[0].reserveGroups,['6']);
});

test('мастер в поле-списке записывается по ID варианта, неоднозначное ФИО отклоняется',async()=>{
 const f=fixture(),meta=await f.crm.metadata(context),master=f.masters[0];
 meta.masterField={key:'ufCrm1553179535',type:'enumeration',multiple:true,items:[{ID:'22',VALUE:master.name}]};
 const result=await f.crm.assignment({funnel:'6'},master,meta,context);
 assert.deepEqual(result.fields,{ufCrm1553179535:['22'],stageId:'C6:UC_TEST'});
 meta.masterField.items.push({ID:'33',VALUE:master.name});
 await assert.rejects(f.crm.assignment({funnel:'6'},master,meta,context),{code:'MASTER_OPTION_MISSING'});
});
test('отказ CRM не назначает мастера в маршрутном листе',async t=>{
 const f=await setup(t),saved=await f.service.save(await input(f),context);
 f.setFailure(true);
 await assert.rejects(f.service.assignMaster(saved.booking.id,{masterId:'m1',revision:saved.revision},context));
 assert.deepEqual((await f.store.read()).bookings[0].masterIds,[]);
});

test('ссылка контакта в карточке и маршрутном листе использует ID контакта и домен портала',async t=>{
 const f=await setup(t);
 const deal=await f.crm.getDeal('101',context);
 assert.equal(deal.contactUrl,'https://example.bitrix24.by/crm/contact/details/201/');
 const page=await f.crm.getDealsByIds(['101'],context);
 assert.equal(page.deals[0].contactUrl,deal.contactUrl);
});

test('снятие в форме оставляет один комментарий в сделке при повторном подтверждении',async t=>{
 const f=await setup(t);
 await f.service.save({...await input(f),assignedMasterId:'m1'},context);
 const request={...await input(f),assignedMasterId:''};
 await f.service.save(request,context);
 await f.service.save(request,context);
 assert.equal(f.deals.get('101')[f.dealKeys.comment],'Позвонить перед приездом');
 assert.deepEqual(f.writes.filter(w=>w.path==='/timelines').map(w=>w.body),[
  {entityType:'deal',entityId:101,comment:'Мастер '+f.masters[0].name+' снят с заявки'}
 ]);
});
test('потеря ответа таймлайна не отменяет снятие и не дублирует комментарий',async t=>{
 const f=await setup(t);
 const saved=await f.service.save({...await input(f),assignedMasterId:'m1'},context);
 const api=f.crm.api;
 f.crm.api=async(...args)=>{await api(...args);throw new Error('timeout');};
 const remove=revision=>f.service.assignMaster(saved.booking.id,{masterId:'',revision},context);
 const result=await remove(saved.revision);
 assert.ok(result.booking.removalWarning);
 assert.equal(result.booking.masterId,'');
 await remove(result.revision);
 assert.equal(f.writes.filter(w=>w.path==='/timelines').length,1);
});

test('назначение проверяет Wialon один раз перед записью и не перезаписывает чужой выбор',async t=>{
 const f=await setup(t),saved=await f.service.save(await input(f),context);
 let checks=0;
 const wialon={
   enabled:true,
   pull(){assert.fail('Повторное чтение Wialon до проверки не требуется');},
   async refreshState(){checks++;},
   capture(){},invalidate(){},kick(){}
 };
 const service=createPlanningService({crm:f.crm,store:f.store,wialon});
 const request={masterId:'m1',expectedMasterId:'',revision:saved.revision};
 const result=await service.assignMaster(saved.booking.id,request,context);
 assert.equal(checks,1);
 assert.equal(result.booking.masterId,'m1');
 await assert.rejects(service.assignMaster(saved.booking.id,{...request,masterId:'',revision:result.revision},context),{code:'STATE_CHANGED'});
 assert.equal((await f.store.read()).bookings[0].masterId,'m1');
});

test('если Wialon назначил мастера во время сохранения, CRM не перезаписывается',async t=>{
 const f=await setup(t),saved=await f.service.save(await input(f),context);
 const wialon={enabled:true,async refreshState(state,persist){
   Object.assign(state.bookings[0],{masterId:'m1',masterIds:['m1'],assignmentSource:'wialon'});
   await persist(state);
 }};
 const service=createPlanningService({crm:f.crm,store:f.store,wialon});
 const writes=f.writes.length;
 await assert.rejects(service.assignMaster(saved.booking.id,{masterId:'',revision:saved.revision},context),{code:'STATE_CHANGED'});
 assert.equal(f.writes.length,writes);
 assert.equal((await f.store.read()).bookings[0].assignmentSource,'wialon');
});

test('лист 20 выездов читает сделки и контакты двумя запросами, без ожидания Wialon и товаров',async t=>{
 const f=await setup(t),draft=(await input(f)).draft,paths=[];
 for(let i=0;i<20;i++){
   const id=String(i+101),contactId=String(i+201);
   f.deals.set(id,{...f.deals.get('101'),id,contactId});
   f.contacts.set(contactId,{...f.contacts.get('201'),id:contactId});
 }
 await f.store.transaction(async(s,p)=>{s.bookings=[...f.deals.keys()].map(id=>({...draft,id:'b'+id,dealId:id,actualStart:'09:00',masterIds:[],status:'planned'}));await p(s);});
 const crm=createCrm(async(path,options)=>{paths.push(path);return f.call(path,options);});
 await crm.metadata(context);paths.length=0;
 const service=createPlanningService({crm,store:f.store,wialon:{enabled:false,pull(){assert.fail('Лист не ждёт Wialon');},kick(){}}});
 const page=await service.calendar('2026-11-25',null,context,{summary:true});
 assert.equal(page.bookings.length,20);
 assert.deepEqual(paths.map(p=>p.split('?')[0]),['/deals','/contacts']);
 assert.ok(page.deals.every(d=>d.productsPending && d.address && d.phone));
});
test('быстрый лист перепроверяет пропущенный контакт и скрывает недоступную запись',async()=>{
 const f=fixture(),crm=createCrm(async(path,opts)=>{
   if(path==='/contacts/202')throw new AppError(403,'ACCESS_DENIED','Нет доступа');
   const result=await f.call(path,opts);
   if(path.startsWith('/contacts?'))result.data.pop();
   return result;
 });
 const result=await crm.getDealsByIds(['101','102'],context,{includeProducts:false});
 assert.deepEqual(result.deals.map(d=>d.id),['101']);
 assert.equal(result.unavailable,1);
});
test('лист отдаёт строки до услуг, изолирует сессии и обновляет услуги по кнопке',async t=>{
 const f=await setup(t);await f.service.save(await input(f),context);
 let products=0;
 const call=async(path,opt)=>{if(path.endsWith('/products'))products++;return f.call(path,opt);};
 const server=createServer(createApp({mode:'bitrix',portal:context.portal,dataDir:f.directory,appUrl:'https://test.invalid'},{call,store:f.store}));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const base='http://127.0.0.1:'+server.address().port+'/api/';
 const headers={'x-vibe-authorization':context.authorization,'x-planner-async':'1'};
 async function load(path,opts=headers){
   for(let i=0;i<100;i++){
     const response=await fetch(base+path,{headers:opts});
     const payload=await response.json();
     if(response.status!==202){assert.equal(response.status,200,JSON.stringify(payload.error));return payload.data;}
     path='read-jobs/'+payload.jobId;
     await new Promise(resolve=>setTimeout(resolve,5));
   }
   assert.fail('Истекло ожидание результата');
 }
 const path='calendar?date=2026-11-25&view=sheet';
 const first=await load(path);
 assert.equal(first.bookings.length,1);assert.equal(products,0);
 const job='read-jobs/'+first.productsJob;
 const other={...headers,'x-vibe-authorization':'Bearer vibe_session_different'};
 assert.equal((await fetch(base+job,{headers:other})).status,404);
 assert.equal((await load(job))[0].products.length,2);
 assert.equal((await load(path)).deals[0].products.length,2);
 assert.equal(products,1);
 assert.ok((await load(path,other)).productsJob);
 const refresh=await load(path+'&refresh=1');
 await load('read-jobs/'+refresh.productsJob);assert.equal(products,2);
 assert.equal((await load(path.replace('sheet','map'))).productsJob,undefined);
});

test('кладовщик видит только назначенные выезды за период с услугами без цен',async t=>{
  const f=await setup(t),actor={...context,id:'33',isAdmin:false};
  const get=()=>f.service.warehouse('2026-11-25','2026-11-26',null,actor);
  await assert.rejects(get(),{code:'SECTION_FORBIDDEN'});
  await f.service.saveAccess({revision:(await f.store.read()).revision,entries:[
    {userId:'33',role:'storekeeper',sections:['warehouse']}
  ]},context);
  const info=await f.service.bootstrap(actor);
  assert.equal(info.appAccess.role,'storekeeper');
  assert.deepEqual(info.appAccess.sections,['warehouse']);
  assert.deepEqual(info.state.masters,[]);
  await f.service.authorize(actor,'/api/warehouse');
  await assert.rejects(f.service.authorize(actor,'/api/calendar'),{code:'SECTION_FORBIDDEN'});
  await assert.rejects(f.service.warehouse('2026-11-26','2026-11-25',null,actor));
  await f.store.transaction(async(state,persist)=>{
    const row={id:'a',dealId:'101',services:[{name:'Услуга 1',quantity:2,price:35}],address:'Адрес',masterIds:['m1'],date:'2026-11-25',actualStart:'09:30',status:'planned',syncState:'synced'};
    state.bookings=[row,{...row,id:'b',dealId:'102',date:'2026-11-26'},
      {...row,id:'c',masterIds:[]},{...row,id:'d',status:'cancelled'},
      {...row,id:'e',date:'2026-11-27'},{...row,id:'f',awaitingExport:true}];
    await persist(state);
  });
  f.crm.getDealsByIds=()=>assert.fail('Запрос к CRM из вкладки кладовщика');
  const result=await get();
  assert.deepEqual(result.rows.map(row=>row.date),['2026-11-25','2026-11-26']);
  const [first]=result.rows;
  assert.equal(first.master,f.masters[0].name);
  assert.equal(first.time,'09:30');
  assert.deepEqual(first.services[0],{name:'Услуга 1',quantity:2});
  assert.ok(first.address);
  assert.ok(!('phone' in first));
});

test('для кладовщика можно изменить набор разделов независимо от списка мастеров',async t=>{
  const f=await setup(t),actor={...context,id:'33',isAdmin:false};
  for(const sections of [['warehouse','schedule'],['booking']]){
    const list=await f.service.accessList(context);
    await f.service.saveAccess({revision:list.revision,entries:[...list.entries.filter(e=>e.userId!=='33'),{userId:'33',role:'storekeeper',sections}]},context);
    const saved=(await f.service.accessList(context)).entries.find(e=>e.userId==='33');
    assert.equal(saved.role,'storekeeper');
    assert.deepEqual(new Set(saved.sections),new Set(sections));
    assert.deepEqual(new Set((await f.service.permissions(actor)).sections),new Set(sections));
  }
  await assert.rejects(f.service.authorize(actor,'/api/warehouse'),{code:'SECTION_FORBIDDEN'});
  await assert.rejects(f.service.authorize(actor,'/api/access'),{code:'APP_ADMIN_REQUIRED'});
  assert.equal((await f.store.read()).masters.length,1);
});

test('услуги для склада сохраняются при записи и дополняются при обычной загрузке листа',async t=>{
  const f=await setup(t);
  await f.service.save({...await input(f),assignedMasterId:'m1'},context);
  const read=async()=> (await f.service.warehouse('2026-11-25','2026-11-25',null,context)).rows[0];
  const row=await read();
  assert.equal(row.address,'Новый адрес');
  assert.deepEqual(row.services[0],{name:'Услуга 1',quantity:2});
  await f.store.transaction(async(state,persist)=>{delete state.bookings[0].services;await persist(state);});
  assert.equal((await read()).productsUnavailable,true);
  const page=await f.service.calendar('2026-11-25',null,context,{summary:true,refresh:true});
  await page.rememberServices(await f.crm.calendarProducts(page.deals,context));
  assert.deepEqual((await read()).services,row.services);
});

test('район берётся только из контакта, обновляется в листе и на складе без записи поля в CRM',async t=>{
  const f=await setup(t),contact=f.contacts.get('201'),key=f.contactKeys.district;
  assert.equal(key,'ufCrm1532084027023');
  contact[key]=' Борисовский   район ';
  const draft=await input(f);
  draft.draft.district='Район из формы';
  const saved=await f.service.save({...draft,assignedMasterId:'m1'},context);
  assert.equal(saved.booking.district,'Борисовский район');
  assert.equal(contact[key],' Борисовский   район ');
  const warehouse=async()=> (await f.service.warehouse('2026-11-25','2026-11-25',null,context)).rows[0];
  const row=await warehouse();
  assert.equal(row.district,'Борисовский район');
  assert.equal(row.comment,draft.draft.comment);
  assert.equal(row.funnel,'0');
  assert.equal(row.funnelName,saved.deal.funnelName);
  assert.deepEqual((await f.service.calendar('2026-11-26',null,context)).districts,['Борисовский район']);
  for(const name of ['Логойский','']){
    contact[key]=name;
    const sheet=await f.service.calendar('2026-11-25',null,context,{summary:true});
    assert.equal(sheet.bookings[0].district,name);
    assert.deepEqual(sheet.districts,name?[name]:[]);
    assert.equal((await warehouse()).district,name);
  }
});

test('район из поля-списка доступен только для чтения и отображается названием',async t=>{
  const f=await setup(t),key=f.contactKeys.district;
  f.contacts.get('201')[key]=55;
  const crm=createCrm(async(path,options)=>{
    const response=await f.call(path,options);
    if(path==='/contacts/fields')response.data.fields[key]={isReadOnly:true,items:[{ID:'55',VALUE:'Минский район'}]};
    return response;
  });
  assert.equal((await crm.getDeal('101',context)).district,'Минский район');
});

test('склад фильтрует одновременно по нескольким мастерам и воронкам, включая нулевую',()=>{
  const bookings=['0','6','8'].map((funnel,i)=>({date:'2026-11-25',funnel,masterIds:['m'+i],comment:'Комментарий '+i}));
  const rows=warehouseRows(bookings,[],null,'2026-11-25','2026-11-25');
  assert.equal(filterWarehouse(rows,[],[]).length,3);
  assert.deepEqual(filterWarehouse(rows,['m0','m1'],['0','8']).map(r=>r.comment),['Комментарий 0']);
  assert.equal(filterWarehouse(rows,[],['6','8']).length,2);
  assert.equal(filterWarehouse(rows,['m1'],['0']).length,0);
});
