import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { createWialonClient, WialonError } from '../src/wialon/client.js';
import { readWialonConfig } from '../src/wialon/config.js';
import { createWialonIntegration } from '../src/wialon/integration.js';
import { COMPATIBILITY_FIELD, mergeCompatibility, coordinates, unixTime, candidates, remoteAssignment, remoteReservations, orderPayload,orderMatches,orderDifferences } from '../src/wialon/model.js';
import { createStore } from '../src/bitrix/store.js';
import { createPlanningService } from '../src/bitrix/service.js';
import { assignmentError, conflicts, findSlot } from '../public/js/planner.js';
import { fixture, context } from './fixtures/crm.mjs';

const config={...readWialonConfig({}),enabled:true,token:'fake-token',resourceId:'12345'};
const master=(id,unit)=>({id,name:'Тестовый мастер '+id,bitrixUserId:String(unit),active:true,wialon:String(unit),reserve:true,directions:['81'],funnels:['0','6','8','10'],week:{3:{start:'09:00',end:'18:00'}},exceptions:{},routeOverrides:{}});
const booking=(id='b1')=>({id,dealId:'101',funnel:'0',date:'2026-11-25',actualStart:'09:00',position:'09:00',windowStart:'09:00',windowEnd:'12:00',duration:30,address:'Тестовый адрес',apartment:'5',comment:'Позвонить',installationDate:'',route:'81',masterIds:[],masterId:'',status:'planned',syncState:'synced'});
const deal={id:'101',funnel:'0',client:'Тестовый клиент',phone:'Тестовый телефон',addressValue:'Тестовый адрес|53.9;27.5',products:[{name:'Тестовая услуга',quantity:2}]};
async function setup(t){
  const dir=await mkdtemp(join(tmpdir(),'yuktari-wialon-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=createStore(dir),remote=[],units=[{id:101,nm:'Объект А',pflds:{}},{id:102,nm:'Объект Б',pflds:{7:{n:COMPATIBILITY_FIELD,v:JSON.stringify({other:'keep',unitRequirements:{values:['existing']}})}}}],calls=[];
  let nextOrderId=1;
  const client={
    async orders(){calls.push('orders');return structuredClone(remote);},async units(){return structuredClone(units);},async events(){return true;},
    async importOrder(resourceId,payload){calls.push('import');const id=nextOrderId++;remote.push({...structuredClone(payload),id,uid:1000+id,s:0});},
    async call(method,input){calls.push(method);
      if(method==='item/update_profile_field')units.find(u=>u.id===input.itemId).pflds={1:{n:input.n,v:input.v}};
      else if(method==='order/route_update'){
        const [order]=input.orders;
        if(order.callMode==='delete'){
          const route=remote.filter(o=>o.p?.r?.id===input.routeId);
          assert.equal(input.callMode,route.length>1?'update':'delete');
          const target=route.find(o=>o.id===order.id && o.uid===order.uid);
          assert.ok(target);
          remote.splice(remote.indexOf(target),1);
          return;
        }
        assert.deepEqual(input.fu,[order.u]);
        assert.equal(input.callMode,'create');
        assert.equal(order.p.r.id,input.routeId);
        assert.equal(order.p.r.i,0);
        const id=order.id || nextOrderId++;
        const row={...structuredClone(order),id,uid:order.uid || 1000+id,s:1};
        if(order.callMode==='create')remote.push(row);
        else remote[remote.findIndex(o=>o.id===id)]=row;
      }
      else if(method==='order/update'){
        const index=remote.findIndex(o=>o.id===input.id);
        if(input.callMode==='delete')remote.splice(index,1);else remote[index]={...remote[index],...structuredClone(input)};
      }else throw new Error('Unexpected method');
    },
  };
  const integration=createWialonIntegration({config,store,portal:'test.invalid',client,autoStart:false});t.after(()=>integration.stop());
  await store.transaction(async(s,p)=>{s.masters=[master('m1',101),master('m2',102)];s.bookings=[booking()];integration.capture(s,s.bookings[0],deal);await p(s);});
  return {store,remote,units,calls,client,integration};
}
test('Wialon: HTTPS-конфигурация, координаты и часовой пояс без зависимости от хоста',()=>{
  assert.throws(()=>readWialonConfig({WIALON_API_URL:'http://test.invalid'}));
  assert.throws(()=>readWialonConfig({WIALON_IMPORT_URL:'https://test.invalid/?token=secret'}));
  assert.throws(()=>readWialonConfig({WIALON_RESOURCE_ID:'abc'}));
  assert.deepEqual(coordinates('Минск|53.9;27.5'),{y:53.9,x:27.5});
  for(const s of ['Минск','Минск|0;0','Минск|91;28','Минск|;'])assert.equal(coordinates(s),null);
  assert.equal(unixTime('2026-11-25','09:00'),Date.parse('2026-11-25T06:00:00Z')/1000);
});
test('Wialon: требования дополняются без удаления чужих меток и свойств',()=>{
  const raw=JSON.stringify({other:{x:1},unitRequirements:{mode:'keep',values:['existing','ours']}});
  const next=JSON.parse(mergeCompatibility(raw,'new',true));assert.deepEqual(next,{other:{x:1},unitRequirements:{mode:'keep',values:['existing','ours','new']}});
  assert.deepEqual(JSON.parse(mergeCompatibility(JSON.stringify(next),'ours',false)).unitRequirements.values,['existing','new']);
  for(const value of ['not json','[]','{"unitRequirements":{"values":"x"}}','{"unitRequirements":[]}'])assert.throws(()=>mergeCompatibility(value,'ours',true),{code:'WIALON_PROFILE_INVALID'});
});
test('Wialon: дата установки с явными разделителями комментария, пустое поле пропускается',()=>{
  for(const installationDate of ['2022-05-10','2024-02-29']){
    const payload=orderPayload({...booking(),installationDate},deal,'test','12345');
    assert.equal(payload.p.d,`Позвонить | Дата установки: ${installationDate} | Тестовая услуга × 2`);
  }
  for(const installationDate of ['',null,undefined,'   ']){
    const payload=orderPayload({...booking(),installationDate},deal,'test','12345');
    assert.equal(payload.p.d,'Позвонить | Тестовая услуга × 2');
  }
});
test('Wialon: ручное сохранение даты установки обновляет комментарий той же заявки без нового импорта',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{s.bookings[0].installationDate='2022-05-10';f.integration.capture(s,s.bookings[0],deal);await p(s);});
  await f.integration.flush();assert.equal(f.remote.length,1);assert.equal(f.remote[0].p.d,'Позвонить | Дата установки: 2022-05-10 | Тестовая услуга × 2');
  assert.equal((await f.store.read()).bookings[0].wialon.status,'sent');assert.equal(f.calls.filter(call=>call==='import').length,1);
});
test('Wialon: однострочный комментарий не склеивает части, пропускает пустые и сохраняет все услуги',()=>{
  const payload=orderPayload({...booking(),comment:'  Позвонить\r\nперед\t приездом  ',installationDate:' 2014-05-10 '},
    {...deal,products:[{name:'Первая\nуслуга',quantity:2},{name:'Вторая услуга',quantity:1}]},'yuktari_test','12345');
  assert.equal(payload.p.d,'Позвонить перед приездом | Дата установки: 2014-05-10 | Первая услуга × 2; Вторая услуга × 1');
  assert.equal(orderPayload({...booking(),comment:' \n ',installationDate:''},{...deal,products:[]},'yuktari_test','12345').p.d,'');
});
test('Wialon: сверка допускает округление координат и формат переноса строк, но сохраняет реальные конфликты',()=>{
  const payload=orderPayload(booking(),deal,'yuktari_test','12345'),order=structuredClone(payload);
  order.x+=3e-10;order.y-=4e-10;order.p.d=order.p.d.replaceAll('\n','\r\n')+'\r\n';order.tf=String(order.tf);order.p.ut=String(order.p.ut);
  assert.equal(orderMatches(order,payload),true);
  for(const [field,change] of [
    ['x',o=>o.x+=0.0001],['y',o=>o.y=null],['tf',o=>o.tf=Number(o.tf)+60],['tt',o=>o.tt=Number(o.tt)+60],
    ['p.ut',o=>o.p.ut=3600],['p.a',o=>o.p.a='Другой адрес'],['p.n',o=>o.p.n='Другой клиент'],['p.p',o=>o.p.p='Другой телефон'],['p.d',o=>o.p.d='Другие услуги'],
    ['p.cid',o=>o.p.cid+=' '],['cmp',o=>o.cmp={}],['cmp',o=>o.cmp.unitRequirements.values={}],
  ]){const changed=structuredClone(order);change(changed);assert.deepEqual(orderDifferences(changed,payload),[field],field);}
  assert.deepEqual(orderDifferences(order,null),['payload']);
});
test('Wialon: ложный конфликт округления снимается чтением без изменения заявки и повторного импорта',async t=>{
  const f=await setup(t);await f.integration.flush();
  f.remote[0].x+=3e-10;f.remote[0].y-=4e-10;
  await f.store.transaction(async(s,p)=>{Object.assign(s.wialonJobs[0],{status:'conflict',code:'WIALON_ORDER_CHANGED',message:'Старая ошибка'});await p(s);});
  const writes=f.calls.filter(c=>c!=='orders').length;await f.integration.pull();
  const state=await f.store.read();assert.equal(state.bookings[0].wialon.status,'sent');assert.equal(f.remote.length,1);assert.equal(f.calls.filter(c=>c!=='orders').length,writes);
});
test('Wialon: реальное расхождение называет только поля, без значений клиента',async t=>{
  const f=await setup(t);await f.integration.flush();f.remote[0].p.a='PRIVATE_ADDRESS';f.remote[0].tt+=60;
  await f.integration.pull();const state=await f.store.read();
  assert.match(state.bookings[0].wialon.message,/конец окна, адрес/);assert.ok(!state.bookings[0].wialon.message.includes('PRIVATE_ADDRESS'));assert.equal(state.wialonJobs[0].status,'conflict');
});
test('Wialon: изменение геоточки не блокирует корректное назначение и резерв, предупреждение скрыто',async t=>{
  const f=await setup(t);await f.integration.flush();
  f.remote[0].x+=0.01;f.remote[0].y-=0.02;
  Object.assign(f.remote[0],{u:101,s:1,p:{...f.remote[0].p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});
  await f.store.transaction(async(s,p)=>{Object.assign(s.wialonJobs[0],{status:'conflict',code:'WIALON_ORDER_CHANGED',message:'В Wialon отличаются поля: долгота, широта.'});await p(s);});
  const writes=f.calls.filter(c=>c!=='orders').length;await f.integration.pull();
  let state=await f.store.read();assert.deepEqual(state.bookings[0].masterIds,['m1']);assert.equal(state.bookings[0].actualStart,'09:00');assert.equal(state.bookings[0].wialon.warning,'');assert.notEqual(state.bookings[0].wialon.code,'WIALON_ORDER_CHANGED');
  assert.ok(assignmentError('m1',booking('b2'),state));assert.equal(f.calls.filter(c=>c!=='orders').length,writes);
  await f.integration.flush();state=await f.store.read();assert.equal(state.bookings[0].wialon.status,'sent');assert.ok(!f.calls.includes('order/update'));assert.equal(f.remote[0].x,state.wialonJobs[0].payload.x+0.01);
  await f.integration.pull();state=await f.store.read();assert.equal(state.audit.filter(a=>a.action==='booking.wialon-assigned').length,1); // No repeated assignment on every read.
  f.remote[0].x=state.wialonJobs[0].payload.x;f.remote[0].y=state.wialonJobs[0].payload.y;await f.integration.pull();assert.equal((await f.store.read()).bookings[0].wialon.warning,'');
});
test('Wialon: назначение из маршрута принимается при расхождении полей и ограничений',async t=>{
  for(const reason of ['funnel','time','duration','requirements']){
    const f=await setup(t);await f.integration.flush();f.remote[0].x+=0.01;
    Object.assign(f.remote[0],{u:101,s:1,p:{...f.remote[0].p,r:{id:5,vt:unixTime('2026-11-25',reason==='time'?'08:00':'09:00')}}});
    if(reason==='funnel')await f.store.transaction(async(s,p)=>{s.masters[0].funnels=['6'];await p(s);});
    if(reason==='duration')f.remote[0].p.ut=3600;
    if(reason==='requirements')f.remote[0].cmp={};
    await f.integration.pull();const state=await f.store.read();assert.deepEqual(state.bookings[0].masterIds,['m1'],reason);assert.equal(state.bookings[0].crmAssignmentPending,true);assert.equal(state.bookings[0].wialon.warning,'');assert.ok(state.reservations.length>0);
  }
});
test('Wialon: импорт передаёт поля, длительность в секундах и ограничения обоим объектам; повтор не создаёт дубликат',async t=>{
  const f=await setup(t);await f.integration.flush();
  assert.equal(f.remote.length,1);const o=f.remote[0];assert.equal(o.p.ut,1800);assert.equal(o.p.a,'Тестовый адрес, кв. / офис 5');assert.match(o.p.d,/Тестовая услуга × 2/);assert.equal(o.tf,unixTime('2026-11-25','09:00'));assert.equal(o.u,0);
  assert.deepEqual(o.cmp.unitRequirements.values,[o.p.cid]);
  for(const u of f.units)assert.ok(JSON.parse(Object.values(u.pflds)[0].v).unitRequirements.values.includes(o.p.cid));
  assert.ok(JSON.parse(Object.values(f.units[1].pflds)[0].v).unitRequirements.values.includes('existing'));
  assert.equal((await f.store.read()).bookings[0].wialon.status,'sent');await f.integration.flush();assert.equal(f.calls.filter(v=>v==='import').length,1);
});
test('Wialon: в требования заявки физлица попадает только объект разрешённой воронки, юрлица исключены',async t=>{
  const f=await setup(t);
  await f.store.transaction(async(s,p)=>{s.masters[0].funnels=['6'];s.masters[1].funnels=['0'];await p(s);});
  await f.integration.flush();assert.equal(f.remote.length,1);
  const label=f.remote[0].p.cid;
  assert.equal(Object.values(f.units[0].pflds).some(field=>JSON.parse(field.v).unitRequirements.values.includes(label)),false);
  assert.ok(Object.values(f.units[1].pflds).some(field=>JSON.parse(field.v).unitRequirements.values.includes(label)));
  Object.assign(f.remote[0],{u:101,s:1,p:{...f.remote[0].p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});
  await f.integration.pull();const saved=await f.store.read();assert.deepEqual(saved.bookings[0].masterIds,['m1']);assert.equal(saved.bookings[0].crmAssignmentPending,true);assert.equal(saved.reservations.length,1);
});
test('Wialon: после обновления политики старые метки пересчитываются без повторного импорта',async t=>{
  const f=await setup(t);await f.integration.flush();const label=f.remote[0].p.cid;
  await f.store.transaction(async(s,p)=>{s.masters[0].funnels=['6'];delete s.wialonSelectionPolicy;await p(s);});
  await f.integration.flush();assert.equal(f.remote.length,1);
  assert.equal(Object.values(f.units[0].pflds).some(field=>JSON.parse(field.v).unitRequirements.values.includes(label)),false);
  assert.ok(Object.values(f.units[1].pflds).some(field=>JSON.parse(field.v).unitRequirements.values.includes(label)));
});
test('Wialon: старый выезд получает воронку при чтении CRM, требования восстанавливаются без переноса и нового импорта',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{delete s.bookings[0].funnel;delete s.wialonSelectionPolicy;await p(s);});
  await f.integration.flush();assert.equal((await f.store.read()).wialonJobs[0].code,'WIALON_NO_CANDIDATES');
  const crm=fixture(),service=createPlanningService({crm:crm.crm,store:f.store,wialon:f.integration});
  await service.deal('101',context);await f.integration.flush();
  const state=await f.store.read();assert.equal(state.bookings[0].funnel,'0');assert.equal(state.bookings[0].date,'2026-11-25');assert.deepEqual(state.bookings[0].masterIds,[]);assert.equal(f.remote.length,1);
});
test('Wialon: потеря ответа после создания восстанавливает связь чтением без повторного импорта',async t=>{
  const f=await setup(t),original=f.client.importOrder;
  f.client.importOrder=async(...args)=>{await original(...args);throw new WialonError('WIALON_IMPORT_UNCERTAIN','Нет ответа');};
  await f.integration.flush();assert.equal((await f.store.read()).bookings[0].wialon.status,'uncertain');
  await f.integration.pull();await f.integration.flush();assert.equal(f.remote.length,1);assert.equal(f.calls.filter(v=>v==='import').length,1);assert.equal((await f.store.read()).bookings[0].wialon.status,'sent');
});
test('Wialon: явное изменение отправляется в ту же заявку даже после фонового чтения старой версии',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{s.bookings[0].comment='Новый комментарий';f.integration.capture(s,s.bookings[0],deal);await p(s);});
  await f.integration.pull();assert.equal((await f.store.read()).wialonJobs[0].status,'queued');await f.integration.flush();
  assert.equal(f.remote.length,1);assert.match(f.remote[0].p.d,/Новый комментарий/);assert.equal(f.calls.filter(v=>v==='import').length,1);
});
test('Wialon: потерянный ответ обновления подтверждается без изменения назначения',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{s.bookings[0].comment='Изменено';f.integration.capture(s,s.bookings[0],deal);await p(s);});
  const call=f.client.call;f.client.call=async(...args)=>{await call(...args);if(args[0]==='order/update')throw new WialonError('WIALON_UNAVAILABLE','Нет ответа');};
  await f.integration.flush();assert.equal((await f.store.read()).bookings[0].wialon.status,'uncertain');await f.integration.pull();assert.equal((await f.store.read()).bookings[0].wialon.status,'sent');assert.equal(f.remote.length,1);
});
test('Wialon: неизвестный результат импорта не повторяется после перезапуска, редактирования и повторной проверки',async t=>{
  const f=await setup(t);f.client.importOrder=async()=>{f.calls.push('import');throw new WialonError('WIALON_IMPORT_UNCERTAIN','Нет ответа');};
  await f.integration.flush();f.integration.stop();
  const next=createWialonIntegration({config,store:f.store,portal:'test.invalid',client:f.client,autoStart:false});t.after(()=>next.stop());
  await f.store.transaction(async(s,p)=>{s.bookings[0].comment='Изменено';next.capture(s,s.bookings[0],deal);await p(s);});
  await next.flush();await next.flush();assert.equal(f.calls.filter(v=>v==='import').length,1);assert.equal((await f.store.read()).bookings[0].wialon.status,'uncertain');
  await assert.rejects(next.retry('b1'),{code:'WIALON_RETRY_DENIED'});
});
test('отклонённая заявка с оставшимся объектом освобождает 09:00 для другой сделки в том же снимке',async t=>{
  const f=await setup(t);
  await f.integration.flush();
  const first=f.remote[0],visit=unixTime('2026-11-25','09:00');
  Object.assign(first,{s:1,u:101,p:{...first.p,r:{id:5,vt:visit}}});
  await f.integration.pull();
  assert.equal((await f.store.read()).bookings[0].masterId,'m1');
  await f.store.transaction(async(s,p)=>{
    const b={...booking('b2'),dealId:'102',actualStart:'10:00',route:'reserve',funnel:'10'};
    s.bookings.push(b);
    f.integration.capture(s,b,{...deal,id:'102',funnel:'10'});
    const job=s.wialonJobs.pop();
    s.wialonJobs.unshift(job);
    Object.assign(job,{orderId:'72',orderUid:'1072',status:'sent'});
    f.remote.push({...structuredClone(job.payload),id:72,uid:1072,u:101,s:1,p:{...job.payload.p,r:{id:6,vt:visit}}});
    await p(s);
  });
  await f.integration.pull();
  assert.equal((await f.store.read()).bookings[1].masterId,'m1');
  first.s=4;
  await f.integration.pull();
  const s=await f.store.read(),[old,next]=s.bookings;
  assert.equal(old.masterId,'');assert.equal(old.status,'planned');
  assert.equal(old.wialon.code,'WIALON_REJECTED');
  assert.equal(old.crmAssignmentPending,false);
  assert.equal(next.masterId,'m1');assert.equal(next.actualStart,'09:00');
  assert.equal(next.crmAssignmentPending,true);
  await f.integration.pull();
  assert.deepEqual((await f.store.read()).bookings[0].removedMasters,['m1']);
});
test('отклонение Wialon не сбрасывает ручное назначение, выполненная заявка не снимает бронь',async t=>{
  const f=await setup(t);await f.integration.flush();
  const order=f.remote[0];
  Object.assign(order,{s:1,u:101,p:{...order.p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});
  await f.integration.pull();
  order.s=2;await f.integration.pull();
  assert.equal((await f.store.read()).bookings[0].masterId,'m1');
  await f.store.transaction(async(s,p)=>{s.bookings[0].manualAssignment=true;await p(s);});
  order.s=4;await f.integration.pull();
  assert.equal((await f.store.read()).bookings[0].masterId,'m1');
});
test('Возврат из маршрута освобождает мастера даже при изменении окна, неполный ответ не снимает бронь',async t=>{
  const f=await setup(t);await f.integration.flush();
  const order=f.remote[0];
  Object.assign(order,{s:1,u:101});
  order.p.r={id:52,vt:unixTime('2026-11-25','09:00')};
  await f.integration.pull();
  assert.ok(assignmentError('m1',booking('b2'),await f.store.read()));
  order.s=0;delete order.u;order.p.r=null;
  await f.integration.pull();
  assert.ok(assignmentError('m1',booking('b2'),await f.store.read()));
  order.u=0;order.tt+=1800;
  await f.integration.pull();await f.integration.pull();
  const state=await f.store.read();
  assert.equal(assignmentError('m1',booking('b2'),state),null);
  assert.deepEqual(state.bookings[0].removedMasters,['m1']);
  assert.equal(state.wialonJobs[0].code,'WIALON_ORDER_CHANGED');
  assert.equal(state.reservations.length,0);
});

test('Wialon: назначение резервирует мастера до следующего подбора; снятие освобождает, ожидающие заявки не занимают',async t=>{
  const f=await setup(t);await f.integration.flush();let s=await f.store.read();assert.equal(assignmentError('m1',{...booking('b2'),dealId:'102'},s),null);
  Object.assign(f.remote[0],{u:101,s:1,p:{...f.remote[0].p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});
  await f.integration.pull();s=await f.store.read();assert.deepEqual(s.bookings[0].masterIds,['m1']);assert.equal(s.bookings[0].assignmentSource,'wialon');assert.ok(assignmentError('m1',booking('b2'),s));assert.equal(assignmentError('m2',booking('b2'),s),null);
  assert.ok(s.audit.some(a=>a.userId==='system:wialon' && a.action==='booking.wialon-assigned'));
  assert.equal(s.bookings[0].crmAssignmentPending,true);
  const crm=fixture(),service=createPlanningService({crm:crm.crm,store:f.store,wialon:f.integration});
  crm.setLostReply(true);
  await assert.rejects(service.syncAssignment(s.bookings[0].id,context));
  assert.equal((await f.store.read()).bookings[0].crmAssignmentPending,true);
  crm.setLostReply(false);
  assert.equal((await service.syncAssignment(s.bookings[0].id,context)).synced,true);
  assert.equal((await service.syncAssignment(s.bookings[0].id,context)).synced,false);
  assert.deepEqual(crm.writes.map(w=>w.body),[{stageId:'UC_TEST',ufCrm1553179535:'101'}]);
  f.remote[0].u=0;f.remote[0].s=0;f.remote[0].p.r=null;await f.integration.pull();s=await f.store.read();assert.deepEqual(s.bookings[0].masterIds,[]);assert.equal(assignmentError('m1',booking('b2'),s),null);
  assert.equal((await f.integration.availability()).assignments[0].removalPending,true);
  await service.syncAssignment(s.bookings[0].id,context);
  await service.syncAssignment(s.bookings[0].id,context);
  assert.deepEqual(crm.writes[1].body,{ufCrm1553179535:''});
  assert.equal(crm.deals.get('101').stageId,'UC_TEST');
  assert.deepEqual(crm.writes.filter(w=>w.path==='/timelines').map(w=>w.body),[
    {entityType:'deal',entityId:101,comment:'Мастер Тестовый мастер m1 снят с заявки'}
  ]);
});
test('Wialon: назначение из Logistics приоритетнее направления дня и блокирует новую запись',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{s.masters[0].routeOverrides['2026-11-25']=['82'];await p(s);});
  Object.assign(f.remote[0],{u:101,s:1,p:{...f.remote[0].p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});await f.integration.pull();
  const s=await f.store.read();assert.deepEqual(s.bookings[0].masterIds,['m1']);assert.equal(s.bookings[0].crmAssignmentPending,true);assert.ok(assignmentError('m1',{...booking('b2'),route:'82'},s));
});
test('Wialon: рабочее время, резерв, маршрут даты и занятость и воронка обязательны',()=>{
  const b=booking(),m=master('m1',101),s={masters:[m],bookings:[],reservations:[]};assert.equal(candidates(b,s).length,1);
  m.routeOverrides[b.date]=['82'];assert.equal(candidates(b,s).length,0);
  b.route='';assert.equal(candidates(b,s).length,1);m.reserve=false;assert.equal(candidates(b,s).length,0);
  b.route='81';m.routeOverrides={};m.exceptions[b.date]=null;assert.equal(candidates(b,s).length,0);
  delete m.exceptions[b.date];s.reservations=[{...booking('remote'),masterIds:['m1']}];assert.equal(candidates(b,s).length,0);
  assert.throws(()=>remoteAssignment({u:101,p:{r:{vt:unixTime(b.date,'08:30')}}},b,s),{code:'WIALON_TIME_CONFLICT'});
});
test('Wialon: внешние заявки учитываются в стандартном подборе и проверке назначения',()=>{
  const b=booking(),s={masters:[master('m1',101)],bookings:[],deals:[deal],routeOptions:[{id:'81'}]};
  s.reservations=remoteReservations([{id:88,u:101,s:1,tf:unixTime(b.date,'09:00'),tt:unixTime(b.date,'12:00'),p:{}}],s,[]);
  assert.ok(assignmentError('m1',b,s));assert.ok(findSlot(b,s).error);
  assert.throws(()=>remoteReservations([{id:88,u:101,s:1,p:{}}],s,[]),{code:'WIALON_RESERVATION_UNKNOWN'});
});
test('Wialon: отсутствие координат или ID мастера блокирует экспорт, но сохраняет заявку приложения',async t=>{
  const f=await setup(t);
  await f.store.transaction(async(s,p)=>{f.integration.capture(s,s.bookings[0],{...deal,addressValue:'Без координат'});await p(s);});await f.integration.flush();assert.equal(f.remote.length,0);assert.equal((await f.store.read()).bookings[0].syncState,'synced');
  await f.store.transaction(async(s,p)=>{s.masters[0].wialon='';f.integration.capture(s,s.bookings[0],deal);await p(s);});await f.integration.flush();assert.equal(f.remote.length,0);assert.equal((await f.store.read()).wialonJobs[0].code,'WIALON_MAPPING_REQUIRED');
});
test('Wialon: недоступное или повреждённое поле характеристик не перезаписывается и не допускает импорт',async t=>{
  for(const field of [undefined,{1:{n:COMPATIBILITY_FIELD,v:'invalid-json'}},{1:{n:COMPATIBILITY_FIELD,v:'{}'},2:{n:COMPATIBILITY_FIELD,v:'{}'}}]){
    const f=await setup(t);f.units[0].pflds=field;const original=structuredClone(f.units);
    await f.integration.flush();assert.deepEqual(f.units,original);assert.equal(f.remote.length,0);assert.equal((await f.store.read()).bookings[0].wialon.status,'blocked');
  }
});
test('Wialon: отмена единственной заявки удаляет маршрут и не создаёт его заново',async t=>{
  const f=await setup(t);await f.integration.flush();Object.assign(f.remote[0],{u:101,s:1,p:{...f.remote[0].p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});
  await f.store.transaction(async(s,p)=>{s.bookings[0].status='cancelled';f.integration.capture(s,s.bookings[0],deal);await p(s);});await f.integration.flush();await f.integration.pull();
  const s=await f.store.read();assert.equal(s.bookings[0].status,'cancelled');assert.equal(s.wialonJobs[0].status,'cancelled');assert.equal(f.calls.filter(v=>v==='order/route_update').length,1);assert.equal(f.remote.length,0);
});
test('Отмена через форму сохраняет соседнюю заявку и общий маршрут',async t=>{
  const f=await lifecycle(t);
  const saved=await f.service.save({...await f.request(),assignedMasterId:'m1'},context);
  await f.integration.flush();
  const other=structuredClone(f.remote[0]);other.id=72;other.uid=1072;other.p.cid='other';
  f.remote.push(other);
  await f.service.cancelBooking(saved.booking.id,{operationId:randomUUID()},context);
  await f.integration.flush();
  assert.deepEqual(f.remote,[other]);
  assert.equal(f.crm.deals.get('101').ufCrm1553179535,'');
});
test('Удаление маршрута снимает ручное назначение, удаление из планирования отменяет выезд после проверки',async t=>{
  const f=await lifecycle(t);
  const saved=await f.service.save({...await f.request(),assignedMasterId:'m1'},context);
  await f.integration.flush();
  const order=f.remote[0];
  order.u=0;order.s=0;order.p.r=null;
  await f.integration.pull();
  let state=await f.store.read();
  assert.equal(state.bookings[0].masterId,'');
  assert.notEqual(state.bookings[0].status,'cancelled');
  await f.service.syncAssignment(saved.booking.id,context);
  assert.equal(f.crm.deals.get('101').ufCrm1553179535,'');
  f.remote.pop();
  await f.integration.pull();
  assert.notEqual((await f.store.read()).bookings[0].status,'cancelled');
  await f.integration.pull();await f.integration.flush();
  state=await f.store.read();
  assert.equal(state.bookings[0].status,'cancelled');
  assert.equal(state.wialonJobs[0].status,'cancelled');
  assert.equal(f.remote.length,0);
});
test('Неполный ответ или смена UID не подтверждают удаление заявки',async t=>{
  const f=await setup(t);await f.integration.flush();
  const original=f.remote.pop();await f.integration.pull();
  f.remote.push({id:1});
  await assert.rejects(f.integration.pull(),{code:'WIALON_ORDERS_UNAVAILABLE'});
  f.remote[0]={...original,uid:999};
  await f.integration.pull();await f.integration.pull();
  const s=await f.store.read();
  assert.equal(s.wialonJobs[0].code,'WIALON_IDENTITY_CHANGED');
  assert.equal(s.bookings[0].status,'planned');
});
test('Wialon: удалённая удалённо заявка не создаётся автоматически повторно',async t=>{
  const f=await setup(t);await f.integration.flush();f.remote.length=0;
  await f.store.transaction(async(s,p)=>{f.integration.invalidate(s);await p(s);});await f.integration.flush();assert.equal(f.calls.filter(v=>v==='import').length,1);assert.equal((await f.store.read()).wialonJobs[0].code,'WIALON_ORDER_MISSING');
});
test('Заявка видна со второго чтения с другой геоточкой, повторного импорта нет',async t=>{
  const f=await lifecycle(t),orders=f.client.orders;
  let delayed=true;
  f.client.orders=async()=>{
    if(f.remote.length && delayed){delayed=false;f.remote[0].x+=0.01;return [];}
    return orders();
  };
  const result=await f.service.save(await f.request(),context);
  assert.equal(result.exportError,undefined);
  assert.equal(result.booking.awaitingExport,false);
  assert.equal(f.calls.filter(c=>c==='import').length,1);
  assert.equal((await f.service.calendar(result.booking.date,null,context)).bookings.length,1);
});

test('Фоновое чтение снимает прежнюю ошибку импорта без записи в Logistics',async t=>{
  const f=await lifecycle(t);
  const result=await f.service.save(await f.request(),context);
  await f.store.transaction(async(s,persist)=>{
    Object.assign(s.wialonJobs[0],{status:'blocked',code:'WIALON_IMPORT_UNCERTAIN'});
    s.bookings[0].awaitingExport=true;
    await persist(s);
  });
  f.remote[0].y+=0.01;
  const writes=f.calls.filter(c=>c!=='orders').length;
  const [row]=(await f.integration.availability()).assignments;
  assert.equal(row.awaitingExport,false);
  assert.equal(row.wialon.status,'sent');
  assert.equal(row.wialon.code,'');
  assert.equal(row.wialon.orderId,result.booking.wialon.orderId);
  assert.equal(f.calls.filter(c=>c!=='orders').length,writes);
});

test('Маршрутный лист публикует запись только после чтения созданной заявки Wialon',async t=>{
  const f=await lifecycle(t);
  const request=await f.request();
  const sheet=()=>f.service.calendar(request.draft.date,null,context);
  const send=f.client.importOrder;
  let attempts=0;
  f.client.importOrder=async()=>{attempts++;};
  const result=await f.service.save(request,context);
  assert.ok(result.exportError);
  assert.equal(result.booking.awaitingExport,true);
  assert.equal((await sheet()).bookings.length,0);
  assert.equal(f.remote.length,0);
  const repeated=await f.service.save(await f.request(),context);
  assert.equal(repeated.booking.id,result.booking.id);
  assert.ok(repeated.exportError);
  assert.equal(attempts,1);
  f.client.importOrder=send;
});

test('Успешное сохранение подтверждено Wialon до ответа формы и видно в листе',async t=>{
  const f=await lifecycle(t);
  const result=await f.service.save(await f.request(),context);
  assert.equal(result.exportError,undefined);
  assert.equal(result.booking.awaitingExport,false);
  assert.equal(result.booking.wialon.orderId,String(f.remote[0].id));
  assert.equal((await f.service.calendar(result.booking.date,null,context)).bookings.length,1);
});

test('Неподтверждённое изменение скрыто до успешной повторной сверки той же заявки',async t=>{
  const f=await lifecycle(t);
  const first=await f.service.save(await f.request(),context);
  const edit=await f.request();
  edit.draft.comment='Изменённый комментарий';
  const call=f.client.call;
  f.client.call=(method,input)=>method==='order/update'?Promise.resolve():call(method,input);
  const failed=await f.service.save(edit,context);
  assert.ok(failed.exportError);
  assert.equal((await f.service.calendar(edit.draft.date,null,context)).bookings.length,0);
  f.client.call=call;
  const retry=await f.request();
  retry.draft.comment=edit.draft.comment;
  const verified=await f.service.save(retry,context);
  assert.equal(verified.exportError,undefined);
  assert.equal(f.remote.length,1);
  assert.equal(f.remote[0].id,Number(first.booking.wialon.orderId));
  assert.equal((await f.service.calendar(edit.draft.date,null,context)).bookings.length,1);
});

test('Сделка закрылась после назначения Wialon, синхронизация меняет только мастера',async t=>{
  const f=await lifecycle(t);
  const saved=await f.service.save(await f.request(),context);
  const order=f.remote[0];
  Object.assign(order,{u:101,s:1});
  order.p.r={id:52,vt:unixTime('2026-11-25','09:00')};
  await f.integration.pull();
  const deal=f.crm.deals.get('101');
  Object.assign(deal,{closed:'Y',stageId:'WON'});
  assert.equal((await f.service.syncAssignment(saved.booking.id,context)).synced,true);
  assert.deepEqual(f.crm.writes.at(-1).body,{ufCrm1553179535:'101'});
  assert.equal(deal.stageId,'WON');
});

async function lifecycle(t){
  const f=await setup(t),crm=fixture();
  await f.store.transaction(async(s,p)=>{s.bookings=[];s.wialonJobs=[];await p(s);});
  crm.contacts.get('201')[crm.contactKeys.address]='Тестовый адрес|53.9;27.5';
  const service=createPlanningService({crm:crm.crm,store:f.store,wialon:{...f.integration,kick(){}}});
  const request=async()=>{const d=await crm.crm.getDeal('101',context);return {operationId:randomUUID(),expectedRevision:d.revision,draft:{...d,dealId:d.id,date:'2026-11-25',windowStart:'09:00',windowEnd:'11:00',duration:30,route:'81',address:d.address,installationDate:'2014-05-10',comment:'Новая заявка'}};};
  return {...f,crm,service,request};
}
test('Wialon: удаление заявки и отмена выезда, затем новая запись создают новую связь без старого неопределённого импорта',async t=>{
  const f=await lifecycle(t),firstRequest=await f.request();
  const first=await f.service.save({...firstRequest,assignedMasterId:'m1'},context);await f.integration.flush();
  const oldOrder=structuredClone(f.remote[0]);f.remote.length=0;
  await f.store.transaction(async(s,p)=>{s.wialonJobs[0].createUncertain=true;await p(s);});
  const cancelRequest={operationId:randomUUID()};await f.service.cancelBooking(first.booking.id,cancelRequest,context);
  const secondRequest=await f.request(),second=await f.service.save(secondRequest,context);
  assert.notEqual(first.booking.id,second.booking.id);assert.deepEqual(second.booking.masterIds,[]);await f.integration.flush();
  assert.equal(f.remote.length,1);assert.notEqual(f.remote[0].p.cid,oldOrder.p.cid);assert.notEqual(f.remote[0].id,oldOrder.id);assert.match(f.remote[0].p.d,/Дата установки: 2014-05-10/);
  const state=await f.store.read();assert.equal(state.bookings.length,1);assert.equal(state.retiredBookings[0].id,first.booking.id);assert.equal(state.retiredBookings[0].status,'cancelled');
  assert.equal(state.wialonJobs.find(j=>j.id===first.booking.id).status,'cancelled');assert.equal(state.wialonJobs.find(j=>j.id===second.booking.id).status,'sent');
  await assert.rejects(f.service.cancelBooking(second.booking.id,cancelRequest,context),{code:'OPERATION_SUPERSEDED'});
  await assert.rejects(f.service.save(firstRequest,context),{code:'OPERATION_SUPERSEDED'});
  await assert.rejects(f.service.reconcile({operationId:firstRequest.operationId},context),{code:'OPERATION_SUPERSEDED'});
  const replay=await f.service.save(secondRequest,context);assert.equal(replay.booking.id,second.booking.id);await f.integration.flush();assert.equal(f.remote.length,1);
});
test('Wialon: повторное сохранение проблемной записи восстанавливает отправку только после подтверждённого отсутствия старой заявки',async t=>{
  const f=await lifecycle(t),first=await f.service.save(await f.request(),context);await f.integration.flush();const oldCid=f.remote[0].p.cid;
  f.remote.length=0;await f.store.transaction(async(s,p)=>{s.wialonJobs[0].createUncertain=true;await p(s);});
  await f.integration.pull();assert.equal((await f.store.read()).bookings[0].wialon.code,'WIALON_ORDER_MISSING');
  assert.equal(f.calls.filter(c=>c==='import').length,1); // No automatic recreation from a read.
  const second=await f.service.save(await f.request(),context);assert.notEqual(second.booking.id,first.booking.id);await f.integration.flush();
  assert.equal(f.remote.length,1);assert.notEqual(f.remote[0].p.cid,oldCid);assert.equal((await f.store.read()).bookings[0].wialon.status,'sent');
});
test('Wialon: переименование связи существующего ID не считается удалением и не допускает повторного создания',async t=>{
  const f=await lifecycle(t),first=await f.service.save(await f.request(),context);await f.integration.flush();f.remote[0].p.cid='changed-externally';
  await f.integration.pull();assert.equal((await f.store.read()).bookings[0].wialon.code,'WIALON_IDENTITY_CHANGED');
  const second=await f.service.save(await f.request(),context);assert.equal(second.booking.id,first.booking.id);await f.integration.flush();assert.equal(f.remote.length,1);assert.equal(f.calls.filter(c=>c==='import').length,1);
});
test('Wialon: если отсутствовавшая заявка снова появилась, повторное сохранение обновляет её без новой связи',async t=>{
  const f=await lifecycle(t),first=await f.service.save(await f.request(),context);await f.integration.flush();const original=f.remote.pop();
  await f.integration.pull();assert.equal((await f.store.read()).bookings[0].wialon.code,'WIALON_ORDER_MISSING');
  f.remote.push(original);const second=await f.service.save(await f.request(),context);assert.equal(second.booking.id,first.booking.id);await f.integration.flush();
  assert.equal(f.remote.length,1);assert.equal(f.calls.filter(c=>c==='import').length,1);assert.equal((await f.store.read()).bookings[0].wialon.status,'sent');
});
test('Wialon: сохранение CRM запускает очередь после подтверждения, изменение даты CRM не отправляет новую заявку',async t=>{
  const f=await setup(t),crm=fixture();f.integration.stop();
  // Disable automatic network work, retain durable capture and fresh reads.
  const service=createPlanningService({crm:crm.crm,store:f.store,wialon:f.integration});
  await f.store.transaction(async(s,p)=>{s.bookings=[];s.wialonJobs=[];await p(s);});
  crm.contacts.get('201')[crm.contactKeys.address]='Тестовый адрес|53.9;27.5';
  const current=await crm.crm.getDeal('101',context);
  await service.save({operationId:randomUUID(),expectedRevision:current.revision,draft:{...booking(),dealId:'101',address:current.address}},context);
  let s=await f.store.read();assert.equal(s.wialonJobs.length,1);assert.equal(s.wialonJobs[0].status,'queued');assert.equal(s.bookings[0].syncState,'synced');
  const before=structuredClone(s.wialonJobs);crm.deals.get('101')[crm.dealKeys.date]='2026-12-01';await service.calendar('2026-11-25',null,context);s=await f.store.read();assert.deepEqual(s.wialonJobs,before);assert.equal(s.bookings[0].date,'2026-11-25');
});
test('Wialon: сбой актуальной проверки останавливает создание до любой записи CRM',async t=>{
  const f=await setup(t),crm=fixture();f.integration.stop();f.client.orders=async()=>{throw new WialonError('WIALON_UNAVAILABLE','Нет ответа');};
  const service=createPlanningService({crm:crm.crm,store:f.store,wialon:f.integration}),current=await crm.crm.getDeal('101',context);
  await assert.rejects(service.save({operationId:randomUUID(),expectedRevision:current.revision,draft:booking()},context),{code:'WIALON_UNAVAILABLE'});assert.equal(crm.writes.length,0);
});
test('Wialon: назначение во время медленного чтения CRM обнаруживается перед резервированием',async t=>{
  const f=await setup(t),crm=fixture();f.integration.stop();
  await f.store.transaction(async(s,p)=>{s.bookings=[];s.wialonJobs=[];s.masters=[master('m1',101)];await p(s);});
  const current=await crm.crm.getDeal('101',context),getDeal=crm.crm.getDeal;
  crm.crm.getDeal=async(...args)=>{
    const result=await getDeal(...args);
    f.remote.push({id:900,uid:900,u:101,s:1,tf:unixTime('2026-11-25','09:00'),tt:unixTime('2026-11-25','12:00'),p:{}});
    return result;
  };
  const service=createPlanningService({crm:crm.crm,store:f.store,wialon:f.integration});
  await assert.rejects(service.save({operationId:randomUUID(),expectedRevision:current.revision,assignedMasterId:'m1',draft:booking()},context),{code:'NO_CAPACITY'});
  assert.equal(crm.writes.length,0);assert.equal((await f.store.read()).reservations[0].masterIds[0],'m1');
});
test('Wialon: запоздалый фоновый ответ не освобождает мастера после более свежей проверки',async t=>{
  const f=await setup(t);let release,started;
  const ready=new Promise(r=>{started=r;}),original=f.client.orders;
  f.client.orders=async()=>{started();return new Promise(r=>{release=r;});};
  const old=f.integration.pull();await ready;
  f.client.orders=async()=>[{id:90,uid:90,u:101,s:1,tf:unixTime('2026-11-25','09:00'),tt:unixTime('2026-11-25','12:00'),p:{}}];
  await f.store.transaction((s,p)=>f.integration.refreshState(s,p));
  release([]);await old;
  assert.equal((await f.store.read()).reservations.length,1);f.client.orders=original;
});
test('Wialon: оба назначения из одного маршрута принимаются при параллельных чтениях',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{const b={...booking('b2'),dealId:'102'};s.bookings.push(b);f.integration.capture(s,b,{...deal,id:'102'});await p(s);});await f.integration.flush();
  for(const order of f.remote)Object.assign(order,{u:101,s:1,p:{...order.p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});
  await Promise.all([f.integration.pull(),f.integration.pull()]);
  const s=await f.store.read();assert.equal(s.bookings.filter(b=>b.masterIds.includes('m1') && b.crmAssignmentPending).length,2);assert.equal(s.reservations.length,2);
});
test('Wialon: сохранённый маршрут меняет ручное назначение',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{Object.assign(s.bookings[0],{masterId:'m2',masterIds:['m2'],manualAssignment:true});await p(s);});
  Object.assign(f.remote[0],{u:101,s:1,p:{...f.remote[0].p,r:{id:5,vt:unixTime('2026-11-25','09:00')}}});await f.integration.pull();
  const s=await f.store.read();assert.deepEqual(s.bookings[0].masterIds,['m1']);assert.equal(s.bookings[0].crmAssignmentPending,true);
});
test('Wialon: транспорт держит токен на сервере, события только будят чтение; методы проверки не пишут',async()=>{
  const requests=[];let loginCount=0,readCount=0;
  const fetchImpl=async(url,options={})=>{
    requests.push({url:String(url),...options});if(String(url).includes('/avl_evts'))return Response.json({events:[{i:12345,t:'u',d:{u:999}}]});
    const form=new URLSearchParams(options.body),svc=form.get('svc');
    if(svc==='token/login'){loginCount++;return Response.json({eid:'fake-session-'+loginCount});}
    if(svc==='core/update_data_flags')return Response.json([]);
    if(svc==='core/search_item'){if(++readCount===1)return Response.json({error:1});return Response.json({item:{id:12345,orders:{}}});}
    if(svc==='core/logout')return Response.json({error:0});
    if(String(url).includes('/api/import'))return Response.json({parse:{ok:1,error:0},save:{ok:1,error:0},detail:{errors_count:0}});
    throw new Error('Unexpected request');
  };
  const client=createWialonClient({...config,fetchImpl,readOnly:true});await client.orders('12345');assert.equal(loginCount,2);assert.equal(await client.events('12345'),true);assert.equal(await client.events('12345'),true);
  await assert.rejects(client.call('order/update',{}),{code:'WIALON_METHOD_DENIED'});await assert.rejects(client.importOrder('12345',{}),{code:'WIALON_METHOD_DENIED'});await client.logout();
  assert.ok(requests.every(r=>!r.url.includes('fake-token')));
});
test('Wialon API: занятость доступна разрешённым разделам, объекты и повтор только админу; CSRF обязателен',async t=>{
  const f=await setup(t),crm=fixture();f.integration.stop();let actor=context;
  await f.store.transaction(async(s,p)=>{s.access=[{userId:'77',role:'master',sections:['booking']}];await p(s);});
  const app=createApp({portal:context.portal,mode:'bitrix',appUrl:'https://test.invalid',dataDir:'unused'},{crm:crm.crm,store:f.store,wialon:f.integration,authenticate:async()=>actor});
  const server=createServer(app);await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));const base='http://127.0.0.1:'+server.address().port;
  actor={...context,id:'77',isAdmin:false};let response=await fetch(base+'/api/wialon/availability');assert.equal(response.status,200);assert.ok(!(await response.text()).includes('fake-token'));
  response=await fetch(base+'/api/wialon/units');assert.equal(response.status,403);
  response=await fetch(base+'/api/wialon/bookings/b1/retry',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://test.invalid','X-Requested-With':'yuktari-planner'},body:'{}'});assert.equal(response.status,403);
  actor=context;response=await fetch(base+'/api/wialon/bookings/b1/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(response.status,403);assert.equal((await response.json()).error.code,'CSRF_REJECTED');
  response=await fetch(base+'/api/wialon/units');assert.equal(response.status,200);const units=await response.json();assert.deepEqual(units.data,[{id:'101',name:'Объект А'},{id:'102',name:'Объект Б'}]);assert.ok(!JSON.stringify(units).includes('pflds'));
  actor={...context,id:'78',isAdmin:false};response=await fetch(base+'/api/wialon/availability');assert.equal(response.status,403);
});
test('Wialon: записывающие методы не повторяются при истёкшей сессии, ошибки не раскрывают ответы сервера',async()=>{
  let writes=0,logins=0;const client=createWialonClient({...config,fetchImpl:async(url,options)=>{
    const form=new URLSearchParams(options.body),svc=form.get('svc');
    if(svc==='token/login'){logins++;return Response.json({eid:'fake-session'});}
    writes++;return Response.json({error:1,reason:'secret upstream details'});
  }});
  await assert.rejects(client.call('order/update',{}),error=>error.code==='WIALON_1' && !error.message.includes('secret'));assert.equal(writes,1);assert.equal(logins,1);
});

test('Выбранный мастер получает маршрут на время выезда, без дублирования при повторной проверке',async t=>{
  const f=await setup(t),call=f.client.call;let routes=0;
  f.client.call=async(method,params)=>{
    if(method!=='order/route_update')return call(method,params);
    routes++;assert.equal(params.callMode,'create');assert.equal(params.orders.length,1);
    const order=params.orders[0];assert.equal(order.u,102);assert.equal(order.id,0);assert.equal(order.callMode,'create');
    assert.equal(order.p.r.vt,unixTime('2026-11-25','09:00'));assert.equal(order.p.r.id,params.routeId);
    return call(method,params);
  };
  await f.store.transaction(async(s,p)=>{const b=s.bookings[0];Object.assign(b,{masterId:'m2',masterIds:['m2'],manualAssignment:true});f.integration.capture(s,b,deal);await p(s);});
  await f.integration.flush();await f.integration.pull();await f.integration.flush();
  assert.equal(routes,1);assert.equal(f.remote.length,1);assert.equal(f.calls.includes('import'),false);
  const state=await f.store.read();assert.equal(state.bookings[0].masterId,'m2');assert.equal(state.wialonJobs[0].status,'sent');
});

test('Потеря ответа при построении маршрута не дублирует его и допускает позднее подтверждение',async t=>{
  const f=await setup(t),call=f.client.call;let routes=0,order;
  f.client.call=async(method,params)=>{
    if(method!=='order/route_update')return call(method,params);
    routes++;order=structuredClone(params.orders[0]);throw Error('timeout');
  };
  await f.store.transaction(async(s,p)=>{const b=s.bookings[0];Object.assign(b,{masterId:'m2',masterIds:['m2'],manualAssignment:true});f.integration.capture(s,b,deal);await p(s);});
  await f.integration.flush();await f.integration.pull();await f.integration.flush();
  assert.equal(routes,1);assert.equal((await f.store.read()).wialonJobs[0].code,'WIALON_ROUTE_UNCERTAIN');
  f.remote[0]={...order,id:20,uid:120,s:1};
  await f.integration.pull();await f.integration.flush();
  assert.equal(routes,1);assert.equal((await f.store.read()).wialonJobs[0].status,'sent');
});

test('Назначение из листа включает уже импортированную заявку в маршрут без нового импорта',async t=>{
  const f=await lifecycle(t),saved=await f.service.save(await f.request(),context);
  await f.integration.flush();
  const uid=f.remote[0].uid;
  f.remote[0].p.r={id:'0'};await f.integration.pull();
  await f.service.assignMaster(saved.booking.id,{masterId:'m1',revision:(await f.store.read()).revision},context);
  await f.integration.flush();await f.integration.pull();await f.integration.flush();
  assert.equal(f.remote.length,1);assert.equal(f.remote[0].uid,uid);
  assert.equal(f.remote[0].u,101);assert.ok(f.remote[0].p.r.id>0);
  assert.equal(f.calls.filter(v=>v==='import').length,1);
  assert.equal(f.calls.filter(v=>v==='order/route_update').length,1);
});

test('Ранее отправленная заявка с выбранным объектом без маршрута получает маршрут при сверке',async t=>{
  const f=await setup(t);await f.integration.flush();
  const oldUid=f.remote[0].uid;
  Object.assign(f.remote[0],{s:1,u:102});
  await f.store.transaction(async(s,p)=>{Object.assign(s.bookings[0],{masterId:'m2',masterIds:['m2'],manualAssignment:true});await p(s);});
  await f.integration.pull();await f.integration.flush();await f.integration.pull();
  assert.equal(f.remote[0].uid,oldUid);assert.equal(f.remote[0].u,102);assert.ok(f.remote[0].p.r?.id);
  assert.equal(f.calls.filter(v=>v==='order/route_update').length,1);
});

test('Отказ при входе Wialon ограничивает повторы и не раскрывает ответ сервера',async()=>{
  let now=0,logins=0;
  const client=createWialonClient({...config,clock:()=>now,fetchImpl:async(url,{body})=>{
    if(new URLSearchParams(body).get('svc')==='token/login'){
      logins++;
      return Response.json(logins===1?{error:7,reason:'secret'}:{eid:'fake-id'});
    }
    return Response.json({item:{id:12345,orders:{}}});
  }});
  for(const read of [()=>client.orders('12345'),()=>client.units(),()=>client.events('12345')]){
    await assert.rejects(read(),e=>e.code==='WIALON_7' && e.message.includes('token/login') && !e.message.includes('secret'));
  }
  assert.equal(logins,1);
  now=60_001;
  assert.deepEqual(await client.orders('12345'),[]);
  assert.equal(logins,2);
});
test('Отличаем недоступный ресурс Wialon от отключённого пользователя',async()=>{
  for(const disabled of [true,false]){
    const client=createWialonClient({...config,fetchImpl:async(url,{body})=>{
      const login=new URLSearchParams(body).get('svc')==='token/login';
      return Response.json(login&&!disabled?{eid:'fake-id'}:{error:7,reason:disabled?'USER_DISABLED':''});
    }});
    await assert.rejects(client.orders('12345'),disabled?/Пользователь Wialon отключён/:/core\/search_item/);
  }
});

test('Три маршрута и 13 заявок попадают в CRM один раз, включая выполненные и визиты с секундами',async t=>{
  const f=await setup(t),crm=fixture();
  const service=createPlanningService({crm:crm.crm,store:f.store,wialon:f.integration});
  await f.store.transaction(async(s,persist)=>{
    for(let i=1;i<13;i++){
      const id=String(101+i),b={...booking('b'+(i+1)),dealId:id};
      crm.deals.set(id,{...crm.deals.get('101'),id});
      s.bookings.push(b);
      f.integration.capture(s,b,{...deal,id});
    }
    await persist(s);
  });
  for(let i=0;i<13 && f.remote.length<13;i++)await f.integration.flush();
  assert.equal(f.remote.length,13);
  const jobs=(await f.store.read()).wialonJobs;
  for(const order of f.remote){
    const i=jobs.findIndex(j=>j.label===order.p.cid);
    Object.assign(order,{u:i<10?101:102,s:i>=3 && i<10?2:1});
    order.p.r={id:i<10?1:i===10?2:3,vt:unixTime('2026-11-25','09:00')+i*1800+(i>1?18:0)};
  }
  await f.integration.pull();
  const state=await f.store.read();
  assert.equal(state.bookings.filter(b=>b.crmAssignmentPending).length,13);
  assert.deepEqual(conflicts(state.bookings[0],state),[]);
  assert.ok(assignmentError('m1',booking('new'),state));
  for(const b of state.bookings){
    assert.equal(b.windowEnd,'12:00');
    assert.equal((await service.syncAssignment(b.id,context)).synced,true);
    assert.equal(crm.deals.get(b.dealId).ufCrm1553179535,Number(b.dealId)<111?'101':'102');
  }
  await f.integration.pull();
  assert.equal((await f.store.read()).bookings.some(b=>b.crmAssignmentPending),false);
  assert.equal(crm.writes.length,13);
});

test('Недоступная сделка не теряет назначение, сотрудник с доступом завершает запись',async t=>{
  const f=await setup(t);await f.integration.flush();
  const order=f.remote[0];
  Object.assign(order,{s:1,u:101});order.p.r={id:52,vt:unixTime('2026-11-25','09:00')};
  await f.integration.pull();
  const crm=fixture(),service=createPlanningService({crm:crm.crm,store:f.store,wialon:f.integration});
  const get=crm.crm.getDeal;
  crm.crm.getDeal=async()=>{throw Object.assign(Error('Недоступно'),{code:'ENTITY_NOT_FOUND'});};
  const result=await service.syncAssignment('b1',context);
  assert.equal(result.synced,false);assert.equal(result.reason,'ENTITY_NOT_FOUND');
  assert.equal((await f.store.read()).bookings[0].crmAssignmentPending,true);
  assert.equal(crm.writes.length,0);
  crm.crm.getDeal=get;
  assert.equal((await service.syncAssignment('b1',context)).synced,true);
  assert.equal(crm.deals.get('101').ufCrm1553179535,'101');
  order.s=0;order.u=0;order.p.r=null;
  await f.integration.pull();
  crm.deals.get('101').ufCrm1553179535='102';
  await service.syncAssignment('b1',context);
  assert.equal(crm.deals.get('101').ufCrm1553179535,'102');
  assert.equal(crm.writes.filter(w=>w.path==='/timelines').length,1);
});

test('Отмена остаётся неподтверждённой, если Wialon сохранил заявку после запроса удаления',async t=>{
  const f=await setup(t);await f.integration.flush();
  await f.store.transaction(async(s,p)=>{s.bookings[0].status='cancelled';f.integration.capture(s,s.bookings[0],deal);await p(s);});
  f.client.call=async()=>({});
  await f.integration.flush();
  assert.equal((await f.store.read()).wialonJobs[0].code,'WIALON_DELETE_UNCONFIRMED');
});
