// Public OSM address data is loaded by region. The search string stays in the browser.
const names=new Map([['minsk','минск'],['gomel','гомель'],['hrodna','гродно'],['grodno','гродно'],['brest','брест'],['vitebsk','витебск'],['mogilev','могилев']]);
const compact=text=>text.toLowerCase().replace(/ё/g,'е').replace(/[.,;()]+/g,' ').replace(/\s+/g,' ').trim();
const numberKey=value=>value.toUpperCase().replace(/\s/g,'').replace(/[ABEKMHOPCTX]/g,c=>'АВЕКМНОРСТХ'['ABEKMHOPCTX'.indexOf(c)]);
function similar(left,right){
  if(left.length<6 || Math.abs(left.length-right.length)>1)return false;
  let i=0;
  while(i<left.length && left[i]===right[i])i++;
  return left.slice(i+Number(left.length>=right.length))===right.slice(i+Number(right.length>=left.length));
}
const streetKey=text=>compact(text).replace(/(?:^|\s)(?:улица|ул|вуліца|вул|пр-т|проспект|праспект|переулок|пер|завулак|шоссе|тракт|проезд|площадь|бульвар|б-р|просп)(?=\s|$)/gu,' ').replace(/\s+/g,' ').trim();
const point=(lon,lat)=>({lon:lon/1e5,lat:lat/1e5});
const categories={
  camp_site:'Кемпинг',resort:'База отдыха',hotel:'Гостиница',guest_house:'Гостевой дом',museum:'Музей',
  station:'Станция',bus_station:'Автовокзал',aerodrome:'Аэропорт',hospital:'Больница',clinic:'Клиника',
  pharmacy:'Аптека',school:'Школа',kindergarten:'Детский сад',university:'Университет',library:'Библиотека',
  shop:'Магазин',mall:'Торговый центр',supermarket:'Супермаркет',convenience:'Магазин',fuel:'АЗС',
  cafe:'Кафе',restaurant:'Ресторан',bank:'Банк',office:'Офис',park:'Парк',cinema:'Кинотеатр',theatre:'Театр'
};
const wordsOf=text=>compact(text).replace(/[^а-яіўa-z0-9]+/gu,' ').trim().replace(/тур база/g,'турбаза');
const cell=(lon,lat)=>Math.floor(lon*50)*10000+Math.floor(lat*50);
const meters=(p,x,y)=>Math.hypot((p.lon-x/1e5)*Math.cos(p.lat*Math.PI/180),(p.lat-y/1e5))*111320;
function placeResult([name,kind,x,y,address]){
  const category=categories[kind] || 'Объект';
  return {...point(x,y),poi:true,name,category,address,label:[name,address].filter(Boolean).join(', ')};
}
export function createAddressSearch(load){
  const cache=new Map();
  function get(name){
    if(!cache.has(name))cache.set(name,load(name).catch(error=>{cache.delete(name);throw error;}));
    return cache.get(name);
  }
  let cities,byName,ruralIndex;
  async function init(){
    if(cities)return;
    const rows=await get('cities');
    if(cities)return;
    byName=new Map();
    cities=rows.map(([name,alias,x,y,tile],id)=>{
      const city={id,label:name,...point(x,y),tile,keys:[...new Set([compact(name),compact(alias)])]};
      for(const key of city.keys){
        const other=byName.get(key);
        if(!other)byName.set(key,city);
        else if(other.id!==id && other.id!==0){
          other.ambiguous=true;
          (other.alternatives ||= []).push(id);
        }
      }
      return city;
    });
  }
  async function villageIndex(){
    if(ruralIndex)return ruralIndex;
    await init();
    const data=await get('rural');
    if(ruralIndex)return ruralIndex;
    const near=new Map(),towns=new Map();
    for(const [id,rows] of Object.entries(data)){
      const city=cities[id];
      if(!city)continue;
      const points=rows.map(([number,x,y,approx])=>{
        const p={...point(x,y),number,house:true,rural:true,approximate:Boolean(approx),label:city.label+', дом '+number};
        const key=cell(p.lon,p.lat);
        if(!near.has(key))near.set(key,[]);
        near.get(key).push(p);
        return p;
      });
      towns.set(city.id,points);
    }
    return ruralIndex={near,towns};
  }
  async function nearby(p){
    const {near}=await villageIndex(),key=cell(p.lon,p.lat),items=[];
    for(const dx of [-10000,0,10000])for(const dy of [-1,0,1])items.push(...near.get(key+dx+dy) || []);
    return items;
  }
  async function streets(address){
    await init();
    let text=compact(address.replace(/(?:^|[\s,])(?:кв(?:артира)?|офис)\.?\s*[\d/-]+.*$/iu,''));
    text=text.replace(/(?:^|\s)(?:беларусь|беларусь республика|belarus|республика беларусь|г|город|д[её]ревня|аг|пос[её]лок|[0-9]{6})(?=\s|$)/gu,' ').replace(/\s+/g,' ').trim();
    if(!text)return [];
    const words=text.replace(/^(?:[а-яіў-]+(?:ский|кая) (?:область|район|р-н)\s+)+/u,'')
      .replace(/^(?:д|веска)\s+(?=[а-яіў])/u,'').split(' ');
    let city;
    for(let i=0;i<words.length && !city;i++){
      for(let n=Math.min(4,words.length-i);n>0;n--){
        const key=words.slice(i,i+n).join(' ');
        const found=byName.get(names.get(key)||key);
        if(found && (i===0 || n+i===words.length || found.id===0)){
          city=found;words.splice(i,n);break;
        }
      }
    }
    const suggestions=city ? [] : cities.filter(c=>c.keys.some(k=>k.startsWith(text))).slice(0,5);
    if(city && !words.length){
      if(city.id!==0 && city.tile!=null){
        const directory=await villageIndex().catch(()=>null);
        if(directory?.towns.has(city.id))return [{...city,village:true}];
      }
      return [city];
    }
    const target=city || cities[0];
    const rest=words.join(' ').replace(/(?:^|\s)[а-я-]+(?:ский|кая) (?:область|район|р-н)(?=\s|$)/gu,' ').trim();
    const house=rest.match(/(?:^|\s)(?:дом\s*|д\s*)?(\d+\s*[а-яa-z]?(?:\s*(?:\/|корпус|корп|к)\s*\d+[а-яa-z]?)?)$/iu);
    const number=house?numberKey(house[1].replace(/\s*(?:корпус|корп|к)\s*(?=\d)/iu,'/')):'';
    const street=streetKey(house?rest.slice(0,house.index):rest);
    if(city && !street && number){
      const options=[];
      const directory=await villageIndex().catch(()=>null);
      for(const id of new Set([city.id,...city.alternatives || []])){
        for(const p of directory?.towns.get(id) || []){
          if(p.number.replace(/К(?=\d)/g,'/')===number)options.push({...p});
        }
      }
      if(city.tile!=null){
        const rows=(await get(city.tile))[city.id];
        for(const [name,,,,points] of rows){
          for(let i=0;i<points.length;i+=3){
            if(points[i].replace(/К(?=\d)/g,'/')!==number)continue;
            options.push({...point(points[i+1],points[i+2]),label:city.label+', '+name+', '+points[i],house:true});
            break;
          }
          if(options.length>=7)break;
        }
      }
      if(options.length){
        if(options.length===1 && options[0].rural && !options[0].approximate && !city.ambiguous)options[0].exact=true;
        return options.slice(0,7);
      }
      return [{...city,label:city.label+', дом '+number,manualHouse:true,numberMissing:true}];
    }
    if(street.length<2 || target.tile==null)return city?[city]:suggestions;
    const rows=(await get(target.tile))[target.id];
    const matches=[];
    for(const [name,alias,x,y,points] of rows){
      const keys=[streetKey(name),streetKey(alias)];
      const approximate=!keys.some(k=>k.includes(street));
      if(approximate && !keys.some(k=>similar(k,street)))continue;
      const exact=keys.includes(street);
      const score=approximate?3:exact?0:keys.some(k=>k.startsWith(street))?1:2;
      const base=target.label+', '+name;
      const streetResult={...point(x,y),label:base,score,street:true,numberMissing:Boolean(number)};
      if(!number || (!exact && !approximate)){matches.push(streetResult);continue;}
      let found=false;
      for(let i=0;i<points.length;i+=3){
        const value=points[i];
        const variant=value.replace(/К(?=\d)/g,'/');
        if(!variant.startsWith(number))continue;
        const full=variant===number;
        if(full)found=true;
        matches.push({...point(points[i+1],points[i+2]),label:base+', '+value,score:full?(approximate?0:-2):1,house:true,exact:full && !!city && !approximate && !city.ambiguous});
      }
      if(!found)matches.push(streetResult);
    }
    matches.sort((a,b)=>a.score-b.score || a.label.length-b.label.length || a.label.localeCompare(b.label,'ru'));
    if(matches.filter(m=>m.exact).length>1)for(const m of matches)m.exact=false;
    return [...suggestions,...matches].slice(0,7);
  }
  let catalog;
  function places(){
    return catalog ||= buildCatalog().catch(error=>{catalog=null;throw error;});
  }
  async function buildCatalog(){
    const data=await get('places');
    const index=new Map(),near=new Map();
    function add(map,key,id){
      if(!map.has(key))map.set(key,[]);
      map.get(key).push(id);
    }
    const rows=[];
    for(const [id,[name,type,x,y,,alias]] of data.entries()){
      if(id && id%4096===0)await new Promise(resolve=>setTimeout(resolve,0));
      const title=wordsOf(name),terms=wordsOf([title,alias,categories[type]].join(' '));
      for(const prefix of new Set(terms.split(' ').map(w=>w.slice(0,2))))add(index,prefix,id);
      add(near,cell(x/1e5,y/1e5),id);
      rows.push({title,terms});
    }
    return {rows,data,index,near};
  }
  async function search(address){
    const results=await streets(address);
    const query=wordsOf(address);
    if(query.length<3 || results.some(r=>r.exact) || results[0]?.rural || results[0]?.numberMissing)return results;
    const {rows,data,index}=await places().catch(()=>({}));
    if(!rows)return results;
    const words=query.split(' ').filter(w=>w.length>1);
    const ids=new Set(words.flatMap(w=>index.get(w.slice(0,2)) || [])),hits=[];
    for(const id of ids){
      const {title,terms}=rows[id];
      const tokens=terms.split(' ');
      const matches=w=>tokens.some(t=>t.startsWith(w));
      const exact=words.some(matches);
      const fuzzy=!exact && words.length===1 && tokens.some(t=>similar(query,t));
      if(!exact && !fuzzy)continue;
      if(!fuzzy && !words.every(w=>matches(w) || wordsOf(data[id][4]).split(' ').some(t=>t.startsWith(w))))continue;
      const tourist=['camp_site','resort','hotel','guest_house'].includes(data[id][1]);
      const rank=tourist && title.split(' ').includes(query)?-1:title===query?0:title.startsWith(query)?1:title.includes(query)?2:fuzzy?5:3;
      hits.push({id,rank});
    }
    hits.sort((a,b)=>a.rank-b.rank || rows[a.id].title.length-rows[b.id].title.length);
    const objects=hits.slice(0,6).map(h=>placeResult(data[h.id]));
    const preferTourism=results[0]?.tile===null && hits[0]?.rank===-1 && !/^(?:деревня|д\.)\s/iu.test(address);
    if(!results.length || preferTourism || hits[0]?.rank<=0 && results[0]?.label.toLowerCase()!==query)return [...objects,...results].slice(0,8);
    return [...results.slice(0,objects.length?3:7),...objects].slice(0,8);
  }
  search.nearby=nearby;
  search.reverse=async p=>{
    await init();
    const key=cell(p.lon,p.lat),ids=new Set();
    let house,street,place;
    for(const item of await nearby(p).catch(()=>[])){
      const distance=meters(p,item.lon*1e5,item.lat*1e5);
      if(distance<40 && (!house || distance<house.distance))house={...item,distance};
    }
    if(house && house.distance<6)return house;
    const [grid,poi]=await Promise.all([get('grid'),places().catch(()=>null)]);
    for(const dx of [-10000,0,10000])for(const dy of [-1,0,1]){
      for(const id of grid[key+dx+dy] || [])ids.add(id);
      for(const id of poi?.near.get(key+dx+dy) || []){
        const row=poi.data[id],distance=meters(p,row[2],row[3]);
        if(distance<35 && (!place || distance<place.distance))place={...placeResult(row),distance};
      }
    }
    await Promise.all([...ids].map(async id=>{
      const town=cities[id],rows=(await get(town.tile))[id];
      for(const [name,,x,y,points] of rows){
        const d=meters(p,x,y);
        if(d<120 && (!street || d<street.distance))street={label:town.label+', '+name,distance:d,street:true};
        for(let i=0;i<points.length;i+=3){
          const distance=meters(p,points[i+1],points[i+2]);
          if(distance<75 && (!house || distance<house.distance))house={label:town.label+', '+name+', '+points[i],distance,house:true};
        }
      }
    }));
    if(place && (!house || place.distance<house.distance && house.distance>20))return place;
    return house || street || null;
  };
  return search;
}
export const searchAddress=createAddressSearch(async name=>{
  const response=await fetch('/addresses/'+name+'.json');
  if(!response.ok)throw Error('Не удалось загрузить справочник адресов. Укажите точку вручную.');
  return response.json();
});
