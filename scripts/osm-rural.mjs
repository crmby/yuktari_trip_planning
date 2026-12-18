// Build after osm-villages. All points use longitude/latitude in 1e-5 degrees.
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
const cities=JSON.parse(gunzipSync(readFileSync('public/addresses/cities.json.gz')));
const {rural,places}=JSON.parse(readFileSync(process.argv[2],'utf8'));
const villages=new Set(places.filter(p=>['village','hamlet'].includes(p[2]))
  .map(p=>Math.round(p[3]/100)+':'+Math.round(p[4]/100)));
const normalize=s=>s.toLowerCase().replace(/ё/g,'е').replace(/^(?:д\.|деревня|веска|аг\.)\s*/u,'').trim();
const cells=new Map(),output={};
const cell=(x,y)=>Math.floor(x/5000)*10000+Math.floor(y/5000);
for(const [id,[ru,be,x,y]] of cities.entries()){
  if(!villages.has(x+':'+y))continue;
  const key=cell(x,y);
  if(!cells.has(key))cells.set(key,[]);
  cells.get(key).push({id,x,y,names:[normalize(ru),normalize(be)]});
}
function add(id,number,x,y,approximate){
  const rows=output[id] ||= [];
  if(rows.some(([n,a,b])=>number===n && Math.hypot((a-x)*0.59,b-y)<12))return;
  rows.push([number,x,y,Number(approximate)]);
}
for(const [place,raw,x,y] of rural){
  const number=raw.toUpperCase().replace(/\s/g,'').replace(/[ABEKMHOPCTX]/g,c=>'АВЕКМНОРСТХ'['ABEKMHOPCTX'.indexOf(c)]);
  if(!/^\d{1,5}[А-Я]?(?:[К/-]\d+[А-Я]?)?$/u.test(number))continue;
  const name=normalize(place),key=cell(x,y),possible=[];
  for(const dx of [-10000,0,10000])for(const dy of [-1,0,1]){
    for(const town of cells.get(key+dx+dy) || []){
      if(name && !town.names.includes(name))continue;
      const distance=Math.hypot((town.x-x)*0.59,town.y-y);
      if(distance<(name?2500:600))possible.push({id:town.id,distance});
    }
  }
  possible.sort((a,b)=>a.distance-b.distance);
  if(!possible.length || possible[1]?.distance<possible[0].distance+200)continue;
  add(possible[0].id,number,x,y,!name);
}
// Заценье, Логойский район. Номера со схемы пользователя, точки на контурах OSM.
const village=cities.findIndex(([ru,,x,y])=>ru==='Заценье' && x===2816244 && y===5438643);
if(village<0)throw Error('Проверьте положение деревни Заценье перед обновлением.');
const outlines=[
  ['1',2815237,5438654],['2',2815254,5438627],['3',2815325,5438662],['4',2815325,5438632],
  ['5',2815385,5438662],['6',2815371,5438637],['8',2815461,5438667],['12',2815562,5438673],
  ['14',2815701,5438620],['15',2815694,5438676],['24',2816015,5438683],['24А',2816077,5438686],
  ['26',2816140,5438684],['26Б',2816185,5438686],['27',2816134,5438662],['29',2816172,5438663],
  ['33',2816148,5438481],['34',2816108,5438434],['34А',2816258,5438591]
];
// Ориентиры без подтверждённого контура требуют явного выбора.
const estimates=[
  ['7',2815419,5438624],['9',2815480,5438622],['9А',2815490,5438605],['13',2815618,5438688],
  ['21К1',2815933,5438801],['21К2',2815946,5438755],['21К4',2815895,5438699],['23',2816010,5438654],
  ['30К1',2816485,5438604],['30К2',2816462,5438546],['34Б',2816185,5438512]
];
for(const row of outlines)add(village,...row,false);
for(const row of estimates)add(village,...row,true);
writeFileSync('public/addresses/rural.json.gz',gzipSync(JSON.stringify(output),{level:9}));
const rows=Object.values(output).flat();
console.log({towns:Object.keys(output).length,houses:rows.length,approximate:rows.filter(r=>r[3]).length});
