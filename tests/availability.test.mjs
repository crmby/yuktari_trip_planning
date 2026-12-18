import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../public/js/bridge.js';
import { findSlot, routeDiagnostics } from '../public/js/planner.js';
import { createReadJobs } from '../src/bitrix/read-jobs.js';

test('направление дня, воронка 10 и полчаса в окне 09–12 при редактировании',()=>{
  const date='2026-12-21';
  const draft={dealId:'1',date,route:'81',address:'Тест',lat:'',lon:'',position:'09:00',windowStart:'09:00',windowEnd:'12:00',duration:30};
  const master={id:'m',name:'Мастер',active:true,week:{1:{start:'09:00',end:'18:00'}},directions:[],routeOverrides:{[date]:['81']},funnels:['10']};
  const reservation={date,masterIds:['m'],bookingId:'self',actualStart:'09:00',duration:180};
  const state={bookings:[],reservations:[reservation],deals:[{id:'1',funnel:10}],masters:[master],routeOptions:[{id:'81'}]};
  const reason=checked=>routeDiagnostics(draft,state,'self',checked).join('');
  assert.equal(findSlot(draft,state,'self').actualStart,'09:00');
  assert.match(reason(false),/занятость ещё не проверена/);
  assert.equal(reason(true),'');
  reservation.bookingId='other';
  assert.ok(findSlot(draft,state,'self').error);
  assert.match(reason(true),/дороги/);
  reservation.duration=30;
  assert.equal(findSlot(draft,state,'self').actualStart,'10:00');
  master.funnels=['0'];
  assert.ok(findSlot(draft,state,'self').error);
  assert.match(reason(false),/воронка «10»/);
  master.exceptions={[date]:null};
  assert.match(reason(true),/нет рабочей смены/);
});

test('потерянный ответ занятости повторно запрашивается по тому же ID, запись не повторяется',async t=>{
  const original=globalThis.fetch, paths=[];
  t.after(()=>{globalThis.fetch=original;});
  const jobId='a'.repeat(36);
  globalThis.fetch=async path=>{
    paths.push(path);
    if(paths.length===1)return Response.json({jobId},{status:202});
    if(paths.length===3)return Response.json({data:{revision:7}});
    throw new Error('network');
  };
  assert.deepEqual(await api('/wialon/availability'),{revision:7});
  assert.deepEqual(paths,['/api/wialon/availability','/api/read-jobs/'+jobId,'/api/read-jobs/'+jobId]);
  await assert.rejects(api('/wialon/availability'),{message:'Нет ответа сервера приложения.'});
  await assert.rejects(api('/bookings',{}),/сохранения/);
  assert.equal(paths.length,5);
});

test('пять открытых форм за минуту не исчерпывают очередь задач',async()=>{
  let now=0;
  const jobs=createReadJobs({now:()=>now});
  for(;now<60000;now+=2000){
    for(let i=0;i<5;i++){
      const req={headers:{'x-vibe-authorization':'Bearer vibe_session_test'+i}};
      const {body}=jobs.start(req,'/api/wialon/availability',async()=>({status:200}));
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(jobs.poll(req,body.jobId).status,200);
      assert.equal(jobs.poll(req,body.jobId).status,200);
    }
  }
});
