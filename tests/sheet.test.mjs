import test from 'node:test';
import assert from 'node:assert/strict';
import {timeGroups,matchesFilter} from '../public/js/sheet.js';
import {normalizeHouse,conflicts,assignmentError,addDays} from '../public/js/planner.js';

test('Окна распределены по началу без потерь и повторов',()=>{
  const rows=['15:00','12:00','09:00','11:59','19:59','20:00','08:59'].map(windowStart=>({windowStart}));
  assert.deepEqual(timeGroups(rows).map(g=>g.rows.map(r=>r.windowStart)),[['09:00','11:59'],['12:00'],['15:00','19:59'],['08:59','20:00']]);
  assert.equal(addDays('2026-12-31',1),'2027-01-01');
  assert.equal(addDays('2027-01-01',-1),'2026-12-31');
});
test('Множественный отбор, нулевая воронка и отсутствие ограничений',()=>{
  assert.ok(matchesFilter(['0','6'],0));
  assert.ok(matchesFilter(['1','2'],['2']));
  assert.ok(matchesFilter([],[]));
  assert.equal(matchesFilter(['1','2'],['3']),false);
});
test('Корпус в адресе, квартира остаётся без изменений',()=>{
  assert.equal(normalizeHouse('Минск, Тестовая, 11/1, кв. 8/2'),'Минск, Тестовая, 11к1, кв. 8/2');
  assert.equal(normalizeHouse('дом 13 / 3'),'дом 13к3');
  assert.equal(normalizeHouse('11к1'),'11к1');
});
test('Пересечение не красит лист и продолжает блокировать ручное назначение',()=>{
  const date='2026-12-21',b={id:'a',date,duration:30,actualStart:'09:00',masterIds:['1'],manualAssignment:true};
  const state={deals:[],masters:[{id:'1',active:true,week:{1:{start:'09:00',end:'19:00'}}}],bookings:[b,{...b,id:'b'}]};
  assert.deepEqual(conflicts(b,state),[]);
  assert.match(assignmentError('1',b,state),/занят/);
});
