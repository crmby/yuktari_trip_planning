import test from 'node:test';
import assert from 'node:assert/strict';
import {accessFor,accessRows,SECTIONS} from '../src/bitrix/access.js';

const state=()=>({masters:[{id:'m1',bitrixUserId:'8',name:'Анна'},{id:'m2',bitrixUserId:'9',name:'Борис'},{id:'duplicate',bitrixUserId:'8',name:'Анна'},{id:'deleted',bitrixUserId:'10',name:'Удалён',deletedAt:'2026-12-03'},{id:'manual',source:'manual',name:'Ручной мастер'}],access:[]});

test('мастера Битрикс24 без индивидуальных прав являются мастерами по умолчанию',()=>{
 const s=state();
 assert.deepEqual(accessRows(s).map(row=>[row.userId,row.role]),[['8','master'],['9','master']]);
 assert.deepEqual(accessFor({id:'8',isAdmin:false},s),{role:'master',sections:['sheet','booking','schedule','masters'],portalAdmin:false});
 for(const id of ['10','11','manual'])assert.equal(accessFor({id,isAdmin:false},s).role,'none');
 assert.deepEqual(s.access,[]);
});

test('индивидуальные ограничения важнее роли по умолчанию, администратор портала сохраняет все права',()=>{
 const s=state();s.access=[{userId:'8',name:'Прежнее имя',role:'master',sections:['schedule','masters']}];
 assert.equal(accessRows(s)[0].name,'Анна');assert.equal(accessRows(s)[0].role,'master');assert.deepEqual(accessRows(s)[0].sections,['schedule','masters']);
 assert.deepEqual(accessFor({id:'8'},s).sections,['schedule','masters']);
 s.access[0].sections=[];assert.deepEqual(accessFor({id:'8'},s).sections,[]);
 assert.equal(accessFor({id:'8',isAdmin:true},s).portalAdmin,true);assert.deepEqual(accessFor({id:'8',isAdmin:true},s).sections,SECTIONS);
 s.access.push({userId:'12',name:'Существующий админ',role:'admin',sections:[]});
 assert.ok(accessRows(s).some(row=>row.userId==='12'));assert.equal(accessFor({id:'12'},s).role,'admin');
});
