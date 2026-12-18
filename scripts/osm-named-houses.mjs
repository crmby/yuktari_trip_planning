// В OSM встречаются жилые здания с номером в name и без addr:housenumber.
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
const file=k=>'public/addresses/'+k+'.json.gz';
const read=k=>JSON.parse(gunzipSync(readFileSync(file(k))));
const save=(key,data)=>writeFileSync(file(key),gzipSync(JSON.stringify(data),{level:9}));
const {lines,numbered}=JSON.parse(readFileSync(process.argv[2],'utf8'));
const cities=read('cities'),grid=read('grid'),extra={};
const cell=(x,y)=>Math.floor(x/2000)*10000+Math.floor(y/2000);
const segments=new Map(),roads=new Map();
function add(map,key,value){
  if(!map.has(key))map.set(key,[]);
  map.get(key).push(value);
}
for(const tile of new Set(cities.map(c=>c[4]).filter(k=>k!=null))){
  for(const [id,rows] of Object.entries(read(tile)))for(const [name,,x,y,points] of rows){
    add(roads,name,{id:Number(id),x,y,numbers:new Set(points.filter((_,i)=>i%3===0))});
  }
}
for(const [name,line] of lines){
  if(!roads.has(name))continue;
  for(let i=2;i<line.length;i+=2){
    const [a,b,c,d]=line.slice(i-2,i+2);
    if(Math.abs(c-a)>4000 || Math.abs(d-b)>4000)continue;
    const segment={name,a,b,c,d};
    for(let x=Math.floor((Math.min(a,c)-80)/2000);x<=Math.floor((Math.max(a,c)+80)/2000);x++)
      for(let y=Math.floor((Math.min(b,d)-45)/2000);y<=Math.floor((Math.max(b,d)+45)/2000);y++)
        add(segments,x*10000+y,segment);
  }
}
function distance(x,y,{a,b,c,d}){
  const u=(c-a)*.59,v=d-b,p=(x-a)*.59,q=y-b;
  const t=Math.min(1,Math.max(0,(p*u+q*v)/(u*u+v*v || 1)));
  return Math.hypot(p-u*t,q-v*t);
}
// Подтверждены схемой пользователя у перекрёстка с Первомайской.
const verified=new Set(['13','15','17','19','20','22']);
for(const [n,x,y] of numbered){
  const key=cell(x,y),near=new Map();
  for(const s of segments.get(key) || []){
    const d=distance(x,y,s);
    if(d<40 && d<(near.get(s.name) ?? Infinity))near.set(s.name,d);
  }
  const checked=x>=2769870 && x<=2769985 && y>=5406320 && y<=5406375 && verified.has(n) && near.has('Пролетарская улица');
  const [first,second]=checked?[['Пролетарская улица',near.get('Пролетарская улица')]]:[...near].sort((a,b)=>a[1]-b[1]);
  if(!first)continue;
  const [name,d]=first;
  if(!checked && second && second[1]-d<9)continue;
  const [best,other]=roads.get(name).map(road=>({road,d:Math.hypot((road.x-x)*.59,road.y-y)}))
    .filter(r=>r.d<1600).sort((a,b)=>a.d-b.d);
  if(!best || other && other.d-best.d<300 || best.road.numbers.has(n))continue;
  const {id}=best.road;
  const rows=extra[id] ||= [];
  const previous=rows.findIndex(row=>row[0]===name && row[1]===n);
  if(previous>=0){
    if(!checked && rows[previous][4]===0)continue;
    if(checked)rows.splice(previous,1);
  }
  rows.push([name,n,x,y,Number(!checked)]);
  const ids=grid[key] ||= [];
  if(!ids.includes(id))ids.push(id);
}
save('named',extra);
save('grid',grid);
console.log({towns:Object.keys(extra).length,buildings:Object.values(extra).flat().length});
