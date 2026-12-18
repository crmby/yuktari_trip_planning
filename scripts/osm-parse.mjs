// Offline conversion of Geofabrik OSM PBF with sorted DenseNodes. See docs/ADDRESSES.md.
import fs from 'node:fs';
import {inflateSync} from 'node:zlib';
const file=fs.readFileSync(process.argv[2]);
const read=b=>{let n=0,f=1,c;do{c=b[b.i++];n+=(c&127)*f;f*=128;}while(c>=128);return n};
const delta=b=>{const n=read(b);return n%2?-(n+1)/2:n/2};
function fields(b,visit){
  b.i=0;
  while(b.i<b.length){
    const t=read(b),id=t>>3;
    if((t&7)===2){const n=read(b),start=b.i;b.i+=n;visit(id,b.subarray(start,start+n));}
    else if(!(t&7))visit(id,read(b));
    else throw Error('wire '+t);
  }
}
function obj(b){const a=[];fields(b,(k,v)=>a[k]=v);return a}
const chunks=[],places=[],streets=[],houses=[],objects=[],rural=[];
const numbered=[],lines=[],districts={};
const numberInName=t=>!t['addr:housenumber'] && ['house','detached','residential','apartments'].includes(t.building) &&
  /^\d{1,4}[а-я]?(?:[к/-]\d+[а-я]?)?$/iu.test(t.name || '');
const namedObject=t=>(t.name || t['name:ru']) &&
 (t.tourism || t.amenity || t.shop || t.leisure || t.office || t.healthcare || t.historic ||
  t.railway==='station' || t.aeroway==='aerodrome' || t.building==='commercial' || t.landuse==='recreation_ground');
function dense(group,strings){
 const a=obj(group),ids=a[1],lat=a[8],lon=a[9],tags=a[10]||Buffer.alloc(0);
 ids.i=lat.i=lon.i=tags.i=0;let id=0,x=0,y=0,i=0;
 const data=new Float64Array(ids.length*3);
 while(ids.i<ids.length){
   id+=delta(ids);x+=delta(lon);y+=delta(lat);
   data[i++]=id;data[i++]=x;data[i++]=y;
   if(tags.i>=tags.length)continue;
   if(tags[tags.i]===0){tags.i++;continue;}
   const t={};let k;
   while(k=read(tags))t[strings[k]]=strings[read(tags)];
   collect(t,x,y);
 }
 chunks.push({last:id,data:data.slice(0,i)});
}
function collect(t,x,y){
 if(namedObject(t)){
   const kind=t.tourism || t.amenity || t.shop || t.leisure || t.healthcare || t.railway || t.aeroway || (t.office?'office':'other');
   objects.push([t['name:ru']||t.name,kind,Math.round(x/100),Math.round(y/100),t['addr:city'],t['addr:street:ru']||t['addr:street'],t['addr:housenumber'],t['alt_name:ru']||t['short_name:ru']]);
 }
 if(t.place && t.name && ['city','town','village','hamlet','suburb'].includes(t.place))places.push([t.name,t['name:ru'],t.place,x,y,t['addr:district'],t['addr:region']]);
 if(t.highway && t.name && t['name:ru'])streets.push([t.name,t['name:ru'],x,y]);
 if(t['addr:housenumber'] && t['addr:street'])houses.push([t['addr:city']||'',t['addr:street'],t['addr:housenumber'],x,y,t['addr:street:ru']]);
 if(t['addr:housenumber'] && !t['addr:street'])rural.push([t['addr:place']||t['addr:city']||'',t['addr:housenumber'],Math.round(x/100),Math.round(y/100)]);
}
function pos(id){
 let l=0,h=chunks.length;
 while(l<h){const mid=(l+h)>>1;if(chunks[mid].last<id)l=mid+1;else h=mid;}
 const data=chunks[l]?.data;if(!data)return;
 l=0;h=data.length/3;
 while(l<h){const mid=(l+h)>>1;if(data[3*mid]<id)l=mid+1;else h=mid;}
 if(data[l*3]===id)return [data[l*3+1],data[l*3+2]];
}
function way(group,strings){
 const a=obj(group),keys=a[2],values=a[3],refs=a[8];if(!keys||!refs)return;
 const t={};keys.i=values.i=refs.i=0;
 while(keys.i<keys.length)t[strings[read(keys)]]=strings[read(values)];
 const road=t.highway && t.name && t['name:ru'],number=numberInName(t);
 if(!namedObject(t) && !road && !t['addr:housenumber'] && !number)return;
 const coords=[];
 let id=0,x=0,y=0,n=0,first;
 while(refs.i<refs.length){id+=delta(refs);if(first===id)break;first??=id;const p=pos(id);if(p){x+=p[0];y+=p[1];n++;if(road)coords.push(Math.round(p[0]/100),Math.round(p[1]/100));}}
 if(road && n>1)lines.push([t['name:ru'],coords]);
 if(number && n>=3)numbered.push([t.name.toUpperCase(),Math.round(x/n/100),Math.round(y/n/100)]);
 if(n)collect(t,Math.round(x/n),Math.round(y/n));
}
function district(group,strings){
 const a=obj(group),keys=a[2],values=a[3];if(!keys||!values)return;
 const t={};keys.i=values.i=0;
 while(keys.i<keys.length)t[strings[read(keys)]]=strings[read(values)];
 if(t.boundary==='administrative' && t['name:ru'] && ['4','6'].includes(t.admin_level)){
   for(const name of [t.name,t['name:be']])if(name)districts[name]=t['name:ru'];
 }
}
for(let i=0;i<file.length;){
 const len=file.readUInt32BE(i);i+=4;const header=obj(file.subarray(i,i+len));i+=len;
 const block=obj(file.subarray(i,i+header[3]));i+=header[3];if(header[1].toString()!=='OSMData')continue;
 const raw=block[1]||inflateSync(block[3]),strings=[];
 fields(raw,(k,v)=>{
  if(k===1)fields(v,(_,s)=>strings.push(s.toString()));
  if(k===2)fields(v,(g,entity)=>{if(g===2)dense(entity,strings);if(g===3)way(entity,strings);if(g===4)district(entity,strings)});
  if(k===17 && v!==100)throw Error('granularity');
 });
}
console.log(chunks.length,places.length,streets.length,houses.length,houses.filter(h=>h[0]).length,houses.filter(h=>h[5]).length);
fs.writeFileSync(process.argv[3],JSON.stringify({places,streets,houses,objects,rural,lines,numbered,districts}));
