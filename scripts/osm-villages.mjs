// Append settlements without indexed streets. Existing tile and grid IDs stay stable.
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
const file='public/addresses/cities.json.gz';
const cities=JSON.parse(gunzipSync(readFileSync(file))).filter(row=>row[4]!=null);
const {places}=JSON.parse(readFileSync(process.argv[2],'utf8'));
const known=new Set(cities.map(([, ,x,y])=>x+':'+y));
const initial=cities.length;
for(const [be,ru,type,x,y] of places){
  if(!['village','hamlet'].includes(type))continue;
  const lon=Math.round(x/100),lat=Math.round(y/100),key=lon+':'+lat;
  if(known.has(key))continue;
  known.add(key);
  cities.push([ru || be,be,lon,lat,null]);
}
writeFileSync(file,gzipSync(JSON.stringify(cities),{level:9}));
console.log({added:cities.length-initial,total:cities.length});
