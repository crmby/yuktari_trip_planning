// Append settlements without indexed streets. Existing tile and grid IDs stay stable.
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
const file='public/addresses/cities.json.gz';
const cities=JSON.parse(gunzipSync(readFileSync(file))).filter(row=>row[4]!=null);
const {places,districts}=JSON.parse(readFileSync(process.argv[2],'utf8'));
const known=new Set(cities.map(([, ,x,y])=>x+':'+y));
const initial=cities.length;
for(const [be,ru,type,x,y] of places){
  if(!['village','hamlet'].includes(type))continue;
  const lon=Math.round(x/100),lat=Math.round(y/100),key=lon+':'+lat;
  if(known.has(key))continue;
  known.add(key);
  cities.push([ru || be,be,lon,lat,null]);
}
const metadata=new Map();
for(const [,,type,x,y,district,region] of places){
  if(type==='suburb')continue;
  metadata.set(Math.round(x/100)+':'+Math.round(y/100),[
    type==='city'||type==='town'?'г.':'д.',districts[district] || district || '',districts[region] || region || ''
  ]);
}
for(const town of cities)town.splice(5,3,...(metadata.get(town[2]+':'+town[3]) || []));
writeFileSync(file,gzipSync(JSON.stringify(cities),{level:9}));
console.log({added:cities.length-initial,total:cities.length});
