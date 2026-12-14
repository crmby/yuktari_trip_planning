import test from 'node:test';
import assert from 'node:assert/strict';
import {addressPoint,locality} from '../public/js/maps.js';
import {boundaries} from '../public/js/districts.js';

test('Адрес контакта и координаты Битрикс24',()=>{
  assert.deepEqual(addressPoint('Адрес|53.9;27.5'),{lat:53.9,lon:27.5});
  assert.deepEqual(addressPoint('Адрес|53.9;27.5|42'),{lat:53.9,lon:27.5});
  for(const value of ['Адрес','Адрес|0;0','Адрес|91;2'])assert.equal(addressPoint(value),null);
});
test('Районы Минска по тексту и по границам без названия района',()=>{
  assert.equal(boundaries.length,9);
  assert.deepEqual(locality('г. Минск, Московский р-н, ул. Алибекова'),{city:'Минск',district:'Московский'});
  assert.equal(locality('Минская область, Минский район').city,'');
  assert.equal(locality('Минск ул. Алибекова').city,'Минск');
  assert.equal(locality('Минск',{lat:53.865,lon:27.48}).district,'Московский');
  assert.equal(locality('',{lat:53.915,lon:27.45}).district,'Фрунзенский');
  assert.equal(locality('',{lat:53.9023,lon:27.5618}).district,'Центральный');
  assert.equal(locality('',{lat:52,lon:27}).city,'');
});

import {createAddressSearch} from '../public/js/addresses.js';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
const lookup=createAddressSearch(async name=>JSON.parse(gunzipSync(await readFile(new URL('../public/addresses/'+name+'.json.gz',import.meta.url)))));

test('Локальные подсказки Минска на русском, латинские и кириллические буквы номера равнозначны',async()=>{
  assert.equal((await lookup('Минск'))[0].label,'Минск');
  const hits=await lookup('Минск, Щорса 7a');
  assert.match(hits[0].label,/Минск, улица Щорса/);
  assert.ok(hits.every(hit=>!/[a-z]/i.test(hit.label) && hit.label.startsWith('Минск,')));
  const [a]=await lookup('Минск, ул. Щорса, 5А'),[b]=await lookup('Minsk, Щорса 5a');
  assert.ok(a.exact);assert.deepEqual(a,b);assert.ok(a.lat>53 && a.lon>27);
  assert.equal((await lookup('Минск, Щорса, 98765'))[0].numberMissing,true);
});
test('Адрес в обеих последовательностях, сокращения, корпус и подсказка для опечатки',async()=>{
  const [item]=await lookup('г. Минск, ул. Алибегова, 13/3');
  assert.ok(item.exact);assert.deepEqual((await lookup('улица Алибегова 13 корпус 3, Минск, Беларусь'))[0],item);
  const [suggestion]=await lookup('Минск, ул. Алибекова, 13/3');
  assert.match(suggestion.label,/Алибегова/);assert.ok(!suggestion.exact);
});
