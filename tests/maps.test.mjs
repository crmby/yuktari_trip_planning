import test from 'node:test';
import assert from 'node:assert/strict';
import {addressPoint,locality,setupMaps} from '../public/js/maps.js';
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

test('Названия и категории объектов, одноимённые базы и обратный поиск',async()=>{
  const results=await lookup('Лосвидо');
  assert.match(results[0].label,/Турбаза.*Герасимово/);
  assert.ok(results.some(r=>r.label.includes('Прудники')));
  assert.deepEqual((await lookup('тур база Лосвидо'))[0],results[0]);
  assert.equal((await lookup.reverse(results[0])).label,results[0].label);
  assert.match((await lookup('Национальная библиотека'))[0].label,/библиотека Беларуси, Минск/);
  assert.equal(await lookup.reverse({lat:0,lon:0}),null);
});

test('Клик по карте обновляет адрес, сохраняет точные координаты, учитывает последний клик и ввод',async t=>{
  class Element extends EventTarget {
    value=''; children=[];
    setAttribute(){} removeAttribute(){} replaceChildren(){this.children=[];}
    append(child){this.children.push(child);}
  }
  const fields={address:new Element(),lat:new Element(),lon:new Element(),dealId:{value:'101'}};
  fields.address.form=new Element();
  let click,move;
  const markers=new Map();
  const map={setView(){return this;},invalidateSize(){},off(){},on(event,fn){if(event==='click')click=fn;else move=fn;},
    getCenter:()=>({lat:54.38662,lng:28.15385}),getZoom:()=>17,getBounds:()=>({contains:()=>true}),
    latLngToContainerPoint:([lat,lon])=>({x:lon*1e5,y:lat*1e5})};
  const layer=()=>({addTo(){return this;},remove(){},clearLayers(){markers.clear();}});
  const old=globalThis.fetch;
  t.after(()=>{delete globalThis.window;delete globalThis.document;globalThis.fetch=old;});
  globalThis.window={L:{map:()=>map,tileLayer:layer,circleMarker:layer,layerGroup:layer,divIcon:opts=>opts,
    marker:(_,opts)=>({on(event,fn){markers.set(opts.icon.html.textContent,fn);return layer();}})}};
  globalThis.document={querySelector:()=>new Element(),createElement:()=>new Element()};
  globalThis.fetch=async url=>({ok:true,json:async()=>JSON.parse(gunzipSync(await readFile(new URL('../public'+url+'.gz',import.meta.url))))});
  const deal={id:'101',title:'Минская обл. - Борисовский р-н район - д. Ганцевичи - ул. Гагарина, дом 1, квартира 7'};
  const show=setupMaps({field:key=>fields[key],notify:assert.fail,state:()=>({deals:[deal]})});
  await show();
  assert.match(fields.address.value,/Борисовский район, д. Ганцевичи, улица Гагарина, 1$/);
  assert.equal(+fields.lat.value,54.49726);
  const panel=new Element();panel.hidden=true;
  document.querySelector=selector=>selector==='#address-map-panel'?panel:new Element();
  fields.address.value='Минск, Щорса 5А';
  fields.lat.value=fields.lon.value='';
  await show();
  assert.equal(fields.address.value,'Минск, Щорса 5А');
  assert.ok(+fields.lat.value<54);
  const [house]=await lookup('Минск, Щорса 5А'),[place]=await lookup('Лосвидо');
  const pin=p=>click({latlng:{lat:p.lat+0.00001,lng:p.lon}});
  await pin({lat:54.06354,lon:27.69962});
  assert.equal(fields.address.value,'Острошицкий Городок, Пролетарская улица, 15');
  await Promise.all([pin(place),pin(house)]);
  assert.equal(fields.address.value,house.label);
  assert.equal(+fields.lat.value,house.lat+0.00001);
  assert.equal(+fields.lon.value,house.lon);
  const pending=pin(place);
  fields.address.value='Мой адрес';
  fields.address.dispatchEvent(new Event('input'));
  await pending;
  assert.equal(fields.address.value,'Мой адрес');
  await move();markers.get('5')();
  assert.equal(fields.address.value,'Заценье, дом 5');
  assert.equal(+fields.lon.value,28.15385);
  fields.address.value='деревня Заценье, дом 999';
  await pin({lat:54.386,lon:28.16});
  assert.equal(fields.address.value,'деревня Заценье, дом 999');
  assert.equal(+fields.lon.value,28.16);
  await pin({lat:0,lon:0});
  assert.equal(fields.address.value,'');
  fields.address.value='Новый адрес';
  fields.address.dispatchEvent(new Event('input'));
  assert.equal(+fields.lat.value,0.00001);
});
test('Заценье ищется без улицы, точка деревни не выдаётся за дом',async()=>{
  for(const query of ['деревня Заценье, дом 5','д. Заценье, 5','Заценье 5','Зацэнне, д. 5','Минская область, Логойский район, д. Заценье, 5']){
    const [item]=await lookup(query);
    assert.equal(item.label,'Заценье, дом 5');
    assert.ok(item.house && item.exact);
    assert.equal(item.lat,54.38662);assert.equal(item.lon,28.15385);
    assert.equal((await lookup.reverse(item)).label,item.label);
  }
  const [estimate]=await lookup('Заценье 21 корпус 2');
  assert.ok(estimate.approximate && !estimate.exact);
  assert.equal(estimate.label,'Заценье, дом 21К2');
  assert.equal((await lookup('Заценье 999'))[0].manualHouse,true);
});

test('Дома без улиц в разных населённых пунктах, обратный поиск и неоднозначные номера',async()=>{
  for(const query of ['д. Узборье, дом 140А','Золотеево 6','Задощенье 143']){
    const [house]=await lookup(query);
    assert.ok(house.rural && house.exact);
    assert.equal((await lookup.reverse(house)).label,house.label);
    assert.ok((await lookup.nearby(house)).some(p=>p.label===house.label));
  }
  const choices=await lookup('Подгорье 12');
  assert.ok(choices.length>1 && choices.every(p=>!p.exact));
  assert.ok((await lookup('Узборье'))[0].village);
});

test('Ганцевичи различаются по типу, району и области, выбор сохраняется при вводе улицы',async()=>{
  const towns=await lookup('Ганцевичи');
  assert.equal(towns.length,8);
  assert.equal(new Set(towns.map(t=>t.qualified)).size,8);
  const village=towns.find(t=>t.district==='Борисовский район');
  const [address]=await lookup(village.qualified+', Гагарина 1');
  assert.ok(address.exact);
  assert.equal(address.lon,28.14893);
  assert.equal((await lookup.reverse(address)).label,address.label);
  assert.ok((await lookup('Ганцевичи Гагарина 1')).every(p=>!p.exact));
  assert.equal((await lookup('Минская область, Ганцевичи')).length,2);
});

test('Давид-Городок, варианты улицы 8 Марта, номера на карте и приблизительные точки',async()=>{
  for(const query of ['Давид городок улица 8-ое марта','Давид-Городок, ул. 8 марта','Давид‑Городок, улица Восьмого Марта']){
    assert.equal((await lookup(query))[0].label,'Давид-Городок, улица 8 Марта');
  }
  const [home]=await lookup('Давид городок, 8-е марта, 24');
  assert.ok(home.exact);
  assert.equal((await lookup.reverse(home)).label,home.label);
  const houses=(await lookup.nearby(home)).filter(h=>h.label.includes('8 Марта'));
  assert.equal(houses.length,32);
  assert.equal(houses.filter(h=>h.approximate).length,9);
  const [estimate]=await lookup('Давид-Городок, 8 Марта, 5');
  assert.ok(estimate.approximate && !estimate.exact);
});

test('Поиск и выбор номера на улицах других городов и в Острошицком Городке',async()=>{
  for(const query of ['Острошицкий городок, Пролетарская, дом 15, квартира','Минск, Щорса 5А','Давид Городок, Калинина 25']){
    const [house]=await lookup(query);
    assert.ok(house.exact);
    assert.ok((await lookup.nearby(house)).some(h=>h.label===house.label));
    assert.equal((await lookup.reverse(house)).label,house.label);
  }
});
