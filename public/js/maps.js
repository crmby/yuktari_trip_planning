import {searchAddress} from './addresses.js';
import {boundaries} from './districts.js';
import {validDate,masterIds,addressPoint,normalizeHouse} from './planner.js';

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
export function setupMaps({field,notify,escape,masterNames,state,api,live}){
  const $=s=>document.querySelector(s);let addressMap,addressMarker,sheetMap,points,searchGeneration=0,mapGeneration=0;
  async function make(id){const L=await leaflet(),map=L.map(id).setView([53.9,27.56],11);L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>'}).addTo(map);return map;}
  const input=field('address'),results=$('#address-map-results'),hint=$('#address-hint');
  let numbers,numberGeneration=0;
  async function drawNumbers(){
    const generation=++numberGeneration;
    numbers.clearLayers();
    if(addressMap.getZoom()<16)return;
    const {lat,lng}=addressMap.getCenter();
    const bounds=addressMap.getBounds();
    const items=await searchAddress.nearby({lat,lon:lng},bounds).catch(()=>[]);
    if(generation!==numberGeneration)return;
    const occupied=new Set();
    for(const p of items){
      const position=[p.lat,p.lon];
      if(!bounds.contains(position))continue;
      if(addressMap.getZoom()<19){
        const {x,y}=addressMap.latLngToContainerPoint(position);
        const key=Math.floor(x/32)+':'+Math.floor(y/22);
        if(occupied.has(key))continue;
        occupied.add(key);
      }
      const label=document.createElement('span');
      label.textContent=p.number;
      const icon=window.L.divIcon({className:'village-number'+(p.approximate?' approximate':''),html:label,iconSize:[24,18]});
      window.L.marker(position,{icon,title:p.label+(p.approximate?' (ориентир)':''),bubblingMouseEvents:false})
        .on('click',()=>choose(p.label,p)).addTo(numbers);
    }
  }
  let timer,addressLoading,selection=-1,matchedAddress='',manualPin=false;
  function cancel(){
    clearTimeout(timer);searchGeneration++;results.replaceChildren();selection=-1;
    input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');
  }
  function mark({lat,lon},exact){
    addressMarker?.remove();
    addressMarker=window.L.circleMarker([lat,lon],{radius:9,color:exact?'#0075ff':'#b77a04',fillOpacity:exact?0.65:0.1}).addTo(addressMap);
    addressMap.setView([lat,lon],exact?Math.max(17,addressMap.getZoom()):16);
  }
  function choose(address,p){
    cancel();
    input.value=address=normalizeHouse(address);field('lat').value=String(p.lat);field('lon').value=String(p.lon);
    matchedAddress=address;manualPin=!address;
    mark(p,true);hint.textContent='Точка выбрана. При сохранении выезда она запишется в контакт.';
    if(p.approximate)hint.textContent='Положение дома приблизительное. Проверьте точку перед сохранением.';
    input.dispatchEvent(new Event('change',{bubbles:true}));
  }
  function preview(p){
    if(p.manualHouse || p.village || p.tile===null){addressMarker?.remove();addressMap.setView([p.lat,p.lon],16);}
    else if(p.street || p.house || p.poi)mark(p,false);
    else {addressMarker?.remove();addressMap.setView([p.lat,p.lon],12);}
  }
  function suggest(items){
    for(const [index,p] of items.entries()){
      const button=document.createElement('button');
      button.type='button';button.className='button';button.textContent=p.label;
      if(p.detail){
        const detail=document.createElement('small');
        button.textContent=p.type+' '+p.label;
        detail.textContent=p.detail;
        button.append(detail);
      }else if((p.rural || p.approximate) && !p.exact){
        const detail=document.createElement('small');
        detail.textContent=(p.approximate?'Ориентир · ':'')+p.lat.toFixed(5)+', '+p.lon.toFixed(5);
        button.append(detail);
      }else if(p.poi){
        const detail=document.createElement('small');
        button.textContent=p.name;
        detail.textContent=[p.category,p.address].filter(Boolean).join(' · ');
        button.append(detail);
      }
      button.id='address-option-'+index;button.setAttribute('role','option');button.tabIndex=-1;
      button.addEventListener('pointerdown',e=>e.preventDefault());
      button.onclick=()=>{
        if(p.house || p.poi){choose(p.label,p);return;}
        cancel();preview(p);input.value=p.numberMissing?input.value:(p.qualified || p.label)+', ';input.focus();
        hint.textContent=p.manualHouse?'Поставьте точку на нужном доме.':p.village || p.tile===null?'Введите номер дома или выберите его на карте.':p.street?'Добавьте номер дома или поставьте точку вручную.':'Укажите улицу и дом.';
      };
      results.append(button);
    }
    input.setAttribute('aria-expanded',String(items.length>0));
  }
  async function lookup(fromContact){
    const query=input.value.trim(),generation=searchGeneration;
    if(query.length<2)return;
    hint.textContent='Ищем адрес…';
    try{
      const items=await searchAddress(query);
      if(generation!==searchGeneration || input.value.trim()!==query)return;
      const best=items[0];
      if(!best){hint.textContent='Адрес не найден. Проверьте город и улицу или поставьте точку вручную.';return;}
      if(best.exact){
        choose(input.value,best);
        hint.textContent=fromContact?'Дом найден по адресу контакта. Проверьте точку на карте.':'Дом найден. Проверьте точку на карте.';
        return;
      }
      preview(best);
      if(best.rural || best.approximate){
        hint.textContent=best.approximate?'Дом отмечен приблизительно. Проверьте и выберите точку.':'Выберите нужный дом на карте или в списке.';
        if(document.activeElement===input)suggest(items);
        return;
      }
      hint.textContent=best.manualHouse?'Показан населённый пункт. Номер дома отсутствует на карте. Поставьте точку на нужном доме.':best.numberMissing?'Дом не найден. Показана улица. Уточните адрес или поставьте точку вручную.':'Выберите адрес или объект из списка.';
      if(document.activeElement===input)suggest(items);
    }catch(error){if(generation===searchGeneration)hint.textContent=error.message;}
  }
  async function locate({latlng}){
    cancel();
    const generation=searchGeneration,p={lat:latlng.lat,lon:latlng.lng},typed=input.value.trim();
    matchedAddress=input.value=field('lat').value=field('lon').value='';
    mark(p,true);
    hint.textContent='Определяем адрес…';
    const [result,manual]=await Promise.all([
      searchAddress.reverse(p).catch(()=>null),
      /\d/.test(typed)?searchAddress(typed).then(rows=>rows[0]).catch(()=>null):null
    ]);
    if(generation!==searchGeneration || input.value)return;
    if(manual?.numberMissing && Math.hypot((manual.lon-p.lon)*0.59,manual.lat-p.lat)<0.025){
      choose(typed,p);
      hint.textContent='Номер дома указан вручную. Проверьте выбранную точку.';
      return;
    }
    if(!result){
      choose('',p);
      hint.textContent='Адрес рядом не найден. Введите его вручную для выбранной точки.';
      return;
    }
    choose(result.label,p);
    if(result.approximate)return;
    hint.textContent='До ближайшего '+(result.house?'дома':result.street?'ориентира улицы':'объекта')+' около '+Math.round(result.distance)+' м. Проверьте адрес. Точка сохранится в месте клика.';
  }
  async function showAddressMap(){
    if(!$('#address-map-panel').hidden && addressMap){addressMap.invalidateSize();return;}
    $('#address-map-panel').hidden=false;
    manualPin=false;
    cancel();
    const generation=searchGeneration;
    try{
      addressLoading ||= make('address-map');
      addressMap=await addressLoading;
      if($('#view-booking').hidden){$('#address-map-panel').hidden=true;return;}
      addressMap.invalidateSize();
      if(!numbers){
        numbers=window.L.layerGroup().addTo(addressMap);
        addressMap.on('moveend',drawNumbers);
      }
      addressMap.off('click');addressMap.on('click',locate);
      if(generation!==searchGeneration)return;
      addressMarker?.remove();addressMap.setView([53.9,27.56],11);
      const point=addressPoint('|'+field('lat').value+';'+field('lon').value);
      if(point){
        matchedAddress=input.value;mark(point,true);
        hint.textContent='Показана точка из контакта.';
      }else if(input.value.trim())await lookup(true);
      else if(state){
        const deal=state().deals.find(d=>d.id===field('dealId').value);
        const title=deal?.title?.trim() || '';
        if(!/(?:^|[,\s])дом\s+\d/iu.test(title))return;
        const [item]=await searchAddress(title);
        if(generation!==searchGeneration || input.value || !item?.house || !item.exact)return;
        choose(item.label,item);
        hint.textContent='Адрес найден по названию сделки. Проверьте точку перед сохранением.';
      }
    }catch(error){addressLoading=null;notify(error.message,true);}
  }
  input.form.addEventListener('reset',()=>{cancel();manualPin=false;matchedAddress='';hint.textContent='';});
  input.addEventListener('input',()=>{
    if(manualPin){
      cancel();hint.textContent='Введённый адрес относится к выбранной точке.';
      if(input.value.trim())return;
      manualPin=false;
    }
    cancel();matchedAddress='';field('lat').value='';field('lon').value='';
    addressMarker?.remove();hint.textContent='';
    if(input.value.trim().length>=2)timer=setTimeout(()=>lookup(false),220);
  });
  input.addEventListener('keydown',event=>{
    if(event.key==='Escape'){cancel();return;}
    const items=[...results.children];
    if(event.key==='Enter'){
      event.preventDefault();
      if(items.length)items[Math.max(0,selection)].click();
      else if(!matchedAddress){cancel();void lookup(false);}
      return;
    }
    if(!items.length || !['ArrowUp','ArrowDown'].includes(event.key))return;
    event.preventDefault();
    selection=(selection+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;
    items.forEach((b,i)=>b.setAttribute('aria-selected',String(i===selection)));
    input.setAttribute('aria-activedescendant',items[selection].id);
    items[selection].scrollIntoView({block:'nearest'});
  });
  input.addEventListener('focus',()=>{
    if(!manualPin && !matchedAddress && input.value.trim().length>=2 && !results.children.length){cancel();timer=setTimeout(()=>lookup(false),180);}
  });
  input.addEventListener('blur',()=>{results.replaceChildren();input.setAttribute('aria-expanded','false');});
  async function show(){
    const date=$('#map-date').value,generation=++mapGeneration;if(!validDate(date)){$('#reload-sheet-map').disabled=false;notify('Выберите дату обслуживания.',true);return;}
    $('#reload-sheet-map').disabled=true;$('#sheet-map-status').textContent='Загружаем выезды…';
    try{
      sheetMap ||= await make('sheet-map');sheetMap.invalidateSize();points?.remove();points=window.L.featureGroup().addTo(sheetMap);
      let bookings=[],deals=[];
      if(live()){
        let cursor='',pages=0;do{const page=await api('/calendar?'+new URLSearchParams({date,view:'map',...(cursor?{cursor}:{})}));if(generation!==mapGeneration)return;bookings.push(...page.bookings);deals.push(...page.deals);cursor=page.next || '';if(++pages>300)throw Error('Слишком много выездов для карты.');}while(cursor);
      }else{bookings=state().bookings;deals=state().deals;}
      let shown=0,missing=0;
      const pins=new Map();
      for(const b of bookings){const deal=deals.find(d=>d.id===b.dealId);if(b.date!==date || b.status==='cancelled' || !deal)continue;
        let point=addressPoint(deal.addressValue) || (b.lat && b.lon?{lat:Number(b.lat),lon:Number(b.lon)}:null);
        if(locality(b.address,point).city!=='Минск')continue;
        if(!point){
          const [match]=await searchAddress(b.address).catch(()=>[]);
          if(generation!==mapGeneration)return;
          if(!match?.exact){missing++;continue;}
          point=match;
        }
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
