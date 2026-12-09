import test from 'node:test';
import assert from 'node:assert/strict';
import {mapConcurrent} from '../src/bitrix/concurrency.js';

test('пул ограничивает нагрузку, не ждёт медленную строку для следующей и сохраняет порядок',async()=>{
 let release,active=0,maximum=0;const gate=new Promise(resolve=>release=resolve),started=[];
 const done=mapConcurrent([0,1,2,3],2,async value=>{started.push(value);maximum=Math.max(maximum,++active);if(value===0)await gate;active--;return value;});
 await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(started,[0,1,2,3]);assert.equal(maximum,2);
 release();assert.deepEqual(await done,[0,1,2,3]);assert.deepEqual(await mapConcurrent([],4,()=>assert.fail()),[]);
});

test('после ошибки пул не запускает новые чтения',async()=>{
 const started=[];await assert.rejects(mapConcurrent([0,1,2,3,4],2,async value=>{started.push(value);throw new Error('test failure');}),/test failure/);
 assert.ok(started.length<=2);
});
