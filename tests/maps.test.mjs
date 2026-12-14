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
