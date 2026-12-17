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
export function createAddressSearch(load){
  const cache=new Map();
  function get(name){
    if(!cache.has(name))cache.set(name,load(name).catch(error=>{cache.delete(name);throw error;}));
    return cache.get(name);
  }
  let cities,byName;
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
        else if(other.id!==id && other.id!==0)other.ambiguous=true;
      }
      return city;
    });
  }
  return async function search(address){
    await init();
    let text=compact(address.replace(/(?:^|[\s,])(?:кв(?:артира)?|офис)\.?\s*[\d/-]+.*$/iu,''));
    text=text.replace(/(?:^|\s)(?:беларусь|беларусь республика|belarus|республика беларусь|г|город|д[её]ревня|аг|пос[её]лок|[0-9]{6})(?=\s|$)/gu,' ').replace(/\s+/g,' ').trim();
    if(!text)return [];
    const words=text.split(' ');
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
    if(city && !words.length)return [city];
    const target=city || cities[0];
    const rest=words.join(' ').replace(/(?:^|\s)[а-я-]+(?:ский|кая) (?:область|район|р-н)(?=\s|$)/gu,' ').trim();
    const house=rest.match(/(?:^|\s)(?:дом\s*|д\s*)?(\d+\s*[а-яa-z]?(?:\s*(?:\/|корпус|корп|к)\s*\d+[а-яa-z]?)?)$/iu);
    const number=house?numberKey(house[1].replace(/\s*(?:корпус|корп|к)\s*(?=\d)/iu,'/')):'';
    const street=streetKey(house?rest.slice(0,house.index):rest);
    if(street.length<2)return city?[city]:suggestions;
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
  };
}
export const searchAddress=createAddressSearch(async name=>{
  const response=await fetch('/addresses/'+name+'.json');
  if(!response.ok)throw Error('Не удалось загрузить справочник адресов. Укажите точку вручную.');
  return response.json();
});
