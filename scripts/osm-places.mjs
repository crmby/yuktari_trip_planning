// Build the POI catalogue and spatial index against the published address tiles.
import {readFileSync,writeFileSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
const file=name=>'public/addresses/'+name+'.json.gz';
const read=name=>JSON.parse(gunzipSync(readFileSync(file(name))));
const save=(name,data)=>writeFileSync(file(name),gzipSync(JSON.stringify(data),{level:9}));
const cities=read('cities'),grid=new Map(),buildings=new Map(),pois=[],seen=new Set();
const cell=(x,y,size)=>Math.floor(x/size)*10000+Math.floor(y/size);
const dist=(a,b,x,y)=>((a-x)*.59)**2+(b-y)**2;
function nearby(map,key,visit){
  for(const dx of [-10000,0,10000])for(const dy of [-1,0,1]){
    const list=map.get(key+dx+dy);
    if(list)for(const item of list)visit(item);
  }
}
function index(id,x,y,house){
  const key=cell(x,y,2000);
  if(!grid.has(key))grid.set(key,new Set());
  grid.get(key).add(id);
  if(!house)return;
  const small=cell(x,y,100);
  if(!buildings.has(small))buildings.set(small,[]);
  buildings.get(small).push(house);
}
for(const tile of new Set(cities.map(c=>c[4]).filter(id=>id!=null))){
  for(const [id,rows] of Object.entries(read(tile)))for(const [street,,x,y,points] of rows){
    index(+id,x,y);
    for(let i=0;i<points.length;i+=3){
      index(+id,points[i+1],points[i+2],[+id,street,points[i],points[i+1],points[i+2]]);
    }
  }
}
save('grid',Object.fromEntries([...grid].map(([key,set])=>[key,[...set]])));
// Separate the campsite near Gerasimovo from the similarly named resort in Prudniki.
pois.push(['Турбаза «Лосвидо»','camp_site',3003043,5536029,'Витебский район, Мазоловский сельсовет, 1, у д. Герасимово','Лосвидо турбаза база отдыха кемпинг Losvido Витебск']);
const {objects}=JSON.parse(readFileSync(process.argv[2],'utf8'));
for(const [name,type,x,y,city,street,number,alias] of objects){
  if(!name.trim() || name.length>180 || !/[а-яёіўa-z]/iu.test(name))continue;
  const key=name.toLowerCase()+'|'+cell(x,y,25);
  if(seen.has(key))continue;
  seen.add(key);
  let nearest,score=28**2;
  nearby(buildings,cell(x,y,100),row=>{
    const d=dist(row[3],row[4],x,y);
    if(d<score && (!number || row[2]===number)){score=d;nearest=row;}
  });
  let town=city,road=street,house=number;
  if(nearest){
    town=cities[nearest[0]][0];road=nearest[1];house=nearest[2];
  }else{
    let best=Infinity;
    nearby(grid,cell(x,y,2000),id=>{
      const [ru,be,a,b]=cities[id],d=dist(a,b,x,y);
      if(city && city!==be && city!==ru)return;
      if(d<best){best=d;town=ru;}
    });
  }
  if(type==='resort' && /Лосвидо/i.test(name)){town='Городокский район, д. Прудники';road=house=null;}
  const address=[town,road,house].filter(Boolean).join(', ');
  pois.push([name,type,x,y,address,alias||'']);
}
save('places',pois);
console.log('Objects:',pois.length,'cells:',grid.size);
