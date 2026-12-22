import { createHash } from 'node:crypto';
import { addressPoint, eligible, assignmentError, masterIds, minutes } from '../../public/js/planner.js';
import { WialonError } from './client.js';

export const COMPATIBILITY_FIELD='logistics_order_compatibility';
const id=value=>/^[1-9]\d{0,14}$/.test(String(value || ''));
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const bookingLabel=(portal,bookingId)=>'yuktari_'+digest([portal,bookingId]).slice(0,32);
export function coordinates(addressValue) {
  const point=addressPoint(addressValue);
  return point ? {y:point.lat,x:point.lon} : null;
}
// App dates are fixed in Minsk (UTC+3); never use the host machine timezone.
export const unixTime=(date,clock)=>Date.parse(`${date}T${clock}:00+03:00`)/1000;
export function candidates(booking,state) {
  const deal=state.deals?.find(deal=>deal.id===booking.dealId);
  return state.masters.filter(master=>eligible(master,booking,deal) && !assignmentError(master.id,booking,state));
}
export function mappedUnits(masters,state) {
  if (!masters.length) throw new WialonError('WIALON_NO_CANDIDATES','Сейчас нет подходящих свободных мастеров.');
  return masters.map(master=>{
    if (!id(master.wialon)) throw new WialonError('WIALON_MAPPING_REQUIRED','Укажите ID объекта Wialon для каждого подходящего мастера.');
    if (state.masters.filter(m=>!m.deletedAt && String(m.wialon)===String(master.wialon)).length!==1) throw new WialonError('WIALON_MAPPING_AMBIGUOUS','Один объект Wialon связан с несколькими мастерами. Исправьте сопоставление.');
    return String(master.wialon);
  });
}
export function mergeCompatibility(raw, label, include) {
  let profile={};
  if (raw) try { profile=JSON.parse(raw); } catch { throw new WialonError('WIALON_PROFILE_INVALID','Не удалось прочитать требования объекта. Существующее поле не изменено.'); }
  if (!profile || Array.isArray(profile) || typeof profile!=='object' || (profile.unitRequirements!==undefined && (!profile.unitRequirements || typeof profile.unitRequirements!=='object' || Array.isArray(profile.unitRequirements))) || (profile.unitRequirements?.values!==undefined && (!Array.isArray(profile.unitRequirements.values) || profile.unitRequirements.values.some(v=>typeof v!=='string')))) throw new WialonError('WIALON_PROFILE_INVALID','Неизвестный формат требований объекта; поле не изменено.');
  const values=(profile.unitRequirements?.values || []).filter(v=>v!==label);
  if (include) values.push(label);
  return JSON.stringify({...profile,unitRequirements:{...profile.unitRequirements,values:[...new Set(values)]}});
}
export function orderPayload(booking,deal,label,resourceId) {
  const point=coordinates(deal.addressValue);
  if (!point) throw new WialonError('WIALON_COORDINATES_REQUIRED','Для отправки в Wialon выберите точку на карте в заявке и сохраните выезд повторно.');
  if (deal.productsUnavailable) throw new WialonError('WIALON_PRODUCTS_UNAVAILABLE','Услуги сделки временно недоступны. Загрузите сделку и сохраните выезд повторно.');
  const installationDate=String(booking.installationDate ?? '').trim();
  // Use visible separators: a single-line Logistics view can hide line breaks.
  const description=[booking.comment,installationDate!==''?'Дата установки: '+installationDate:'',(deal.products || []).map(p=>`${p.name} × ${p.quantity ?? 1}`).join('; ')]
    .map(value=>String(value ?? '').replace(/\s+/gu,' ').trim()).filter(Boolean).join(' | ');
  return {itemId:Number(resourceId),id:0,uid:0,n:'Выезд · сделка №'+booking.dealId,
    p:{n:deal.client || '',p:deal.phone || '',a:booking.address+(booking.apartment?', кв. / офис '+booking.apartment:''),d:description,ut:booking.duration*60,cid:label,ntf:0,r:null},
    tf:unixTime(booking.date,booking.windowStart),tt:unixTime(booking.date,booking.windowEnd),...point,r:100,u:0,f:0,trt:0,tz:10800,
    cmp:{unitRequirements:{values:[label]}},callMode:'create'};
}
const FIELD_LABELS={payload:'данные приложения',tf:'начало окна',tt:'конец окна',x:'долгота',y:'широта','p.ut':'длительность','p.a':'адрес','p.cid':'связь с приложением','p.n':'имя клиента','p.p':'телефон','p.d':'комментарий и услуги',cmp:'требования мастеров'};
function numericEqual(left,right,tolerance=0){
  const valid=value=>(typeof value==='number' || typeof value==='string' && value.trim()!=='') && Number.isFinite(Number(value));
  return valid(left) && valid(right) && Math.abs(Number(left)-Number(right))<=tolerance;
}
const normalizedText=value=>String(value ?? '').replace(/\r\n?/g,'\n').trim().normalize('NFC');
export function orderDifferences(order,payload){
  if(!payload)return ['payload'];
  const differences=['tf','tt'].filter(key=>!numericEqual(order?.[key],payload[key]));
  // Storage/JSON round trips may round coordinates. This is at most ~1 cm,
  // far below the point radius; a real move still remains a conflict.
  differences.push(...['x','y'].filter(key=>!numericEqual(order?.[key],payload[key],1e-7)));
  if(!numericEqual(order?.p?.ut,payload.p.ut))differences.push('p.ut');
  if(order?.p?.cid!==payload.p.cid)differences.push('p.cid');
  differences.push(...['a','n','p','d'].filter(key=>normalizedText(order?.p?.[key])!==normalizedText(payload.p[key])).map(key=>'p.'+key));
  const values=order?.cmp?.unitRequirements?.values;
  if(!Array.isArray(values) || !values.includes(payload.p.cid))differences.push('cmp');
  return differences;
}
export const differenceLabels=fields=>fields.map(field=>FIELD_LABELS[field] || 'неизвестное поле').join(', ');
export const orderMatches=(order,payload)=>orderDifferences(order,payload).length===0;
export const scheduledOrder=order=>Number(order?.p?.r?.id)>0 && Number(order.u)>0 && [1,2,3,5].includes(Number(order.s));
export function remoteAssignment(order,booking,state) {
  if (!Number(order.u)) return {masterId:'',actualStart:booking.actualStart};
  const masters=state.masters.filter(m=>!m.deletedAt && String(m.wialon)===String(order.u));
  if (masters.length!==1) throw new WialonError('WIALON_MAPPING_AMBIGUOUS','Назначенный объект не сопоставлен с единственным действующим мастером.');
  const planned=Number(order.p?.r?.vt);
  // Logistics owns the saved route. Admission rules apply to new requests only.
  if(scheduledOrder(order)){
    const visit=new Date((planned+10800)*1000);
    const local=planned>0 && Number.isFinite(visit.getTime()) ? visit.toISOString() : '';
    return {masterId:masters[0].id,actualStart:local.slice(0,10)===booking.date?local.slice(11,16):booking.actualStart};
  }
  if (!Number.isFinite(planned) || planned<=0) throw new WialonError('WIALON_TIME_REQUIRED','Wialon ещё не передал время посещения. Сохраните маршрут в Logistics.');
  const local=new Date((planned+10800)*1000).toISOString();
  const actualStart=local.slice(11,16),next={...booking,actualStart};
  if(local.slice(0,10)!==booking.date || planned%60!==0 || minutes(actualStart)<minutes(booking.windowStart) || minutes(actualStart)+booking.duration>minutes(booking.windowEnd)) throw new WialonError('WIALON_TIME_CONFLICT','Время Wialon выходит за согласованное окно или дату выезда.');
  const master=masters[0],issue=assignmentError(master.id,next,state);
  if (!eligible(master,next,state.deals?.find(deal=>deal.id===booking.dealId)) || issue) throw new WialonError('WIALON_MASTER_UNAVAILABLE',issue || 'Мастер не подходит по направлению, воронке или резерву на эту дату.');
  return {masterId:master.id,actualStart};
}
export function candidateFields(booking,state) {
  if(masterIds(booking).length)return {candidateIds:[],dayRouteMasterIds:[],settingsMasterIds:[]};
  const suitable=candidates(booking,state),day=suitable.filter(m=>booking.route && m.routeOverrides?.[booking.date]?.includes(booking.route)).map(m=>m.id);
  return {candidateIds:suitable.map(m=>m.id),dayRouteMasterIds:day,settingsMasterIds:suitable.filter(m=>!day.includes(m.id)).map(m=>m.id)};
}
export function remoteReservations(orders,state,jobs) {
  const rows=[];
  for(const order of orders){
    if(!Number(order.u) || (Number(order.s)!==1 && !(Number(order.s)===5 && scheduledOrder(order))))continue;
    const masters=state.masters.filter(m=>!m.deletedAt && String(m.wialon)===String(order.u));
    if(!masters.length)continue;
    const visit=Number(order.p?.r?.vt),from=visit>0?visit:Number(order.tf),to=visit>0?visit+Number(order.p?.ut):Number(order.tt);
    if(!Number.isFinite(from) || !Number.isFinite(to) || from<=0 || to<=from || to-from>86400)throw new WialonError('WIALON_RESERVATION_UNKNOWN','Wialon назначил мастера, но не вернул корректный интервал работы. Подбор временно остановлен.');
    const first=new Date((from+10800)*1000).toISOString(),last=new Date((to+10800)*1000).toISOString();
    if(first.slice(0,10)!==last.slice(0,10))throw new WialonError('WIALON_RESERVATION_UNKNOWN','Назначение Wialon пересекает границу суток. Проверьте маршрут перед подбором.');
    const job=jobs.find(j=>j.label===order.p?.cid);
    rows.push({id:'wialon-'+order.id,bookingId:job?.id || '',masterIds:masters.map(m=>m.id),date:first.slice(0,10),actualStart:first.slice(11,16),duration:Math.ceil((to-from)/60),status:'planned'});
  }
  return rows;
}
