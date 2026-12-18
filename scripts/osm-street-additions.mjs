// Дополнения к безымянным улицам после osm-index. Координаты в стотысячных долях градуса.
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
const file=id=>'public/addresses/'+id+'.json.gz';
const read=id=>JSON.parse(gunzipSync(readFileSync(file(id))));
const cities=read('cities');
const id=cities.findIndex(([name])=>name==='Давид-Городок');
const tile=cities[id][4],rows=read(tile);
// Схема пользователя и контуры зданий у OSM way 327202551.
const name='улица 8 Марта';
const numbers=[
  '1',2724712,5205777,'3',2724753,5205764,'5',2724793,5205756,'7',2724844,5205750,
  '9',2724894,5205744,'2',2724547,5205775,'4',2724578,5205765,'6',2724581,5205709,
  '8',2724616,5205722,'10',2724646,5205722,'12',2724615,5205757,'14',2724700,5205728,
  '16',2724724,5205724,'18',2724745,5205723,'20',2724774,5205719,'22',2724836,5205711,
  '24',2724876,5205689,'26',2724917,5205677,'28',2724952,5205672,'30',2724979,5205664,
  '32',2725009,5205657,'34',2725053,5205647,'36',2725091,5205641,'38',2725132,5205632,
  '40',2725173,5205634,'42',2725105,5205573,'44',2725066,5205579,'46',2725013,5205589,
  '48',2724963,5205576,'50',2724922,5205583,'52',2724888,5205594,'54',2724853,5205603
];
const estimates=['1','3','5','7','8','9','16','18','52'];
const street=[name,'вуліца 8 Сакавіка',2724862,5205724,numbers,estimates];
const existing=rows[id].find(row=>row[0]===name);
if(existing && JSON.stringify(existing)!==JSON.stringify(street))throw Error('Сверьте новые данные улицы 8 Марта с дополнением.');
if(!existing)rows[id].push(street);
writeFileSync(file(tile),gzipSync(JSON.stringify(rows),{level:9}));
