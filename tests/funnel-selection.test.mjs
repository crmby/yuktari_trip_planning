import test from 'node:test';
import assert from 'node:assert/strict';
import {createDemoState,eligible,findSlot,assignmentOptions,assignmentError} from '../public/js/planner.js';
import {candidates,remoteAssignment,unixTime} from '../src/wialon/model.js';

function setup(){
  const state=createDemoState();state.bookings=[];
  const base=state.masters[0];
  state.masters=[
    {...structuredClone(base),id:'legal',funnels:['6'],directions:['Светлогорск']},
    {...structuredClone(base),id:'physical',funnels:['0'],directions:['Светлогорск']},
    {...structuredClone(base),id:'daily',funnels:[0],directions:['Минск'],routeOverrides:{'2026-12-09':['Светлогорск']}},
    {...structuredClone(base),id:'other-day',funnels:['0'],directions:['Светлогорск'],routeOverrides:{'2026-12-09':['Минск']}},
    {...structuredClone(base),id:'off',funnels:['0'],directions:['Светлогорск'],exceptions:{'2026-12-09':null}},
    {...structuredClone(base),id:'empty',funnels:[],directions:['Светлогорск']},
  ];
  const deal={...state.deals[0],id:'test',funnel:0};state.deals=[deal];
  const draft={dealId:'test',funnel:'0',date:'2026-12-09',route:'Светлогорск',position:'09:00',actualStart:'09:00',windowStart:'09:00',windowEnd:'09:30',duration:30,address:'Адрес',installationDate:'',lat:'',lon:''};
  return {state,deal,draft};
}
test('физлица ID 0: график, маршрут дня вместо настроек и воронка одинаковы во всех списках',()=>{
  const {state,draft}=setup();
  assert.deepEqual(findSlot(draft,state).masterIds,['daily','physical']);
  assert.deepEqual(assignmentOptions(draft,state).map(m=>m.id),['physical','daily']);
  assert.deepEqual(candidates(draft,state).map(m=>m.id),['physical','daily']);
  assert.deepEqual(findSlot(draft,state).dayRouteMasterIds,['daily']);
  assert.match(assignmentError('legal',draft,state),/воронке/);
  assert.ok(findSlot(draft,state,null,['legal']).error);
  assert.ok(findSlot(draft,state,null,['other-day']).error);
  state.masters.find(m=>m.id==='daily').funnels=['6'];assert.deepEqual(findSlot(draft,state).masterIds,['physical']);
});
test('пустой список воронок не разрешает все; актуальная сделка приоритетнее старого значения выезда',()=>{
  const {state,deal,draft}=setup();deal.funnel='6';
  assert.deepEqual(findSlot(draft,state).masterIds,['legal']);
  assert.deepEqual(candidates(draft,state).map(m=>m.id),['legal']);
  assert.equal(eligible(state.masters.find(m=>m.id==='empty'),draft,deal),false);
  assert.equal(eligible(state.masters[0],{...draft,funnel:undefined}),false);
});
test('без направления: только резерв, график и занятость; воронка и личные направления не ограничивают',()=>{
  const {state,draft}=setup();draft.route='';
  state.masters.forEach(m=>{m.reserve=['legal','off','empty'].includes(m.id);});
  state.masters.find(m=>m.id==='empty').directions=[];
  assert.match(findSlot(draft,state).error,/маршрут/);
  assert.deepEqual(assignmentOptions(draft,state).map(m=>m.id),['legal','empty']);
  assert.deepEqual(candidates(draft,state).map(m=>m.id),['legal','empty']);
  state.bookings=[{...draft,id:'busy',masterIds:['legal'],status:'planned'}];
  assert.match(findSlot(draft,state).error,/маршрут/);
});
test('возврат Wialon проверяет воронку, а для заявки без направления допускает рабочий резерв',()=>{
  const {state,draft}=setup();state.masters[0].wialon='101';state.masters[0].reserve=true;
  const order={u:101,p:{r:{vt:unixTime(draft.date,'09:00')}}};
  assert.throws(()=>remoteAssignment(order,draft,state),{code:'WIALON_MASTER_UNAVAILABLE'});
  assert.equal(remoteAssignment(order,{...draft,route:''},state).masterId,'legal');
});

test('Резерв выбирается явно, доступны только свободные резервные мастера в смене',()=>{
  const {state,draft}=setup();
  for(const m of state.masters)m.reserve=['legal','off','other-day'].includes(m.id);
  draft.route='reserve';
  assert.deepEqual(findSlot(draft,state).masterIds,['legal','other-day']);
  assert.deepEqual(assignmentOptions(draft,state).map(m=>m.id),['legal','other-day']);
  state.bookings=[{...draft,id:'busy',masterIds:['legal'],status:'planned'}];
  assert.deepEqual(candidates(draft,state).map(m=>m.id),['other-day']);
  assert.match(findSlot({...draft,route:''},state).error,/маршрут/);
});

test('резерв 0 и 6 разделён, остальные воронки объединяют без дублей, выходной исключён',()=>{
 const {state,draft,deal}=setup();draft.route='reserve';
 for(const m of state.masters)m.reserveGroups=({legal:['6'],physical:['0'],daily:['0','6'],off:['0','6']})[m.id] || [];
 for(const funnel of [0,6,8,10]){
   draft.funnel=deal.funnel=funnel;
   const expected=funnel===0?['daily','physical']:funnel===6?['daily','legal']:['daily','legal','physical'];
   assert.deepEqual(findSlot(draft,state).masterIds,expected);
   assert.deepEqual(candidates(draft,state).map(m=>m.id).sort(),expected);
 }
});
