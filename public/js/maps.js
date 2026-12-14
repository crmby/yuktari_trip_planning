import {boundaries} from './districts.js';
import {validDate,masterIds,addressPoint} from './planner.js';

export {addressPoint};
// Count ray crossings across all boundary segments, including inner rings.
function contains(lines,{lat,lon}){
  let inside=false;
  for(const line of lines)for(let i=1;i<line.length;i++){
    const [x,y]=line[i-1],[u,v]=line[i];
    if((y>lat)!==(v>lat) && lon<x+(u-x)*(lat-y)/(v-y))inside=!inside;
  }
  return inside;
}
export function locality(address,point){
  const text=String(address || '');
  const district=point && boundaries.find(([,lines])=>contains(lines,point))?.[0];
  if(district)return {city:'Минск',district};
  const city=/(?:^|[,\s])(?:г\.?\s*)?(?:Минск|Мінск|Minsk)(?=[,\s]|$)/iu.test(text)?'Минск':'';
  const match=city && text.match(/(Заводской|Ленинский|Московский|Октябрьский|Партизанский|Первомайский|Советский|Фрунзенский|Центральный)\s+(?:район|р-н)/iu)?.[1];
  return {city,district:match?match[0].toUpperCase()+match.slice(1).toLowerCase():''};
}
let library;
async function leaflet(){
  if(window.L)return window.L;
  library ||= new Promise((resolve,reject)=>{
    const script=document.createElement('script');script.src='/vendor/leaflet/leaflet.js';
    script.onload=()=>resolve(window.L);script.onerror=()=>{library=null;reject(Error('Не удалось загрузить карту.'));};document.head.append(script);
  });return library;
}
async function search(query){
  const response=await fetch('https://photon.komoot.io/api/?'+new URLSearchParams({q:query,limit:'6',lat:'53.9',lon:'27.56'}),{signal:AbortSignal.timeout(10000),referrerPolicy:'no-referrer'});
  if(!response.ok)throw Error('Поиск адреса временно недоступен.');
  const data=await response.json();return (data.features || []).filter(f=>f.geometry?.type==='Point');
}
const label=f=>[f.properties.city || f.properties.town || f.properties.village,f.properties.district,f.properties.street || f.properties.name,f.properties.housenumber,f.properties.country].filter(Boolean).join(', ');
export function setupMaps({field,notify,escape,masterNames,state,api,live}){
  const $=s=>document.querySelector(s);let addressMap,addressMarker,sheetMap,points,searchGeneration=0,mapGeneration=0;
  async function make(id){const L=await leaflet(),map=L.map(id).setView([53.9,27.56],11);L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>'}).addTo(map);return map;}
  function choose(address,lat,lon){field('address').value=address;field('lat').value=String(lat);field('lon').value=String(lon);field('address').dispatchEvent(new Event('input',{bubbles:true}));if(addressMarker)addressMarker.remove();addressMarker=window.L.circleMarker([lat,lon],{radius:9}).addTo(addressMap);addressMap.setView([lat,lon],17);}
  let addressLoading;
  async function showAddressMap(){try{
    if(!$('#address-map-panel').hidden && addressMap){addressMap.invalidateSize();return;}
    $('#address-map-panel').hidden=false;$('#address-map-query').value=field('address').value;
    addressLoading ||= make('address-map');
    addressMap=await addressLoading;
    if($('#view-booking').hidden){$('#address-map-panel').hidden=true;return;}
    addressMap.invalidateSize();
    addressMap.off('click');addressMap.on('click',event=>{const address=field('address').value.trim();if(!address){notify('Сначала найдите или введите адрес.',true);return;}choose(address,event.latlng.lat,event.latlng.lng);});
    addressMarker?.remove();addressMap.setView([53.9,27.56],11);
    const lat=Number(field('lat').value),lon=Number(field('lon').value);if(field('lat').value && field('lon').value){
      addressMarker=window.L.circleMarker([lat,lon],{radius:9}).addTo(addressMap);
      addressMap.setView([lat,lon],17);
    }
  }catch(error){addressLoading=null;notify(error.message,true);}}
  $('#address-map-toggle').addEventListener('click',async()=>{
    await showAddressMap();$('#address-map-query').value=field('address').value;$('#address-map-query').focus();
  });
  field('address').form.addEventListener('reset',()=>{searchGeneration++;});
  $('#address-map-query').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();$('#address-map-search').click();}});
  $('#address-map-search').addEventListener('click',async()=>{const generation=++searchGeneration,query=$('#address-map-query').value.trim();if(!query)return;
    try{const results=await search(query);if(generation!==searchGeneration)return;const container=$('#address-map-results');container.replaceChildren();if(!results.length){container.textContent='Адрес не найден. Уточните город, улицу и дом.';return;}
      for(const feature of results){const button=document.createElement('button');button.type='button';button.className='button';button.textContent=label(feature);button.onclick=()=>{choose(label(feature),feature.geometry.coordinates[1],feature.geometry.coordinates[0]);container.replaceChildren();};container.append(button);}
    }catch(error){notify(error.message,true);}
  });
  // Editing plain text invalidates the previous point; a selected map result restores it.
  field('address').addEventListener('input',event=>{if(event.isTrusted){field('lat').value='';field('lon').value='';addressMarker?.remove();}});
  async function show(){
    const date=$('#map-date').value,generation=++mapGeneration;if(!validDate(date)){$('#reload-sheet-map').disabled=false;notify('Выберите дату обслуживания.',true);return;}
    $('#reload-sheet-map').disabled=true;$('#sheet-map-status').textContent='Загружаем выезды…';
    try{
      sheetMap ||= await make('sheet-map');sheetMap.invalidateSize();points?.remove();points=window.L.featureGroup().addTo(sheetMap);
      let bookings=[],deals=[];
      if(live()){
        let cursor='',pages=0;do{const page=await api('/calendar?'+new URLSearchParams({date,...(cursor?{cursor}:{})}));if(generation!==mapGeneration)return;bookings.push(...page.bookings);deals.push(...page.deals);cursor=page.next || '';if(++pages>300)throw Error('Слишком много выездов для карты.');}while(cursor);
      }else{bookings=state().bookings;deals=state().deals;}
      let shown=0,missing=0;
      const pins=new Map();
      for(const b of bookings){const deal=deals.find(d=>d.id===b.dealId);if(b.date!==date || b.status==='cancelled' || !deal)continue;
        const point=addressPoint(deal.addressValue) || (b.lat && b.lon?{lat:Number(b.lat),lon:Number(b.lon)}:null);
        if(locality(b.address,point).city!=='Минск')continue;
        if(!point){missing++;continue;}
        const key=point.lat+','+point.lon;
        const pin=pins.get(key) || {point,assigned:true,entries:[]};
        const ids=masterIds(b);
        if(!ids.length)pin.assigned=false;
        pin.entries.push('<strong>'+escape(b.address)+'</strong><br>'+escape(b.windowStart+'–'+b.windowEnd)+'<br>'+escape(ids.length?masterNames(ids):'Ожидает назначения'));
        pins.set(key,pin);shown++;
      }
      for(const {point,assigned,entries} of pins.values()){
        window.L.circleMarker([point.lat,point.lon],{radius:9,color:assigned?'#239851':'#dfaa00'}).addTo(points).bindPopup(entries.join('<hr>'));
      }
      if(shown)sheetMap.fitBounds(points.getBounds(),{padding:[25,25],maxZoom:16});
      $('#sheet-map-status').textContent='Показано выездов: '+shown+(missing?'. Без координат: '+missing+'. Выберите точку при редактировании адреса.':'');
    }catch(error){notify(error.message,true);}finally{if(generation===mapGeneration)$('#reload-sheet-map').disabled=false;}
  }
  $('#show-sheet-map').addEventListener('click',()=>{$('#map-date').value=$('#sheet-date').value;$('#sheet-map-dialog').showModal();void show();});
  $('#reload-sheet-map').addEventListener('click',show);
  return showAddressMap;
}
