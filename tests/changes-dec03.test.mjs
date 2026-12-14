import test from 'node:test';
import assert from 'node:assert/strict';
import {shiftFor,findSlot,assignmentError,assignmentStatus,assignmentOptions,createDemoState} from '../public/js/planner.js';
const draft=()=>({dealId:'90001',date:'2026-12-03',route:'Светлогорск',address:'Тестовый адрес',duration:30,windowStart:'09:00',windowEnd:'10:00',position:'09:00',installationDate:'',lat:'',lon:''});
test('2/7: без адреса, подходящих мастеров и длительности 30/60 запись запрещена',()=>{
 const s=createDemoState();s.bookings=[];const d=draft();
 assert.match(findSlot({...d,address:''},s).error,/адрес/);
 assert.match(findSlot({...d,duration:0},s).error,/длительность/);
 assert.match(findSlot({...d,duration:45},s).error,/30 или 60/);
 s.masters=[];assert.match(findSlot(d,s).error,/Не нашлось/);
});
test('8: 5/2 и 2/2 от первого рабочего дня продолжаются в будущем, выбранные даты имеют приоритет',()=>{
 const m=createDemoState().masters[0];m.exceptions={};m.scheduleRules=[{mode:'5/2',startDate:'2026-12-03',start:'08:00',end:'17:00'}];
 assert.deepEqual(shiftFor(m,'2026-12-07'),{start:'08:00',end:'17:00'});assert.equal(shiftFor(m,'2026-12-08'),null);assert.ok(shiftFor(m,'2026-12-10'));
 m.scheduleRules.push({mode:'2/2',startDate:'2027-01-01',start:'10:00',end:'19:00'});assert.ok(shiftFor(m,'2027-01-02'));assert.equal(shiftFor(m,'2027-01-03'),null);assert.equal(['2100-01-01','2100-01-02','2100-01-03','2100-01-04'].filter(date=>shiftFor(m,date)).length,2);
 m.exceptions['2027-01-03']={start:'12:00',end:'15:00'};m.exceptions['2027-01-02']=null;assert.equal(shiftFor(m,'2027-01-02'),null);assert.equal(shiftFor(m,'2027-01-03').start,'12:00');
});
test('10: без направления подбираются только рабочие резервные мастера, независимо от воронки',()=>{
 const s=createDemoState();s.bookings=[];s.masters.forEach(m=>{m.reserve=false;});
 s.masters[0].reserve=true;s.masters[0].funnels=[];s.masters[1].reserve=true;s.masters[1].exceptions['2026-12-03']=null;
 assert.match(findSlot({...draft(),route:''},s).error,/маршрут/);
});
test('11: маршруты конкретной даты приоритетны, остальные даты используют настройки мастера',()=>{
 const s=createDemoState();s.bookings=[];s.masters=[s.masters[0]];const m=s.masters[0];m.directions=['Минск'];m.routeOverrides={'2026-12-03':['Светлогорск']};
 const slot=findSlot(draft(),s);assert.deepEqual(slot.dayRouteMasterIds,['m1']);assert.deepEqual(slot.settingsMasterIds,[]);
 assert.ok(findSlot({...draft(),date:'2026-12-04'},s).error);
 m.routeOverrides={};m.directions=['Светлогорск'];assert.deepEqual(findSlot(draft(),s).settingsMasterIds,['m1']);
});
test('11: при выборе времени первыми учитываются мастера с маршрутом конкретного дня',()=>{
 const s=createDemoState();s.bookings=[];const m=s.masters[0];
 s.masters=[{...structuredClone(m),id:'daily',routeOverrides:{'2026-12-03':['Светлогорск']},exceptions:{'2026-12-03':{start:'10:00',end:'11:00'}}},...['a','b'].map(id=>({...structuredClone(m),id,exceptions:{'2026-12-03':{start:'09:00',end:'10:00'}}}))];
 const slot=findSlot({...draft(),windowEnd:'11:00'},s);assert.equal(slot.actualStart,'10:00');assert.deepEqual(slot.dayRouteMasterIds,['daily']);
});
test('1: назначение проверяет направление, выходной и занятость',()=>{
 const s=createDemoState();s.bookings=[];const b={...draft(),id:'booking',actualStart:'09:00'};
 assert.equal(assignmentStatus({...b,masterIds:[]}), 'waiting');assert.equal(assignmentStatus({...b,masterIds:['m3']}),'assigned');
 assert.match(assignmentError('m3',b,s),/направлению или воронке/);s.masters[2].directions=['Светлогорск'];
 s.masters[2].exceptions[b.date]=null;assert.match(assignmentError('m3',b,s),/не работает/);delete s.masters[2].exceptions[b.date];
 s.bookings=[{...b,id:'other',masterIds:['m3'],status:'planned'}];assert.match(assignmentError('m3',b,s),/занят/);
});

test('список назначения соблюдает воронку, направления настроек и дня, график и резерв',()=>{
 const s=createDemoState();s.bookings=[];const b={...draft(),id:'booking',actualStart:'09:00'};
 s.masters.forEach(m=>{m.funnels=['1'];m.directions=['Светлогорск'];});
 s.masters[0].routeOverrides={[b.date]:['Минск']};s.masters[1].exceptions[b.date]=null;
 s.masters[4].funnels=['0'];s.bookings=[{...b,id:'other',masterIds:['m3'],status:'planned'}];
 assert.deepEqual(assignmentOptions(b,s).map(m=>m.id),['m4']);
 assert.match(assignmentError('m1',b,s),/другое направление/);
 s.bookings[0].masterIds=[];assert.deepEqual(assignmentOptions(b,s).map(m=>m.id),['m3','m4']);
 assert.deepEqual(findSlot(b,s).masterIds,['m3','m4']);
 assert.deepEqual(findSlot(b,s,null,['m4']).masterIds,['m4']);
 assert.ok(findSlot(b,s,null,['m5']).error);assert.ok(findSlot(b,s,null,['m1']).error);assert.ok(findSlot(b,s,null,['m2']).error);
});
