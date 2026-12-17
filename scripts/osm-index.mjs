// Build address tiles for offline search from OpenStreetMap (ODbL 1.0).
import {gzipSync} from 'node:zlib';
import {locality} from '../public/js/maps.js';
import fs from 'node:fs';
const {places,streets,houses}=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const round=x=>Math.round(x/100);
const dist=(a,b,x,y)=>((a-x)*.59)**2+(b-y)**2;
const ru=s=>s && /^[^a-zіёў]*$/iu.test(s.replaceAll('ё','е')) && /[а-я]/iu.test(s);
const locations=new Map(),roads=new Map(),clusters=new Map(),cities=[];
function add(map,key,row){if(!map.has(key))map.set(key,[]);map.get(key).push(row);}
for(const [be,name,type,x,y] of places){
 if(type==='suburb'||!ru(name||be))continue;
 const row={be,name:name||be,x,y,type,rows:new Map()};
 cities.push(row);
 for(const key of new Set([be,name].filter(Boolean)))add(locations,key,row);
 add(clusters,Math.floor(x/1000000)*1000+Math.floor(y/1000000),row);
}
const minsk=locations.get('Минск')[0];
function nearMinsk(x,y){return x>273300000&&x<278500000&&y>537600000&&y<540600000;}
function closest(items,x,y,max){
 let best;
 for(const p of items||[]){const d=dist(p.x,p.y,x,y);if(d<max){best=p;max=d;}}
 return best;
}
function city(place,x,y){
 if(nearMinsk(x,y)&&locality('',{lat:y/1e7,lon:x/1e7}).city)return minsk;
 const explicit=closest(locations.get(place),x,y,1800000**2);
 if(explicit)return explicit;
 const key=Math.floor(x/1000000)*1000+Math.floor(y/1000000);
 let best,score=Infinity;
 for(const i of [-1000,0,1000])for(const j of [-1,0,1])for(const p of clusters.get(key+i+j)||[]){
  if(p===minsk)continue;
  const d=dist(p.x,p.y,x,y);
  const limit=({city:900000,town:440000,village:190000,hamlet:100000})[p.type];
  if(d<limit**2 && d<score){score=d;best=p;}
 }
 return best;
}
for(const [be,name,x,y] of streets){
 if(!ru(name))continue;
 add(roads,be,{x,y,name});
}
function street(town,name,alias,x,y){
 if(!town.rows.has(name))town.rows.set(name,[name,alias===name?'':alias,round(x),round(y),new Map()]);
 return town.rows.get(name);
}
for(const [place,be,raw,x,y,translation] of houses){
 const number=raw.trim().toUpperCase().replace(/\s/g,'').replace(/[ABEKMHOPCTX]/g,c=>'АВЕКМНОРСТХ'['ABEKMHOPCTX'.indexOf(c)]);
 if(!/^\d[0-9А-Я/-]{0,13}$/u.test(number))continue;
 const town=city(place,x,y);
 if(!town)continue;
 const name=translation||closest(roads.get(be),x,y,800000**2)?.name||be;
 if(!ru(name))continue;
 const row=street(town,name,be,x,y);
 const prev=row[4].get(number);
 if(!prev || !prev[2])row[4].set(number,[round(x),round(y),!!place]);
}
for(const [be,name,x,y] of streets){
 if(!ru(name)||!/(улица|переулок|проспект|проезд|шоссе|тракт|площадь|бульвар|набережная|аллея)/iu.test(name))continue;
 const town=city('',x,y);if(town)street(town,name,be,x,y);
}
const folder='public/addresses/';
fs.mkdirSync(folder,{recursive:true});
const index=[];
let tile={},tileId=0,count=0,total=0;
function save(key,data){const bytes=gzipSync(JSON.stringify(data),{level:9});fs.writeFileSync(folder+key+'.json.gz',bytes);total+=bytes.length;}
function flush(){if(!count)return;save(tileId++,tile);count=0;tile={};}
cities.sort((a,b)=>a===minsk?-1:b===minsk?1:b.rows.size-a.rows.size);
let buildings=0;
for(const p of cities){
 if(!p.rows.size)continue;
 const id=index.length;
 index.push([p.name,p.be,round(p.x),round(p.y),tileId]);
 tile[id]=[...p.rows.values()].map(([name,be,x,y,points])=>{
  count+=points.size+1;buildings+=points.size;
  return [name,be,x,y,[...points].flatMap(([number,[lon,lat]])=>[number,lon,lat])];
 });
 if(count>=20000||p===minsk)flush();
}
flush();save('cities',index);
console.log({towns:index.length,buildings,total,tileId,minsk:minsk.rows.size});
