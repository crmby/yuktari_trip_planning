export const RESERVE_ROUTE='reserve';
const usesReserve=route=>!route || route===RESERVE_ROUTE;
export const FUNNELS = ['Сервисное обслуживание юридических лиц', 'Сервисное обслуживание физических лиц', 'Продажа/Аренда', 'Безвозмездное пользование'];
export const ROUTES = ['Светлогорск', 'Минск', 'Борисов', 'Гомель', 'Гродно'];
export const STATUSES = { planned: 'Запланирован', enroute: 'В пути', done: 'Выполнен', cancelled: 'Отменён' };
export const DEMO_DATE = '2026-11-25';
export const BUFFER = 30;
export function normalizeHouse(address){
  return String(address ?? '').replace(/(^|[\s,])(\d+[а-яa-z]?)\s*\/\s*(\d+[а-яa-z]?)(?=$|[\s,;|])/giu,
    (match,prefix,house,block,index,text)=>/(?:кв\.?|квартира|офис)\s*$/iu.test(text.slice(0,index))?match:prefix+house+'к'+block);
}

export function minutes(value) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value || '')) return NaN;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}
export function time(value) { return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`; }
export function addDays(date, days) {
  const result = new Date(`${date}T12:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}
export function validDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date || '') && !Number.isNaN(Date.parse(`${date}T12:00:00Z`)) && new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) === date;
}
export function shiftFor(master, date) {
  if (!master?.active || master.deletedAt || !validDate(date)) return null;
  if (Object.hasOwn(master.exceptions || {}, date)) return master.exceptions[date];
  const rule=[...(master.scheduleRules || [])].filter(r=>r.startDate<=date).sort((a,b)=>b.startDate.localeCompare(a.startDate))[0];
  if(rule){const offset=Math.round((Date.parse(date+'T12:00:00Z')-Date.parse(rule.startDate+'T12:00:00Z'))/86400000),work=rule.mode==='5/2'?5:2,cycle=rule.mode==='5/2'?7:4;return offset%cycle<work?{start:rule.start,end:rule.end}:null;}
  return master.week[new Date(`${date}T12:00:00Z`).getUTCDay()] || null;
}
export function workingHours(master,date){
  const rule=master.scheduleRules?.findLast(rule=>rule.startDate<=date);
  const hours=shiftFor(master,date) || rule || master.week?.[new Date(date+'T12:00:00Z').getUTCDay()];
  return hours ? {start:hours.start,end:hours.end} : {start:'09:00',end:'18:00'};
}
// Compare only the part of this master's calendar that the edit will replace.
export function calendarBase(master,{kind,dates=[]}){
  if(kind==='pattern')return JSON.stringify((master.scheduleRules || []).map(r=>[r.startDate,r.mode,r.start,r.end]));
  return JSON.stringify([...new Set(dates)].sort().map(date=>{
    if(kind==='routes')return [date,...(master.routeOverrides?.[date] || [])];
    const current=shiftFor(master,date);
    const defaults=kind==='working'?workingHours(master,date):null;
    return [date,current?.start,current?.end,defaults?.start,defaults?.end,Object.hasOwn(master.exceptions || {},date)];
  }));
}
export const assignmentStatus=booking=>masterIds(booking).length?'assigned':'waiting';
export function routesOnDate(master,date){return master.routeOverrides?.[date]?.length ? master.routeOverrides[date] : master.directions || [];}
export function assignmentOptions(booking,state,ignoreId=booking.id){return state.masters.filter(master=>!assignmentError(master.id,booking,state,ignoreId));}
export function assignmentError(id,booking,state,ignoreId=booking.id){
  const master=state.masters.find(m=>m.id===id),shift=shiftFor(master,booking.date),start=minutes(booking.actualStart || booking.windowStart);
  if(!shift || !Number.isFinite(start) || start<minutes(shift.start) || start+booking.duration>minutes(shift.end))return 'Мастер не работает в выбранное время.';
  if(!fits(start,booking.duration,blocks(state,id,booking.date,ignoreId)))return 'Мастер занят другим выездом с учётом времени на дорогу.';
  if(!usesReserve(booking.route) && master.routeOverrides?.[booking.date]?.length && !master.routeOverrides[booking.date].includes(booking.route))return 'У мастера на этот день назначено другое направление.';
  const deal=state.deals?.find(deal=>deal.id===booking.dealId);
  if(!eligible(master,booking,deal))return !usesReserve(booking.route)?'Мастер не подходит по направлению или воронке сделки.':'Мастер не входит в список резервных мастеров.';
  return null;
}
export function migrateMaster(master,groups=[],funnelIds=['6','0','8','10']) {
  if(Array.isArray(master.funnels))return {...master,directions:[...(master.directions || [])],funnels:master.funnels.map(String)};
  const inherited=groups.filter(g=>g.active && master.groupIds?.includes(g.id));
  const linked=Array.isArray(master.groupIds);
  const routes=[...new Set(linked?inherited.flatMap(g=>g.routes):master.routes || master.directions || [])];
  const types=[...new Set(linked?inherited.flatMap(g=>g.types):master.types || [])];
  return {...master,directions:routes.filter(r=>!master.directions?.length || master.directions.includes(r)),
    funnels:funnelIds.filter((id,i)=>i===0?types.includes('company'):i===1?types.includes('individual'):types.length>0).map(String)};
}
export const masterIds = booking => Array.isArray(booking.masterIds) ? booking.masterIds : booking.masterId ? [booking.masterId] : [];
export function routesFor(master) { return master.directions || []; }
export function reserveGroups(master) {
  return master.reserveGroups ?? (master.reserve===true ? ["0","6"] : []);
}
export function eligible(master,draft,deal) {
  if(!master.active || master.deletedAt)return false;
  const funnel=deal?.funnel ?? draft.funnel;
  if(usesReserve(draft.route)) {
    const groups=reserveGroups(master);
    return ["0","6"].includes(String(funnel)) ? groups.includes(String(funnel)) : groups.length>0;
  }
  return routesOnDate(master,draft.date).includes(draft.route) && funnel!==undefined && funnel!==null && (master.funnels || []).map(String).includes(String(funnel));
}
function blocks(state, masterId, date, ignoreId) {
  return [...state.bookings,...(state.reservations || [])].filter(b => (!ignoreId || b.id !== ignoreId && b.bookingId !== ignoreId) && masterIds(b).includes(masterId) && b.date === date && b.status !== 'cancelled');
}
function fits(start, duration, bookings) {
  return bookings.every(b => start >= minutes(b.actualStart) + b.duration + BUFFER || start + duration + BUFFER <= minutes(b.actualStart));
}
export function validateDraft(draft, state) {
  if (!state.deals.some(d => d.id === draft.dealId)) return 'Выберите сделку.';
  if (!validDate(draft.date)) return 'Укажите корректную дату.';
  if (!draft.route || draft.route!==RESERVE_ROUTE && !(state.routeOptions ? state.routeOptions.map(r => r.id) : ROUTES).includes(draft.route)) return 'Выберите маршрут из справочника.';
  if (!draft.address?.trim()) return 'Укажите адрес обслуживания.';
  if (![30,60].includes(draft.duration)) return 'Выберите длительность: 30 или 60 минут.';
  const from = minutes(draft.windowStart), to = minutes(draft.windowEnd);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return 'Окончание окна приезда должно быть позже начала.';
  if (to - from < draft.duration) return 'В тестовой модели работа должна целиком помещаться в окно приезда.';
  if (!Number.isFinite(minutes(draft.position))) return 'Укажите ориентировочное время в маршрутном листе.';
  if (minutes(draft.position) < 540 || minutes(draft.position) > 1050 || minutes(draft.position) % 30 !== 0) return 'Позиция на шкале: с 09:00 до 17:30, шаг 30 минут.';
  if (draft.installationDate && !validDate(draft.installationDate)) return 'Укажите корректную дату установки.';
  if (draft.lat !== '' && (!Number.isFinite(Number(draft.lat)) || Math.abs(Number(draft.lat)) > 90)) return 'Широта должна быть от −90 до 90.';
  if (draft.lon !== '' && (!Number.isFinite(Number(draft.lon)) || Math.abs(Number(draft.lon)) > 180)) return 'Долгота должна быть от −180 до 180.';
  if ((draft.lat === '') !== (draft.lon === '')) return 'Укажите обе координаты или оставьте обе пустыми.';
  return null;
}

function* windowStarts(draft) {
  const from=Math.ceil(minutes(draft.windowStart)/30)*30,to=minutes(draft.windowEnd);
  for(let start=from;start+draft.duration<=to;start+=30)yield start;
}
function insideShift(shift,start,duration){
  return shift && start>=minutes(shift.start) && start+duration<=minutes(shift.end);
}

export function routeDiagnostics(draft,state,ignoreId,checked){
  if(usesReserve(draft.route) || validateDraft(draft,state))return [];
  const deal=state.deals.find(d=>d.id===draft.dealId);
  const starts=[...windowStarts(draft)];
  const lines=[];
  for(const master of state.masters){
    if(master.deletedAt || !master.routeOverrides?.[draft.date]?.includes(draft.route))continue;
    const shift=shiftFor(master,draft.date);
    const slots=starts.filter(start=>insideShift(shift,start,draft.duration));
    let reason;
    if(!master.active)reason='мастер неактивен';
    else if(!shift)reason='нет рабочей смены';
    else if(!slots.length)reason='выезд не помещается в смену '+shift.start+'–'+shift.end;
    else if(!eligible(master,draft,deal))reason='не выбрана воронка «'+(deal.funnelName || deal.funnel || draft.funnel || 'сделки')+'»';
    else if(!checked)reason='смена, направление и воронка подходят, занятость ещё не проверена';
    else {
      const reserved=blocks(state,master.id,draft.date,ignoreId);
      if(slots.some(start=>fits(start,draft.duration,reserved)))continue;
      reason='нет свободного времени с учётом дороги ('+BUFFER+' мин)';
    }
    lines.push(master.name+' — '+reason+'.');
  }
  return lines;
}

// Whole job inside the window and shift, 30 minutes between jobs.
// Maximize simultaneous masters, then choose the earliest start.
export function findSlot(draft, state, ignoreId = null, assignedIds = []) {
  const error = validateDraft(draft, state);
  if (error) return { error };
  const deal = state.deals.find(d => d.id === draft.dealId);
  const reservations=new Map(),byId=new Map(state.masters.map(m=>[m.id,m]));
  for(const booking of [...state.bookings,...(state.reservations || [])])if(booking.id!==ignoreId && booking.bookingId!==ignoreId && booking.date===draft.date && booking.status!=='cancelled')for(const id of masterIds(booking)){if(!reservations.has(id))reservations.set(id,[]);reservations.get(id).push(booking);}
  const candidates=state.masters.map(master=>({master,shift:shiftFor(master,draft.date),reserved:reservations.get(master.id) || []}))
    .filter(({master,shift})=>shift && eligible(master,draft,deal) && (!assignedIds.length || assignedIds.includes(master.id)));
  let best=null;
  for(const start of windowStarts(draft)){
    const available=candidates.filter(({shift,reserved})=>insideShift(shift,start,draft.duration) && fits(start,draft.duration,reserved)).map(c=>c.master.id).sort();
    const priority=available.filter(id=>draft.route && byId.get(id)?.routeOverrides?.[draft.date]?.includes(draft.route)).length;
    if(available.length && (!best || priority>best.priority || (priority===best.priority && available.length>best.masterIds.length)))best={masterIds:available,masterId:available[0],actualStart:time(start),priority};
  }
  if(!best)return {error:'Не нашлось подходящих свободных мастеров. Проверьте график, направление, воронку и резервных мастеров.'};
  best.dayRouteMasterIds=best.masterIds.filter(id=>draft.route && byId.get(id)?.routeOverrides?.[draft.date]?.includes(draft.route));
  best.settingsMasterIds=best.masterIds.filter(id=>!best.dayRouteMasterIds.includes(id));
  delete best.priority;
  return best;
}
export function conflicts(booking,state){
  if(booking.status==='cancelled' || booking.assignmentSource==='wialon')return [];
  const reasons=[],deal=state.deals.find(d=>d.id===booking.dealId),ids=masterIds(booking),start=minutes(booking.actualStart);
  if(!ids.length)return [];
  for(const id of ids){
    const master=state.masters.find(m=>m.id===id);
    if(master?.deletedAt || !master)continue;
    const shift=shiftFor(master,booking.date);
    if(!shift || start<minutes(shift.start) || start+booking.duration>minutes(shift.end))reasons.push('Выезд вне рабочего графика');
    if(!booking.manualAssignment && (!deal || !eligible(master,booking,deal,state)))reasons.push('Мастер недоступен для воронки или направления');
    if(!usesReserve(booking.route) && master.routeOverrides?.[booking.date]?.length && !master.routeOverrides[booking.date].includes(booking.route))reasons.push('У мастера на этот день назначено другое направление');
  }
  return [...new Set(reasons)];
}

export function createDemoState() {
  const week = { 1: { start: '09:00', end: '18:00' }, 2: { start: '09:00', end: '18:00' }, 3: { start: '09:00', end: '18:00' }, 4: { start: '09:00', end: '18:00' }, 5: { start: '09:00', end: '18:00' } };
  const master = (id, name, routes, types, exceptions = {}) => ({ id, name, routes, types, active: true, wialon: '', week: structuredClone(week), exceptions });
  const masters = [
    master('m1', 'Иван Соколов', ['Светлогорск', 'Гомель'], ['individual', 'company'], { '2026-11-26': null }),
    master('m2', 'Мария Волкова', ['Светлогорск', 'Гомель'], ['individual', 'company'], { '2026-11-25': { start: '09:00', end: '12:00' } }),
    master('m3', 'Андрей Лис', ['Минск', 'Борисов'], ['individual']),
    master('m4', 'Сергей Коваль', ['Минск', 'Борисов'], ['company']),
    master('m5', 'Светлана Орлова', ['Гродно'], ['individual', 'company']),
  ];
  const groups = [
    { id: 'g1', name: 'Гомельская область', routes: ['Светлогорск', 'Гомель'], types: ['individual', 'company'], active: true },
    { id: 'g2', name: 'Минск и направления · физлица', routes: ['Минск', 'Борисов'], types: ['individual'], active: true },
    { id: 'g3', name: 'Минск и направления · юрлица', routes: ['Минск', 'Борисов'], types: ['company'], active: true },
    { id: 'g4', name: 'Гродненская область', routes: ['Гродно'], types: ['individual', 'company'], active: true },
  ];
  masters.forEach((m, i) => m.groupIds = [i < 2 ? 'g1' : `g${i}`]);
  const deal = (id, client, funnel, type, city, address, products) => ({ id, client, funnel, type, city, address, phone: 'Тестовый контакт', products, apartment: '', installationDate: '2023-05-10', comment: '' });
  const deals = [
    deal('90001', 'Демо · Семья А', 1, 'individual', 'Светлогорск', 'ул. Лесная, 12', [{ name: 'Замена комплекта фильтров', price: 90 }]),
    deal('90002', 'Демо · Компания Б', 0, 'company', 'Жлобин', 'ул. Садовая, 8', [{ name: 'Сервисное обслуживание', price: 120 }, { name: 'Диагностика системы', price: 35 }]),
    deal('90003', 'Демо · Семья В', 2, 'individual', 'Речица', 'ул. Центральная, 24', [{ name: 'Установка системы', price: 240 }]),
    deal('90004', 'Демо · Компания Г', 3, 'company', 'Светлогорск', 'пр-т Мира, 5', [{ name: 'Плановая замена картриджа', price: 65 }]),
    deal('90005', 'Демо · Семья Д', 1, 'individual', 'Минск', 'ул. Парковая, 10', [{ name: 'Замена комплекта фильтров', price: 90 }]),
    deal('90006', 'Демо · Компания Е', 0, 'company', 'Борисов', 'ул. Заречная, 14', [{ name: 'Сервисное обслуживание', price: 120 }]),
    deal('90007', 'Демо · Семья Ж', 2, 'individual', 'Гродно', 'ул. Новая, 3', [{ name: 'Установка системы', price: 240 }]),
    deal('90008', 'Демо · Семья З', 1, 'individual', 'Жлобин', 'ул. Луговая, 7', [{ name: 'Плановая замена картриджа', price: 65 }]),
  ];
  const booking = (id, dealId, position, windowStart, windowEnd, duration, masterId, actualStart, extra = {}) => ({
    id, dealId, date: DEMO_DATE, route: 'Светлогорск', position, windowStart, windowEnd, duration, masterId, actualStart,
    address: deals.find(d => d.id === dealId).address, apartment: '', installationDate: '2023-05-10', lat: '', lon: '', comment: '', special: false, status: 'planned', ...extra,
  });
  deals.forEach(d => Object.assign(d, { region: d.city === 'Гродно' ? 'Гродненская область' : ['Минск', 'Борисов'].includes(d.city) ? 'Минская область' : 'Гомельская область', district: `${d.city === 'Речица' ? 'Речицкий' : d.city === 'Жлобин' ? 'Жлобинский' : d.city === 'Светлогорск' ? 'Светлогорский' : d.city === 'Борисов' ? 'Борисовский' : d.city === 'Гродно' ? 'Гродненский' : 'Минский'} район` }));
  const state = { schema: 2, revision: 0, masters, groups, deals, bookings: [
    booking('b1', '90001', '09:00', '09:00', '12:00', 60, 'm1', '09:00', { apartment: '14', status: 'done' }),
    booking('b2', '90002', '10:00', '10:00', '13:00', 30, 'm2', '10:00', { status: 'enroute', special: true, comment: 'Позвонить за 30 минут. Вход со стороны двора, шлагбаум откроет администратор. Нужны все услуги из сделки.' }),
    booking('b3', '90003', '13:00', '14:00', '16:00', 30, 'm1', '14:00', { apartment: '7', comment: 'Клиент будет дома после 14:00. Позиция 13:00 в листе — ориентир, окно приезда согласовано отдельно.' }),
    booking('b4', '90004', '11:00', '11:00', '12:00', 30, 'm2', '11:00'),
    booking('b5', '90005', '09:30', '09:00', '12:00', 60, 'm3', '09:30', { route: 'Минск' }),
    booking('b6', '90006', '12:00', '12:00', '15:00', 120, 'm4', '12:00', { route: 'Борисов' }),
    booking('b7', '90007', '10:00', '10:00', '13:00', 60, 'm5', '10:00', { route: 'Гродно', date: '2026-11-26' }),
  ], audit: [] };
  state.bookings.forEach(b => { const d = deals.find(deal => deal.id === b.dealId); Object.assign(b, { city: d.city, region: d.region, district: d.district }); });
  state.masters=state.masters.map(m=>migrateMaster(m,state.groups,['0','1','2','3']));
  state.groups=[];
  return state;
}

export function migrateDemoState(saved) {
  if(saved.schema!==1)return {...saved,masters:saved.masters.map(m=>migrateMaster(m,saved.groups,['0','1','2','3'])),groups:[]};
  const next = structuredClone(saved);
  next.schema = 2;
  next.groups = next.masters.map((master, i) => {
    const id = `migrated-group-${i}`;
    master.groupIds = [id];
    return { id, name: `${master.name} · группа`, routes: [...master.routes], types: [...master.types], active: true };
  });
  next.deals.forEach(deal => { deal.region ||= ''; deal.district ||= ''; });
  next.bookings.forEach(booking => {
    const deal = next.deals.find(d => d.id === booking.dealId);
    booking.city ||= deal?.city || ''; booking.region ||= ''; booking.district ||= '';
  });
  next.masters=next.masters.map(m=>migrateMaster(m,next.groups,['0','1','2','3']));next.groups=[];
  return next;
}

export function addressPoint(value){
  const m=String(value || '').match(/\|\s*(-?\d+(?:\.\d+)?)\s*;\s*(-?\d+(?:\.\d+)?)\s*(?:\|\d+)?$/);
  if(!m)return null;
  const lat=Number(m[1]),lon=Number(m[2]);
  return Math.abs(lat)<=90 && Math.abs(lon)<=180 && (lat || lon)?{lat,lon}:null;
}
