import {setupWarehouse} from './warehouse.js';
import {setupFilters,selectedValues,matchesFilter,timeGroups} from './sheet.js';
import {normalizeHouse} from './planner.js';
import {addressPoint,setupMaps,locality} from './maps.js';
import {setupSchedule} from './schedule.js';
import { calendarBase, reserveGroups, RESERVE_ROUTE, FUNNELS, ROUTES, STATUSES, DEMO_DATE, minutes, time, validDate, shiftFor, conflicts, findSlot, routeDiagnostics, createDemoState, migrateDemoState, masterIds, routesFor,assignmentError,assignmentStatus,assignmentOptions,eligible } from './planner.js';

import { api, runtime } from './bridge.js';
import { createPicker } from './picker.js';
let runtimeInfo = {mode:'bitrix',loading:true}, live = true, initializing = false;
const params = new URLSearchParams(location.search);
let contextId = params.get('dealId');
try { const context = JSON.parse(params.get('placement_options') || '{}'); contextId ||= String(context.ID || context.id || ''); } catch {}
if (!/^[1-9]\d{0,14}$/.test(contextId || '')) contextId = null;
const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const money = (value, currency = 'BYN') => new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 2 }).format(value) + ' ' + escape(currency || 'BYN');
const dateLabel = date => validDate(date) ? new Intl.DateTimeFormat('ru-BY', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`)) : 'Выберите дату';
const rebuildFilter=setupFilters();
const selectedFilter=id=>selectedValues($('#'+id+'-filter'));
const STORAGE_KEY = 'yuktari-trip-planning-demo-v1';
const emptyState = () => ({ schema:2,revision:0,mode:'bitrix',routeOptions:[],masters:[],groups:[],bookings:[],deals:[],audit:[] });
let state = emptyState(), editingBooking = null, editingMaster = null, pendingConfirm = null;
let month = DEMO_DATE.slice(0, 7), currentView = 'sheet',requestedView='sheet';
const form = $('#booking-form');
const field = name => form.elements.namedItem(name);
const routeOptions = () => live ? state.routeOptions || [] : ROUTES.map(id => ({id,label:id}));
const routeLabel = id => id===RESERVE_ROUTE ? 'Резервные мастера' : routeOptions().find(r => r.id === id)?.label || id || '—';
let pendingSync = null, dealResults = [], employeeResults = [], calendarCursor = null, calendarLoading = false;
let formReassigning=false;
const cancellingBookings=new Set();
const checkingMessage='Проверяем занятость Wialon…';
let wialonChecking=false,wialonReady=false,wialonMessage=checkingMessage;
const wialonBlocked=()=>live && runtimeInfo.wialon?.enabled && !wialonReady;
const assignmentRetries=new Map(),assignmentWarnings=new Map();
let syncingAssignment=false;
async function syncNextAssignment(rows){
  if(syncingAssignment)return;
  const row=rows.find(item=>(item.crmAssignmentPending || item.removalPending) && !(assignmentRetries.get(item.id)>Date.now()));
  if(!row)return;
  syncingAssignment=true;
  try{
    const result=await api('/bookings/'+encodeURIComponent(row.id)+'/sync-assignment',{});
    if(result.synced){
      state.revision=Math.max(state.revision,result.revision);
      assignmentRetries.delete(row.id);
      assignmentWarnings.delete(row.id);
    }else{
      if(result.warning)assignmentWarnings.set(row.id,result.warning);
      assignmentRetries.set(row.id,Date.now()+(result.reason==='ENTITY_NOT_FOUND'?600000:60000));
    }
  }catch(error){
    const missing=error.code==='ENTITY_NOT_FOUND';
    assignmentRetries.set(row.id,Date.now()+(missing?600000:60000));
    assignmentWarnings.set(row.id,missing?'Сделка удалена или недоступна вам. Назначение ожидает записи в CRM.':error.message);
  }finally{syncingAssignment=false;}
}
async function refreshWialon(){
  if(currentView==='warehouse')return;
  if(!live || !runtimeInfo.wialon?.enabled || runtimeInfo.error || wialonChecking || !canView('booking') && !canView('sheet'))return;
  wialonChecking=true;
  try{
    const data=await api('/wialon/availability');
    if(data.health?.ok===false)throw new Error(data.health.message);
    if(!Number.isFinite(data.revision))throw new Error('Сервер вернул неполные данные.');
    if(data.revision<state.revision)return;
    if(data.revision>=state.revision){
      void syncNextAssignment(data.assignments);
      state.reservations=data.reservations;state.revision=data.revision;
      for(const row of data.assignments){
        if(!row.crmAssignmentPending && !row.removalPending){assignmentRetries.delete(row.id);assignmentWarnings.delete(row.id);}
        const booking=state.bookings.find(b=>b.id===row.id);
        const notice=$('#booking-notice');
        if(!bookingSaving && row.id===editingBooking && notice.dataset.exportId===row.id &&
           row.awaitingExport===false && row.wialon?.status==='sent' && row.wialon.orderId){
          delete notice.dataset.exportId;
          notice.className='notice';
          notice.textContent='Выезд сохранён. Wialon подтвердил заявку №'+row.wialon.orderId+'.';
          notice.hidden=false;
          tripUpdates?.postMessage('changed');
        }
        if(booking)Object.assign(booking,row,{removalWarning:row.removalWarning || assignmentWarnings.get(row.id)});
      }
    }
    wialonReady=true;wialonMessage='';
    if(currentView==='sheet')renderSheet();
  }catch(error){
    wialonReady=false;
    wialonMessage='Не удалось проверить занятость Wialon. '+error.message+' Повторяем автоматически.';
  }
  finally{wialonChecking=false;if(currentView==='booking')updateAvailability();if($('#assign-dialog').open)assignmentChoices();}
}


function notify(message, error = false) {
  const dialog=error && (document.activeElement?.closest('dialog[open]') || [...document.querySelectorAll('dialog[open]')].at(-1));
  let activeNotice=bookingSaving && currentView==='booking'?$('#booking-notice'):$('#notice');
  if(dialog){
    activeNotice=dialog.querySelector('[data-dialog-notice]') || document.createElement('p');
    activeNotice.dataset.dialogNotice='';activeNotice.setAttribute('role','alert');
    dialog.prepend(activeNotice);dialog.addEventListener('close',()=>activeNotice.remove(),{once:true});
  }
  activeNotice.textContent = (error?'⚠ ':'')+message;

  activeNotice.className = 'notice' + (error ? ' error' : '');
  activeNotice.hidden = false;
  if(error || activeNotice.id==='booking-notice')activeNotice.scrollIntoView({block:'nearest'});
}
function readStorage() {
  const text = localStorage.getItem(STORAGE_KEY);
  if (text === null) return null;
  const saved = migrateDemoState(JSON.parse(text));
  if (saved.schema !== 2 || !Number.isInteger(saved.revision) || !Array.isArray(saved.bookings) || !Array.isArray(saved.masters) || !saved.masters.length || !Array.isArray(saved.deals) || !saved.deals.length || !Array.isArray(saved.audit) || !Array.isArray(saved.groups)
    || !saved.masters.every(m => typeof m.name === 'string' && Array.isArray(m.directions) && Array.isArray(m.funnels) && m.week && m.exceptions)
    || !saved.groups.every(g => typeof g.name === 'string' && Array.isArray(g.routes) && Array.isArray(g.types))
    || !saved.deals.every(d => typeof d.client === 'string' && Array.isArray(d.products))
    || !saved.bookings.every(b => typeof b.id === 'string' && validDate(b.date) && Number.isFinite(minutes(b.position)) && Object.hasOwn(STATUSES, b.status))) throw new Error('Некорректный формат демо-данных.');
  return saved;
}

async function commit(change, message) {
  if (runtimeInfo.loading || runtimeInfo.error) { notify(runtimeInfo.error || 'Данные ещё загружаются.',true); return false; }
  if (live) return commitLive(change, message);
  let latest;
  try { latest = readStorage(); } catch { notify('Хранилище недоступно или данные повреждены. Сохранение не выполнено. Можно сбросить демо.', true); return false; }
  if ((latest?.revision ?? 0) !== state.revision) {
    state = latest || createDemoState(); renderAll(); notify('Данные изменились в другой вкладке. Они обновлены; проверьте форму и повторите действие.', true); return false;
  }
  const next = structuredClone(state);
  try { change(next); } catch (error) { notify(error.message, true); return false; }
  next.revision++;
  next.audit.push({ at: new Date().toISOString(), action: message });
  next.audit = next.audit.slice(-100);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { notify('Браузер не сохранил изменения. Проверьте доступ к локальному хранилищу.', true); return false; }
  state = next; renderAll(); notify(message); return true;
}
function options(select, items, empty) {
  const previous = select.multiple?selectedValues(select):select.value;
  select.innerHTML = (empty === undefined ? '' : `<option value="">${escape(empty)}</option>`) + items.map(item => `<option value="${escape(item.value)}">${escape(item.label)}</option>`).join('');
  if(select.multiple){for(const o of select.options)o.selected=previous.includes(o.value);rebuildFilter(select);return;}
  if ([...select.options].some(option => option.value === previous)) select.value = previous;
}
const funnelOptions = () => live ? state.funnelOptions || [] : FUNNELS.map((name,i) => ({id:String(i),name}));
const funnelLabel = deal => live ? deal.funnelName || funnelOptions().find(f => f.id === String(deal.funnel))?.name || '' : FUNNELS[deal.funnel];
function refreshLocationFilters(){
  const districts=new Set([...(state.districts || []),...state.bookings.map(b=>b.district),...selectedFilter('district')]);
  options($('#district-filter'),[...districts].filter(Boolean).sort((a,b)=>a.localeCompare(b,'ru')).map(value=>({value,label:value})),'Все районы');
  const cities=new Set(['Минск',...state.bookings.map(b=>locality(b.address).city || b.city),...state.deals.map(d=>d.city),...selectedFilter('city')]);
  options($('#city-filter'),[...cities].filter(Boolean).sort().map(city=>({value:city,label:city})),'Все города');
}
function renderSelectors(selectedDealId = contextId || field('dealId').value) {
  const routes = routeOptions().map(route => ({ value: route.id, label: route.label }));
  routes.unshift({value:RESERVE_ROUTE,label:routeLabel(RESERVE_ROUTE)});
  options($('#route-filter'), routes, 'Все направления');
  options($('#booking-route'), routes, 'Не выбрано');
  refreshLocationFilters();
  options($('#funnel-filter'), funnelOptions().map(f => ({ value: f.id, label:f.name })), 'Все воронки');
  const masters = state.masters.filter(m=>!m.deletedAt).map(m => ({ value: m.id, label: m.name + (m.active ? '' : ' · неактивен') }));
  options($('#schedule-master'), masters);
  options($('#master-filter'), state.masters.map(m=>({value:m.id,label:m.name+(m.deletedAt?' · удалён':m.active?'':' · неактивен')})), 'Все мастера');
  const choices = [...new Map((live ? [...dealResults,...state.deals.filter(d=>d.id===selectedDealId)] : state.deals).map(d => [d.id, d])).values()];
  options($('#booking-deal'), choices.map(d => ({ value: d.id, label: `№${d.id} · ${d.title || d.client}` })), live ? 'Найдите и выберите сделку' : undefined);
}
function canView(section){return section==='access' ? live && runtimeInfo.appAccess?.role==='admin' : !live || (runtimeInfo.appAccess?.sections || []).includes(section);}
function applyAccess(){
  document.querySelectorAll('[data-view]').forEach(button=>button.hidden=!canView(button.dataset.view));
  $('#refresh-references').hidden=live && !runtimeInfo.appAccess?.sections.some(section=>section!=='warehouse');
  const allowed=['sheet','booking','masters','schedule','warehouse','access'].filter(canView);
  if(!allowed.length){document.querySelectorAll('.view').forEach(el=>el.hidden=true);notify('Доступ не назначен. Обратитесь к администратору портала.');return;}
  if(!canView(currentView))showView(allowed[0]);
}
function showView(name) {
  if (!['sheet', 'booking', 'masters', 'schedule','warehouse','access'].includes(name) || !canView(name)) return;
  currentView = name;
  if(name==='warehouse' && !runtimeInfo.loading && !runtimeInfo.error)void warehouse.open();
  document.querySelectorAll('.view').forEach(view => view.hidden = view.id !== `view-${name}`);
  document.querySelectorAll('.main-nav button').forEach(button => {
    if (button.dataset.view === name) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  });
  if (name === 'sheet') { renderSheet(); if(live && !runtimeInfo.loading && !runtimeInfo.error && !calendarLoading)void loadLiveCalendar(); }
  if (name === 'booking') {
    if(live && !contextId && !dealResults.length && !field('dealId').value && !runtimeInfo.loading && !runtimeInfo.error)void loadDealChoices($('#deal-search').value.trim());
    updateAvailability();void showAddressMap();
  }
  if (name === 'masters') renderMasters();
  if (name === 'schedule') renderSchedule();
  if(name==='access')void loadAccess();
  window.scrollTo({ top: 0, behavior: 'instant' });
  resizeFrame();
}
function filteredBookings() {
  const date=$('#sheet-date').value,routes=selectedFilter('route'),masters=selectedFilter('master');
  const districts=selectedFilter('district'),funnels=selectedFilter('funnel'),cities=selectedFilter('city'),types=selectedFilter('type'),statuses=selectedFilter('assignment');
  const search = $('#search-filter').value.trim().toLocaleLowerCase('ru');
  return state.bookings.filter(b => {
    if(b.awaitingExport || cancellingBookings.has(b.id))return false;
    const deal = state.deals.find(d => d.id === b.dealId);
    const location=locality(b.address,addressPoint(deal?.addressValue));
    return deal && b.date===date && matchesFilter(districts,b.district)
      && matchesFilter(routes,b.route) && matchesFilter(funnels,deal.funnel)
      && matchesFilter(masters,masterIds(b)) && matchesFilter(types,deal.type)
      && matchesFilter(cities,location.city || b.city || deal.city)
      && matchesFilter(statuses,assignmentStatus(b))

      && ($('#show-cancelled').checked || b.status !== 'cancelled')
      && (!search || [deal.client, b.city || deal.city, b.region, b.district, deal.phone, deal.id, b.address].join(' ').toLocaleLowerCase('ru').includes(search));
  });
}
function masterNames(ids){return ids.map(id=>state.masters.find(m=>m.id===id)?.name || 'Сотрудник удален').join(', ');}
function productsNotice(deal){return deal.productsPending ? '<span class="cell-detail">Загружаем услуги…</span>' : deal.productsUnavailable ? '<p class="inline-error" role="status">Услуги сделки №'+escape(deal.id)+' временно недоступны ('+escape(deal.productsErrorCode || 'BITRIX_TIMEOUT')+'). Повторите загрузку.</p>' : '';}
function candidateSummary(b){
  if(masterIds(b).length)return '';
  if(wialonBlocked())return '<span class="conflict-text">'+escape(wialonMessage)+'</span>';
  if(live && runtimeInfo.wialon?.enabled && b.id){
    const deal=state.deals.find(deal=>deal.id===b.dealId),masters=state.masters.filter(m=>eligible(m,b,deal) && !assignmentError(m.id,b,state)),day=masters.filter(m=>b.route && m.routeOverrides?.[b.date]?.includes(b.route)).map(m=>m.id);
    b={...b,candidateIds:masters.map(m=>m.id),dayRouteMasterIds:day,settingsMasterIds:masters.filter(m=>!day.includes(m.id)).map(m=>m.id)};
  }
  if(b.route===RESERVE_ROUTE)return '<div class="candidate-list"><strong class="candidate-heading settings-candidates">Резервные мастера</strong><span>'+escape(masterNames(b.candidateIds || []) || 'Нет свободных резервных мастеров')+'</span></div>';
  if(b.dayRouteMasterIds?.length)return '<div class="candidate-list"><strong class="candidate-heading day-candidates">Мастера по маршрутам на этот день</strong><span>'+escape(masterNames(b.dayRouteMasterIds))+'</span><strong class="candidate-heading settings-candidates">Подходящие мастера по графику и маршрутам</strong><span>'+escape(masterNames(b.settingsMasterIds || []) || 'Нет')+'</span></div>';
  return '<div class="candidate-list"><strong class="candidate-heading settings-candidates">Подходящие мастера по графику и маршрутам</strong><span>'+escape(masterNames(b.candidateIds || []) || 'Нет подходящих мастеров')+'</span></div>';
}
function bookingRow(b, index) {
  const deal = state.deals.find(d => d.id === b.dealId);
  const master = {name:masterIds(b).map(id=>{
    const employee=state.masters.find(m=>m.id===id);
    return !employee ? 'Сотрудник удален' : employee.name+(employee.deletedAt?' · Сотрудник удален':'');
  }).join(', ')};
  const errors = conflicts(b, state);
  const district=b.district;
  return `<tr class="${b.special ? 'row-special ' : ''}${errors.length ? 'row-conflict ' : ''}${b.status === 'cancelled' ? 'row-cancelled' : ''}">
    <td class="slot-cell">${escape(b.windowStart || b.position || 'Время не указано')}<span class="slot-index">№ ${index}</span></td><td>${escape(b.installationDate || '—')}</td>
    <td><span class="cell-title">${contactLink(deal)}</span>${escape(b.city || deal.city)}<span class="cell-detail">${escape(routeLabel(b.route))}</span>${live ? `<a class="text-link cell-detail" href="${escape(deal.url)}" target="_blank" rel="noopener noreferrer">Сделка №${escape(deal.id)}</a>` : `<button class="text-link cell-detail" type="button" data-edit="${escape(b.id)}">Демо-сделка №${escape(deal.id)}</button>`}<span class="cell-detail">${escape(funnelLabel(deal))}</span></td>
    <td>${escape(normalizeHouse(b.address) || 'Адрес не указан')}${b.apartment ? `<span class="cell-detail">Кв. / офис ${escape(b.apartment)}</span>` : ''}${district ? '<span class="cell-detail">'+escape(district)+'</span>' : ''}</td><td>${escape(deal.phone || '—')}</td>
    <td>${productsNotice(deal)}${deal.products.map(p => `<div class="cell-product">${escape(p.name)}<span class="cell-detail">${escape(p.quantity ?? 1)} × ${money(p.price, p.currency)}</span></div>`).join('')}<span class="cell-detail">Работа: ${b.duration} мин.</span></td>
    <td><span class="cell-window">${b.windowStart && b.windowEnd?escape(b.windowStart)+'–'+escape(b.windowEnd):'Окно приезда не указано'}</span><div class="cell-comment">${escape(b.comment || 'Без дополнительных пожеланий')}</div>${Number.isFinite(minutes(b.actualStart))?`<span class="cell-detail">${assignmentStatus(b)==='assigned'?'Резерв мастера':'Время выезда'}: ${escape(b.actualStart)}–${time(minutes(b.actualStart) + b.duration)}</span>`:''}</td>
    <td><span class="cell-title">${escape(master?.name || 'Не назначен')}</span><span class="assignment-status ${assignmentStatus(b)}"><span class="status-dot" aria-hidden="true"></span>${assignmentStatus(b)==='assigned'?'Мастер назначен':'Ожидает назначения'}</span>${candidateSummary(b)}${b.removalWarning?`<span class="conflict-text">${escape(b.removalWarning)}</span>`:''}${b.wialon?`<span class="cell-detail ${['blocked','conflict','uncertain'].includes(b.wialon.status)?'conflict-text':''}">Wialon${b.wialon.orderId?' №'+escape(b.wialon.orderId):''}: ${escape(b.wialon.status==='sent' ? (masterIds(b).length?'Назначение Wialon проверено.':'Заявка Wialon проверена.') : b.wialon.message || b.wialon.status)}</span>${runtimeInfo.canManage && ['blocked','conflict'].includes(b.wialon.status)?`<button class="text-link" type="button" data-wialon-retry="${escape(b.id)}">Повторить проверку Wialon</button>`:''}`:''}${errors.map(error => `<span class="conflict-text">${escape(error)}</span>`).join('')}</td>
    <td><div class="row-actions">${b.status!=='cancelled'?`<button class="button small" type="button" data-assign="${escape(b.id)}">${masterIds(b).length?'Переназначить мастера':'Назначить мастера'}</button><button class="button small danger" type="button" data-cancel="${escape(b.id)}">Отменить выезд</button>`:'Отменён'}</div></td></tr>`;
}
function renderSheet() {
  const date=$('#sheet-date').value,routes=selectedFilter('route'),masters=selectedFilter('master');
  const bookings = filteredBookings(), active = bookings.filter(b => b.status !== 'cancelled');
  const availableMasters=state.masters.filter(m=>m.active && matchesFilter(routes,routesFor(m,state)) && matchesFilter(masters,m.id));
  const working = availableMasters.filter(m => shiftFor(m, date));
  const countConflicts = active.filter(b => conflicts(b, state).length).length;
  $('#sheet-subtitle').textContent = `${dateLabel(date)} · ${routes.length ? routes.map(routeLabel).join(', ') : 'Все направления'}${live ? '' : ' · демо-данные'}`;
  const stats = [
    [active.length, 'Выезды', 'по выбранным фильтрам', '↗'],
    [working.length, 'Мастера на смене', 'в выбранном направлении', '♙'],
    [active.reduce((sum, b) => sum + b.duration, 0) / 60, 'Часы работ', 'без времени на дорогу', '◷'],
    [countConflicts, 'Конфликты', 'проверьте график и назначения', '!'],
  ];
  $('#stats').innerHTML = stats.map(([value, label, note, icon], i) => `<div class="stat ${i === 3 && value ? 'warning' : ''}"><div><div class="stat-label">${label}</div><div class="stat-value">${new Intl.NumberFormat('ru-BY').format(value)}</div><div class="stat-note">${note}</div></div><span class="stat-symbol" aria-hidden="true">${icon}</span></div>`).join('');
  let index = 0;
  $('#route-body').innerHTML=timeGroups(bookings).map(({label,rows})=>
    '<tr class="slot-heading"><th colspan="9" scope="rowgroup">'+label+' <span>'+rows.length+'</span></th></tr>'+
    rows.map(b=>bookingRow(b,++index)).join('')
  ).join('');



  $('#capacity-list').innerHTML = availableMasters.map(m => {
    const shift = shiftFor(m, date);
    const all = state.bookings.filter(b => !b.awaitingExport && masterIds(b).includes(m.id) && b.date === date && b.status !== 'cancelled');
    const duration = all.reduce((sum, b) => sum + b.duration, 0);
    const capacity = shift ? minutes(shift.end) - minutes(shift.start) : 0;
    return `<div class="capacity-item ${shift ? '' : 'off'}"><strong>${escape(m.name)}</strong><p class="shift">${shift ? `${shift.start}–${shift.end}` : 'Выходной / не работает'}</p><p>${all.length} выездов · ${duration} мин. работ, все маршруты</p>${capacity ? `<div class="load-track"><meter min="0" max="${capacity}" value="${Math.min(capacity, duration)}" aria-label="Минуты работ из смены ${escape(m.name)}"></meter></div>` : ''}<button class="text-link cell-detail" type="button" data-schedule="${escape(m.id)}">График</button></div>`;
  }).join('') || '<p class="empty-message">Нет мастеров для выбранных фильтров.</p>';
  document.querySelectorAll('#view-sheet [data-edit],#view-sheet [data-new],#new-booking').forEach(button=>button.hidden=!canView('booking'));
  document.querySelectorAll('#view-sheet [data-schedule]').forEach(button=>button.hidden=!canView('schedule'));
}
function draftFromForm() {
  const data = Object.fromEntries(new FormData(form));
  return { city: '', region: '', district: state.deals.find(d=>d.id===field('dealId').value)?.district || '', lat: '', lon: '', ...data, dealId: field('dealId').value, duration: Number(data.duration), position: field('position').value || '09:00', special: false, status: state.bookings.find(b => b.id === editingBooking)?.status === 'done' ? 'done' : 'planned' };
}
function contactLink(deal){
  const name=escape(deal.client || 'Контакт №'+deal.contactId);
  if(!live || !deal.contactUrl)return name;
  return '<a class="text-link" href="'+escape(deal.contactUrl)+'" target="_blank" rel="noopener noreferrer" title="Открыть контакт в Битрикс24">'+name+'</a>';
}
function renderDealInfo() {
  const deal = state.deals.find(d => d.id === field('dealId').value);
  field('address').readOnly=false;
  $('#deal-info').innerHTML = deal ? `<p><strong>${contactLink(deal)}</strong> · ${escape(deal.phone || '')}</p><p class="muted">${escape(funnelLabel(deal))}</p>${deal.district?'<p>Район — '+escape(deal.district)+'</p>':''}${productsNotice(deal)}<ul class="product-list">${deal.products.map(p => `<li><span>${escape(p.name)} × ${escape(p.quantity ?? 1)}</span><span>${money(p.price, p.currency)}</span></li>`).join('')}</ul>` : '';
}
function updateAvailability() {
  const draft=draftFromForm();
  const details=()=>routeDiagnostics(draft,state,editingBooking,!wialonBlocked())
    .map(line=>'<p class="availability-detail">'+escape(line)+'</p>').join('');
  if(wialonBlocked()){
    $('#booking-assignee').disabled=true;$('#save-booking').disabled=true;
    $('#availability-result').innerHTML=escape(wialonMessage)+details()+
      (wialonMessage===checkingMessage?'':'<button type="button" class="text-link" data-check-availability>Повторить проверку</button>');
    return;
  }
  $('#booking-assignee').disabled=false;
  const selected=$('#booking-assignee').value;
  const result = findSlot(draft, state, editingBooking);
  const choices=result.error?[]:assignmentOptions({...draft,actualStart:result.actualStart || draft.windowStart},state,editingBooking);
  const existing=state.bookings.find(b=>b.id===editingBooking),assigned=masterIds(existing || {}),showAssigned=assigned.length>0 && !formReassigning;
  if(showAssigned)for(const id of assigned){const master=state.masters.find(m=>m.id===id);if(!choices.some(m=>m.id===id))choices.push(master || {id,name:'Сотрудник удален'});}
  options($('#booking-assignee'),choices.map(m=>({value:m.id,label:m.name})),'Ожидает назначения');
  if(showAssigned)$('#booking-assignee').value=assigned[0];
  else if(choices.some(m=>m.id===selected))$('#booking-assignee').value=selected;
  $('#booking-assignee').closest('label').hidden=showAssigned;
  $('#booking-reassign').hidden=!showAssigned;
  $('#save-booking').disabled = bookingSaving || Boolean(pendingSync && pendingSync.dealId===field('dealId').value) || Boolean(runtimeInfo.error) || Boolean(runtimeInfo.loading);
  $('#availability-result').innerHTML = showAssigned ? '<p>Назначенный мастер: <strong>'+escape(masterNames(assigned))+'</strong></p>' : pendingSync?.dealId===field('dealId').value
    ? '<p class="availability-detail">Проверяем подтверждение сохранения…</p>' : result.error
    ? '<p class="availability-detail">'+escape(result.error)+'</p>'+details()
    : candidateSummary({...result,route:draft.route,masterIds:[],masterId:'',candidateIds:result.masterIds})+`<p class="availability-detail">Время выезда<strong>${result.actualStart}–${time(minutes(result.actualStart) + Number(field('duration').value))}</strong></p>`;
}
$('#availability-result').addEventListener('click',event=>{
  if(!event.target.closest('[data-check-availability]'))return;
  wialonMessage=checkingMessage;
  updateAvailability();
  void refreshWialon();
});
window.addEventListener('online',()=>void refreshWialon());
$('#booking-reassign').addEventListener('click',()=>{formReassigning=true;updateAvailability();});

let assigningBooking=null, initialMaster='', assignmentSaving=false;
function assignmentChoices(reset=false){
 const booking=state.bookings.find(b=>b.id===assigningBooking);
 const select=$('#assign-master'),submit=$('#assign-form button[type="submit"]');
 const changed=!booking || booking.status==='cancelled' || (masterIds(booking)[0] || '')!==initialMaster;
 const selected=reset?initialMaster:select.value;
 const candidates=changed?[]:assignmentOptions(booking,state).map(m=>({value:m.id,label:m.name}));
 const unavailable=Boolean(selected && !candidates.some(m=>m.value===selected));
 if(unavailable)candidates.unshift({value:selected,label:masterNames([selected])+' (недоступен)'});
 const signature=JSON.stringify(candidates);
 if(select.dataset.choices!==signature){
   options(select,candidates,'Ожидает назначения — снять мастера');
   select.dataset.choices=signature;
 }
 if(select.value!==selected)select.value=selected;
 select.disabled=assignmentSaving || changed;
 submit.disabled=assignmentSaving || changed || wialonBlocked() || unavailable;
 submit.textContent=assignmentSaving?'Сохраняем…':'Сохранить назначение';
 $('#assignment-status').textContent=changed?'Выезд изменился. Откройте назначение заново.':
   wialonBlocked()?wialonMessage:unavailable?'Мастер недоступен. Выберите другого мастера или снимите назначение.':'График и занятость проверяются при сохранении.';
}
function openAssignment(id){
 const booking=state.bookings.find(b=>b.id===id);
 if(!booking || assignmentSaving)return;
 assigningBooking=id;
 initialMaster=masterIds(booking)[0] || '';
 assignmentChoices(true);
 $('#assign-dialog').showModal();
}
$('#assign-master').addEventListener('change',()=>assignmentChoices());

$('#assign-form').addEventListener('submit',async event=>{
 event.preventDefault();
 if(assignmentSaving)return;
 assignmentChoices();
 if($('#assign-form button[type="submit"]').disabled)return;
 const b=state.bookings.find(b=>b.id===assigningBooking),masterId=$('#assign-master').value;
 try{
  if(masterId){const issue=assignmentError(masterId,b,state);if(issue)throw new Error(issue);}
  assignmentSaving=true;assignmentChoices();
  if(live){const result=await api('/bookings/'+encodeURIComponent(b.id)+'/assign',{masterId,expectedMasterId:initialMaster,revision:state.revision});state.bookings=state.bookings.map(b=>b.id===result.booking.id?result.booking:b);state.revision=result.revision;}
  else if(!await commit(next=>{const booking=next.bookings.find(row=>row.id===b.id);booking.masterIds=masterId?[masterId]:[];booking.masterId=masterId;booking.manualAssignment=Boolean(masterId);const result=masterId?{}:findSlot({...booking,windowStart:booking.actualStart,windowEnd:time(minutes(booking.actualStart)+booking.duration)},next,booking.id);booking.candidateIds=result.masterIds || [];booking.dayRouteMasterIds=result.dayRouteMasterIds || [];booking.settingsMasterIds=result.settingsMasterIds || [];},masterId?'Мастер назначен.':'Назначение снято.'))return;
  $('#assign-dialog').close();renderAll();const warning=state.bookings.find(item=>item.id===b.id)?.removalWarning;notify(warning || (masterId?'Мастер назначен.':'Назначение снято. Ожидает назначения.'),Boolean(warning));if(live){tripUpdates?.postMessage('changed');void loadLiveCalendar();}
 }catch(error){
   notify(error.message,true);
   if(live && ['STATE_CHANGED','MASTER_UNAVAILABLE','BOOKING_NOT_FOUND'].includes(error.code))void loadLiveCalendar().then(()=>assignmentChoices());
 }finally{
   assignmentSaving=false;
   if($('#assign-dialog').open)assignmentChoices();
 }
});
async function cancelFromSheet(id){
 const booking=state.bookings.find(b=>b.id===id);if(!booking)return;
 askConfirm('Точно отменить выезд? Дата и окно приезда в сделке будут очищены, назначенный мастер освободится.',async()=>{
  cancellingBookings.add(id);++calendarGeneration;calendarLoading=false;renderSheet();
  try{
   if(live){const result=await api('/bookings/'+encodeURIComponent(id)+'/cancel',{operationId:crypto.randomUUID()});mergeDeal(result);$('#show-cancelled').checked=false;renderAll();notify('Выезд отменён.');tripUpdates?.postMessage('changed');}
   else await commit(next=>{next.bookings.find(b=>b.id===id).status='cancelled';},'Выезд отменён.');
  }catch(error){notify(error.message,true);}
  finally{cancellingBookings.delete(id);++calendarGeneration;calendarLoading=false;renderSheet();}
 });
}
function fillBooking(values) {
  formReassigning=false;
  if(!bookingSaving){$('#booking-notice').hidden=true;delete $('#booking-notice').dataset.exportId;}
  values={...values,address:normalizeHouse(values.address)};
  form.reset();
  $('#address-map-panel').hidden=true;
  $('#address-map-results').replaceChildren();
  for (const [name, value] of Object.entries(values)) {
    const control = field(name);
    if (control) { if (control.type === 'checkbox') control.checked = Boolean(value); else control.value = value ?? ''; }
  }
  if(live && values.dealId){const d=state.deals.find(d=>d.id===values.dealId);$('#deal-search').value=d ? '№'+d.id+' · '+(d.title||d.client) : '';}
  renderDealInfo(); updateAvailability();
  if(currentView==='booking')void showAddressMap();
  if(values.assignedMasterId && !wialonBlocked())$('#booking-assignee').value=values.assignedMasterId;
}
function resetBooking(position = '09:00', preferredDeal) {
  editingBooking = null;
  const deal = state.deals.find(d => d.id === preferredDeal) || (live ? { id: '', address: '', apartment: '', installationDate: '', comment: '' } : state.deals.find(d => !state.bookings.some(b => b.dealId === d.id && b.status !== 'cancelled')) || state.deals[0]);
  fillBooking({ dealId: deal.id, date: '', route: '', address: deal.address, city: deal.city, region: deal.region, district: deal.district, apartment: deal.apartment, installationDate: deal.installationDate, windowStart: position, windowEnd: time(Math.min(1080, minutes(position) + 180)), position, duration: '', comment: deal.comment, status: 'planned', lat: '', lon: '' });
  $('#booking-title').textContent = 'Запись из сделки'; $('#save-booking').textContent = 'Подтвердить запись'
}
async function editBooking(id) {
  if (live) { const item = state.bookings.find(b => b.id === id); if (item) await loadLiveDeal(item.dealId); return; }
  const booking = state.bookings.find(b => b.id === id);
  if (!booking) return;
  editingBooking = id;
  fillBooking({ ...booking, status: booking.status === 'cancelled' ? 'planned' : booking.status });
  $('#booking-title').textContent = `Выезд по демо-сделке №${booking.dealId}`;
  $('#save-booking').textContent = booking.status === 'cancelled' ? 'Восстановить запись' : 'Сохранить изменения';

}
function askConfirm(message, action) {
  $('#confirm-text').textContent = message; pendingConfirm = action; $('#confirm-dialog').showModal();
}
function confirmDeleteMaster(id){
  const master=state.masters.find(m=>m.id===id && !m.deletedAt);
  if(!master || (live && !runtimeInfo.canManage))return;
  askConfirm('Удалить мастера «'+master.name+'»? Он исчезнет из списка и не будет назначаться на новые выезды. Существующие выезды сохранятся с пометкой «Сотрудник удален».',async()=>{
    try{
      if(live){
        const result=await api('/masters/'+encodeURIComponent(id)+'/delete',{revision:state.revision});
        Object.assign(state,result);renderAll();updateAvailability();notify('Мастер удалён.');
      }else await commit(next=>{
        const current=next.masters.find(m=>m.id===id);current.deletedAt=new Date().toISOString();current.active=false;
      },'Мастер удалён. История выездов сохранена.');
    }catch(error){notify(error.message,true);}
  });
}
function renderMasters() {
  $('#masters-grid').innerHTML=state.masters.filter(m=>!m.deletedAt).map(m=>'<article class="panel master-card"><h3>'+escape(m.name)+'</h3><p>'+(m.active?'Активен':'Неактивен')+(m.source==='manual'?' · Добавлен вручную':'')+'</p><p>'+routesFor(m,state).map(routeLabel).map(escape).join(', ')+'</p><p>Воронки: '+(m.funnels || []).map(id=>funnelOptions().find(f=>f.id===id)?.name || id).map(escape).join(', ')+'</p><p>'+state.bookings.filter(b=>masterIds(b).includes(m.id)&&b.status!=='cancelled').length+' назначенных выездов</p><button class="button small" type="button" data-master="'+escape(m.id)+'">Редактировать</button><button class="button small" type="button" data-schedule="'+escape(m.id)+'">График</button><button class="button small danger" type="button" data-master-delete="'+escape(m.id)+'">Удалить</button></article>').join('') || '<p class="empty-message">Мастеров пока нет.</p>';
  if(live && !runtimeInfo.canManage)document.querySelectorAll('#masters-grid [data-master],#masters-grid [data-master-delete]').forEach(button=>button.hidden=true);
  document.querySelectorAll('#masters-grid [data-schedule]').forEach(button=>button.hidden=!canView('schedule'));
  $('#reserve-masters').innerHTML=[['0','Физические лица'],['6','Юридические лица']].map(([group,label])=>
    '<fieldset><legend>'+label+'</legend>'+state.masters.filter(m=>!m.deletedAt).map(m=>
      '<label class="check"><input type="checkbox" data-group="'+group+'" value="'+escape(m.id)+'" '+(reserveGroups(m).includes(group)?'checked':'')+' '+(live&&!runtimeInfo.canManage?'disabled':'')+'>'+escape(m.name)+'</label>').join('')+'</fieldset>').join('');
  $('#save-reserve').hidden=live&&!runtimeInfo.canManage;
}
$('#save-reserve').addEventListener('click',async()=>{
 const selected=[...document.querySelectorAll('#reserve-masters input:checked')];
 await commit(next=>next.masters.forEach(m=>{
   if(m.deletedAt)return;
   m.reserveGroups=selected.filter(el=>el.value===m.id).map(el=>el.dataset.group);
   delete m.reserve;
 }), 'Резервные мастера сохранены.');
});
function syncMasterChecks(){
  for(const [id,name] of [['master-all-directions','directions'],['master-all-funnels','funnels']]){
    const boxes=[...$('#master-form').querySelectorAll('input[name="'+name+'"]')],count=boxes.filter(b=>b.checked).length;
    $('#'+id).checked=boxes.length>0 && count===boxes.length;$('#'+id).indeterminate=count>0 && count<boxes.length;
  }
}
for(const [id,name] of [['master-all-directions','directions'],['master-all-funnels','funnels']])$('#'+id).addEventListener('change',e=>{document.querySelectorAll('#master-form input[name="'+name+'"]').forEach(box=>box.checked=e.target.checked);syncMasterChecks();});
$('#master-form').addEventListener('change',syncMasterChecks);
let bookingSaving=false;
let accessEntries=[],accessRevision=0,accessLoading=false,accessReady=false;
const removedAccess=new Map();
const sectionLabels={sheet:'Маршрутный лист',booking:'Запись из сделки',schedule:'Графики',masters:'Мастера',warehouse:'Кладовщики'};
const masterDefaults=()=>Object.keys(sectionLabels).filter(id=>id!=='warehouse');
function accessHelp(admin){
  return admin ? 'Если снять галочку, роль сменится на «Мастер» и доступ к настройкам отключится после сохранения.'
    : 'Доступны отмеченные разделы. Настройки доступны администратору приложения.';
}
function renderAccess(){
  $('#access-list').innerHTML=accessEntries.length ? accessEntries.map(row=>{
    const name=escape(row.name || 'Сотрудник №'+row.userId),admin=row.role==='admin';
    return '<article class="access-row" data-access-user="'+escape(row.userId)+'"><div><h3>'+name+'</h3><button type="button" class="button danger small" data-remove-access>Удалить из прав</button></div><label>Роль<select aria-label="Роль — '+name+'" data-access-role><option value="admin" '+(admin?'selected':'')+'>Админ</option><option value="master" '+(row.role==='master'?'selected':'')+'>Мастер</option><option value="storekeeper" '+(row.role==='storekeeper'?'selected':'')+'>Кладовщик</option></select></label><fieldset><legend>Доступные разделы</legend><div class="access-sections">'+Object.entries(sectionLabels).map(([id,label])=>'<label class="check"><input type="checkbox" value="'+id+'" '+(admin || row.sections.includes(id)?'checked':'')+'>'+label+'</label>').join('')+'</div><p class="field-help" data-access-help>'+accessHelp(admin)+'</p></fieldset></article>';
  }).join('') : '<p class="muted">Добавьте сотрудника Битрикс24, чтобы настроить его права.</p>';
  $('#save-access').disabled=accessLoading || !accessReady;
}
async function loadAccess(){
  if(accessLoading)return;
  accessReady=false;accessLoading=true;$('#save-access').disabled=true;
  try{
    const result=await api('/access');removedAccess.clear();accessReady=true;accessEntries=result.entries;accessRevision=result.revision;renderAccess();
  }catch(error){notify(error.message,true);}
  finally{accessLoading=false;$('#save-access').disabled=!accessReady;}
}
$('#access-list').addEventListener('change',event=>{
  const row=event.target.closest('[data-access-user]');
  const entry=accessEntries.find(item=>item.userId===row?.dataset.accessUser);
  if(!entry || accessLoading)return;
  if(event.target.matches('input[type="checkbox"]')){
    entry.sections=[...row.querySelectorAll('input:checked')].map(box=>box.value);
    if(entry.role!=='admin' || event.target.checked)return;
    entry.role='master';
    row.querySelector('[data-access-role]').value=entry.role;
  }else if(event.target.matches('[data-access-role]')){
    entry.role=event.target.value;
    if(entry.role==='storekeeper')entry.sections=['warehouse'];
    if(entry.role==='master')entry.sections=masterDefaults();
  }else return;
  const admin=entry.role==='admin';
  row.querySelectorAll('input[type="checkbox"]').forEach(box=>{
    box.checked=admin || entry.sections.includes(box.value);
  });
  row.querySelector('[data-access-help]').textContent=accessHelp(admin);
});
$('#access-list').addEventListener('click',event=>{
  if(!event.target.closest('[data-remove-access]') || accessLoading || !accessReady)return;
  const id=event.target.closest('[data-access-user]').dataset.accessUser;
  const entry=accessEntries.find(item=>item.userId===id);
  if(!entry)return;
  askConfirm('Удалить из прав доступа сотрудника «'+entry.name+'»? Мастер и выезды сохранятся. Изменение вступит в силу после сохранения прав.',()=>{
    removedAccess.set(id,entry);
    accessEntries=accessEntries.filter(item=>item.userId!==id);
    renderAccess();notify('Чтобы применить удаление, нажмите «Сохранить права».');
  });
});
async function persistAccess(entries){
  if(accessLoading)return;
  accessLoading=true;$('#save-access').disabled=true;
  try{const result=await api('/access',{entries,revision:accessRevision});removedAccess.clear();accessEntries=result.entries;accessRevision=result.revision;state.revision=result.revision;renderAccess();notify('Права сохранены.');}
  catch(error){if(error.code==='ACCESS_CHANGED'){accessEntries=[];await initializeRuntime();notify('Права изменены. Доступ обновлён.');}else notify(error.message,true);}
  finally{accessLoading=false;$('#save-access').disabled=!accessReady;}
}
$('#access-form').addEventListener('submit',async event=>{
  event.preventDefault();
  if(!accessReady || accessLoading)return;
  await persistAccess(accessEntries.map(({userId,role,sections})=>({userId,role,sections:role==='admin'?[]:sections})));
});
function syncMasterSource(){
  const manual=$('#master-source').value==='manual';
  $('#master-bitrix-fields').hidden=manual;$('#master-manual-fields').hidden=!manual;
  $('#employee-search').required=!manual;$('#employee-search').disabled=manual;
  $('#master-name').required=manual;$('#master-name').disabled=!manual;
  $('#master-employee').disabled=manual || Boolean(editingMaster);
}
$('#master-source').addEventListener('change',()=>{
  clearTimeout(employeeTimer);++employeeGeneration;syncMasterSource();$('#master-error').hidden=true;
  if($('#master-source').value==='bitrix' && !editingMaster)void loadEmployees('');
});
function openMaster(id = null) {
  editingMaster = id;
  const master = state.masters.find(m => m.id === id);
  const masterForm = $('#master-form'); masterForm.reset();
  $('#master-source').value=master?.source || 'bitrix';$('#master-source').disabled=Boolean(master);
  $('#employee-search').value = '';
  masterForm.elements.namedItem('wialon').value = master?.wialon || '';
  $('#master-employee').disabled = Boolean(master);
  $('#employee-search').readOnly = Boolean(master);
  $('#employee-search').value = master?.name || '';
  $('#master-directions').innerHTML = routeOptions().map(route => `<label class="check"><input name="directions" type="checkbox" value="${escape(route.id)}" ${master?.directions?.includes(route.id) ? 'checked' : ''}>${escape(route.label)}</label>`).join('');
  employeeResults = master ? [{id: master.bitrixUserId || String(501 + state.masters.indexOf(master)),name: master.name}] : [];
  renderEmployees(master?.bitrixUserId || employeeResults[0]?.id || '');
  if (!master && $('#master-source').value==='bitrix') loadEmployees('');
  masterForm.elements.namedItem('name').value = master?.name || '';
  masterForm.elements.namedItem('active').checked = master ? master.active : true;
  $('#master-funnels').innerHTML=funnelOptions().map(f=>'<label class="check"><input name="funnels" type="checkbox" value="'+escape(f.id)+'" '+(master?.funnels?.includes(f.id)?'checked':'')+'>'+escape(f.name)+'</label>').join('');
  syncMasterChecks();syncMasterSource();
  $('#master-dialog-title').textContent = master ? 'Редактирование мастера' : 'Новый мастер';
  $('#master-error').hidden = true; $('#master-dialog').showModal();
  $('#load-wialon-units').hidden=!live || !runtimeInfo.wialon?.enabled;
}
$('#load-wialon-units').addEventListener('click',async event=>{
  const button=event.currentTarget;button.disabled=true;
  try{const units=await api('/wialon/units');$('#wialon-units').innerHTML=units.map(u=>'<option value="'+escape(u.id)+'">'+escape(u.name)+'</option>').join('');notify('Объекты Wialon загружены. Выберите ID в поле сопоставления.');}
  catch(error){$('#master-error').textContent=error.message;$('#master-error').hidden=false;}
  finally{button.disabled=false;}
});
function renderSchedule(){scheduleUI.render();}
function renderAll() { renderSelectors(); renderSheet(); renderMasters(); renderSchedule(); if (currentView === 'booking') { renderDealInfo(); updateAvailability(); } }

document.addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.dataset.view) { requestedView=button.dataset.view; if (!runtimeInfo.error && !runtimeInfo.loading) $('#notice').hidden = true; showView(button.dataset.view); }
  if ((runtimeInfo.loading || runtimeInfo.error) && !button.dataset.view) return;
  if (button.dataset.new) { if (live && contextId) {showView('booking');void loadLiveDeal(contextId);} else { resetBooking(button.dataset.new); showView('booking'); } }
  if (button.dataset.edit) editBooking(button.dataset.edit);
  if(button.dataset.assign)openAssignment(button.dataset.assign);
  if(button.dataset.cancel)cancelFromSheet(button.dataset.cancel);
  if(button.dataset.wialonRetry){button.disabled=true;void api('/wialon/bookings/'+encodeURIComponent(button.dataset.wialonRetry)+'/retry',{}).then(()=>{notify('Повторная проверка Wialon запущена.');return refreshWialon();}).catch(error=>notify(error.message,true)).finally(()=>{button.disabled=false;});}
  if(button.dataset.closeDialog)$('#'+button.dataset.closeDialog).close();
  if (button.dataset.master) openMaster(button.dataset.master);
  if(button.dataset.masterDelete)confirmDeleteMaster(button.dataset.masterDelete);

  if (button.dataset.schedule) { $('#schedule-master').value = button.dataset.schedule; showView('schedule'); }
});
for (const id of ['sheet-date', 'route-filter', 'city-filter', 'funnel-filter', 'master-filter', 'type-filter', 'show-cancelled', 'assignment-filter']) $('#' + id).addEventListener('change', renderSheet);
$('#search-filter').addEventListener('input', renderSheet);
$('#new-booking').addEventListener('click', () => { if (live && contextId) { showView('booking');void loadLiveDeal(contextId); return; } resetBooking(); showView('booking'); });
form.addEventListener('input', updateAvailability);
$('#booking-deal').addEventListener('change', async () => {
  if (live) { await loadLiveDeal(field('dealId').value); return; }
  const id = field('dealId').value, existing = state.bookings.find(b => b.dealId === id && b.status !== 'cancelled');
  if (existing) editBooking(existing.id); else resetBooking(field('position').value, id);
});
field('address').addEventListener('change',()=>{field('address').value=normalizeHouse(field('address').value);});
form.addEventListener('submit', async event => {
  event.preventDefault();if(bookingSaving)return; $('#booking-notice').hidden=true;field('address').value=normalizeHouse(field('address').value); const draft = draftFromForm();
  bookingSaving=true;$('#save-booking').disabled=true;
  delete $('#booking-notice').dataset.exportId;
  try {
    if(wialonBlocked()){notify('Не удалось перенести в Wialon. Причина: '+wialonMessage,true);return;}
    if (await commit(next => {
    if (next.bookings.some(b => b.dealId === draft.dealId && b.status !== 'cancelled' && b.id !== editingBooking)) throw new Error('В этой сделке уже есть активный выезд. Откройте его для переноса.');
    const chosen=$('#booking-assignee').value;
    const slot = findSlot(draft, next, editingBooking,chosen?[chosen]:[]); if (slot.error) throw new Error(slot.error);
    if(chosen){const issue=assignmentError(chosen,{...draft,actualStart:slot.actualStart},next,editingBooking);if(issue)throw new Error(issue);}
    const booking = { ...draft, ...slot,manualAssignment:Boolean(chosen),candidateIds:slot.masterIds,masterIds:chosen?[chosen]:[],masterId:chosen, id: editingBooking || crypto.randomUUID() };
    const index = next.bookings.findIndex(b => b.id === editingBooking);
    if (index >= 0) next.bookings[index] = booking; else next.bookings.push(booking);
    const deal = next.deals.find(d => d.id === draft.dealId);
    Object.assign(deal, { address: draft.address, city: draft.city, region: draft.region, district: draft.district, apartment: draft.apartment, installationDate: draft.installationDate, comment: draft.comment, date: draft.date, windowStart: draft.windowStart, windowEnd: draft.windowEnd, service: deal.products.map(p => p.name).join('; '), demoStage: 'Время назначено' });
  }, editingBooking ? 'Выезд изменён. Демо-сделка и маршрутный лист обновлены.' : 'Выезд сохранён. Ожидает назначения мастера.')) {
    $('#sheet-date').value = draft.date;
    editingBooking=state.bookings.find(b=>b.dealId===draft.dealId)?.id || null;
    if(live)await loadLiveDeal(draft.dealId);
  }} finally {bookingSaving=false;updateAvailability();}
});
$('#confirm-no').addEventListener('click', () => { pendingConfirm = null; $('#confirm-dialog').close(); });
$('#confirm-yes').addEventListener('click', () => { const action = pendingConfirm; pendingConfirm = null; $('#confirm-dialog').close(); action?.(); });
$('#confirm-dialog').addEventListener('cancel', () => pendingConfirm = null);
$('#reset-demo').addEventListener('click', () => askConfirm('Сбросить вымышленные записи и графики в этом браузере? Все ваши изменения демо будут заменены исходным примером.', () => {
  const next = createDemoState(); next.revision = state.revision + 1;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { notify('Не удалось сбросить демо: хранилище браузера недоступно.', true); return; }
  state = next; $('#sheet-date').value = DEMO_DATE; $('#route-filter').value = ROUTES[0]; $('#city-filter').value = ''; $('#district-filter').value = ''; $('#funnel-filter').value = ''; $('#master-filter').value = ''; $('#type-filter').value = ''; $('#search-filter').value = ''; $('#show-cancelled').checked = false;
  renderAll(); resetBooking(); showView('sheet'); notify('Демонстрационные данные восстановлены.');
}));
$('#add-master').addEventListener('click', () => openMaster());
$('#close-master').addEventListener('click', () => $('#master-dialog').close());
$('#master-form').addEventListener('submit', async event => {
  event.preventDefault(); const data = new FormData(event.currentTarget);
  const source=$('#master-source').value,manual=source==='manual';
  const bitrixUserId = manual ? '' : $('#master-employee').value;
  const name = manual ? $('#master-name').value.trim() : employeeResults.find(p => p.id === bitrixUserId)?.name || state.masters.find(m => m.id === editingMaster)?.name || '';
  const funnels = data.getAll('funnels');
  if ((!manual && !bitrixUserId) || !name) { $('#master-error').textContent = manual?'Укажите ФИО мастера.':'Выберите сотрудника Битрикс24.'; $('#master-error').hidden = false; return; }
  if (await commit(next => {
    const existing = next.masters.find(m => m.id === editingMaster);
    const changes = { source,name, bitrixUserId, funnels, directions: data.getAll('directions'), wialon: String(data.get('wialon') || ''), active: data.has('active') };
    if (existing) Object.assign(existing, changes);
    else next.masters.push({ ...changes, id: crypto.randomUUID(), week: structuredClone(createDemoState().masters[0].week), exceptions: {} });
  }, 'Данные мастера сохранены. Доступность и конфликты пересчитаны.')) $('#master-dialog').close();
});
window.addEventListener('storage', event => {
  if (live) return;
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  try { state = readStorage() || createDemoState(); renderAll(); notify('Демо-данные обновлены в другой вкладке. Проверьте несохранённые формы.'); } catch { notify('Не удалось загрузить изменения из другой вкладки.', true); }
});

let lastHeight = 0;
function resizeFrame() {
  const height = Math.ceil($('main').getBoundingClientRect().bottom + window.scrollY + 24);
  if (window.parent !== window && height !== lastHeight) { lastHeight = height; window.parent.postMessage({ type: 'vibe:resize', height }, '*'); }
}
new ResizeObserver(resizeFrame).observe($('main'));
window.addEventListener('load', resizeFrame);

function mergeDeal(result) {
  const deal = result.deal;
  state.deals = state.deals.filter(d => d.id !== deal.id).concat(deal);
  state.bookings = state.bookings.filter(b => b.dealId !== deal.id);
  if (result.booking) state.bookings.push(result.booking);
  if (result.revision !== undefined) state.revision = result.revision;
}
function mergeRows(current,incoming,key){
  const rows=new Map(current.map(row=>[row[key],row]));
  for(const row of incoming){rows.delete(row[key]);rows.set(row[key],row);}
  return [...rows.values()];
}
let dealGeneration=0;
async function loadLiveDeal(id,{preserve=false}={}) {
  const generation=++dealGeneration;
  if (!id) return;
  const contactId=state.deals.find(d=>d.id===id)?.contactId;
  try {
    if (contextId && id !== contextId) { notify('Вкладка открыта из другой сделки. Для поиска используйте отдельное приложение.', true); return; }
    const result = await api(`/deals/${encodeURIComponent(id)}`);
    if(generation!==dealGeneration || (preserve && field('dealId').value!==id))return;
    if(preserve && contactId && result.deal.contactId!==contactId){
      notify('У сделки изменился контакт. Введённые данные сохранены в форме. Откройте сделку заново, чтобы не перенести их другому клиенту.',true);return;
    }
    pendingSync=result.pendingOperation || null;
    mergeDeal(result); renderSelectors(id);
    const deal = result.deal, booking = result.booking;
    editingBooking = booking?.status !== 'cancelled' ? booking?.id || null : null;
    if(preserve){
      const chosen=$('#booking-assignee').value;
      renderDealInfo();updateAvailability();
      if(chosen && !$('#booking-assignee').value){
        notify('Сделка перечитана. Выбранный мастер больше не подходит. Проверьте назначение перед сохранением.',true);return;
      }
      notify('Сделка перечитана. Данные формы сохранены. Проверьте их перед подтверждением.');
    }else fillBooking({ ...deal, dealId: deal.id, date: editingBooking ? booking.date : '',
      windowStart: deal.windowStart || '09:00', windowEnd: deal.windowEnd || '12:00',
      route: editingBooking ? booking.route : '', lat: addressPoint(deal.addressValue)?.lat ?? '', lon: addressPoint(deal.addressValue)?.lon ?? '', position: booking?.position || '09:00', duration: editingBooking ? booking.duration : '',assignedMasterId:editingBooking ? masterIds(booking)[0] || '' : '' });
    $('#booking-title').textContent = `Выезд по сделке №${deal.id}`;
    $('#save-booking').textContent = booking && booking.status !== 'cancelled' ? 'Сохранить изменения' : 'Подтвердить запись';

  } catch (error) { notify(error.message, true); }
}
let calendarGeneration = 0;
let productQueue=Promise.resolve(), productDate='';
function queueProducts(page,generation){
  if(!page.productsJob)return;
  productQueue=productQueue.catch(()=>{}).then(async()=>{
    if(generation!==calendarGeneration)return;
    const pending=page.deals.filter(d=>d.productsPending);
    let products;
    try{products=await api('/read-jobs/'+page.productsJob);}
    catch(error){
      products=pending.map(d=>({id:d.id,productsUnavailable:true,productsErrorCode:error.code || 'PRODUCTS_UNAVAILABLE'}));
    }
    for(const result of products){
      const deal=pending.find(d=>d.id===result.id);
      if(deal && state.deals.includes(deal))Object.assign(deal,result,{productsPending:false});
    }
    if(currentView==='sheet' && generation===calendarGeneration)renderSheet();
  });
}
let loadedDate='';
function loadingSheet(active){
  $('#sheet-loader').hidden=!active;
  $('#view-sheet').setAttribute('aria-busy',String(active));
  $('.sheet-layout').inert=active;
}
async function loadLiveCalendar(more = false,refresh=false) {
  if (!live || !canView('sheet') || runtimeInfo.loading || runtimeInfo.error || cancellingBookings.size) return;
  if (more && calendarLoading) return;
  const generation = ++calendarGeneration, date = $('#sheet-date').value;
  if(!validDate(date)){loadingSheet(false);calendarLoading=false;$('#refresh-calendar').disabled=false;return;}
  if(productDate!==date || refresh){productQueue=Promise.resolve();productDate=date;}
  loadingSheet(!more && (loadedDate!==date || refresh));
  if(!more)renderSheet();
  calendarLoading = true; $('#refresh-calendar').disabled = true;
  try {
    let cursor = more ? calendarCursor : null, first = true;
    for (let page = 0; page < 12; page++) {
      const result = await api('/calendar?' + new URLSearchParams({ date,view:'sheet',...(refresh?{refresh:'1'}:{}), ...(cursor ? {cursor} : {}) }));
      if (generation !== calendarGeneration) return;
      if (first && !more) state.bookings = state.bookings.filter(b => b.date !== date);
      first = false;
      state.districts=result.districts || [];
      state.deals=mergeRows(state.deals,result.deals,'id');
      void syncNextAssignment(result.bookings);
      state.bookings=mergeRows(state.bookings,result.bookings,'dealId');
      state.revision = Math.max(state.revision,result.revision);
      queueProducts(result,generation);
      if(result.warning)notify(result.warning,true);
      cursor = result.next; calendarCursor = cursor;
      renderSheet();
      if (!cursor) break;
    }
    refreshLocationFilters();
    loadedDate=date;
    $('#calendar-more').hidden = !calendarCursor;
  } catch (error) { if (generation === calendarGeneration) notify(error.message, true); }
  finally { if (generation === calendarGeneration) { loadingSheet(false);calendarLoading = false; $('#refresh-calendar').disabled = false; } }
}
async function saveCalendar(id,payload,change,message){
  if(!live)return commit(change,message);
  try{
    const master=state.masters.find(m=>m.id===id);
    const result=await api('/masters/'+encodeURIComponent(id)+'/calendar',{
      ...payload,revision:state.revision,calendarBase:calendarBase(master,payload)
    });
    state.masters=state.masters.map(master=>master.id===result.master.id?result.master:master);state.revision=Math.max(state.revision,result.revision);
    renderAll();notify(message);return true;
  }catch(error){notify(error.message,true);return false;}
}
async function commitLive(change,message) {
  try {
    const next = structuredClone(state); change(next);
    const changed = next.bookings.find(b => JSON.stringify(b) !== JSON.stringify(state.bookings.find(old => old.id === b.id)));
    if (changed) {
      if(pendingSync?.dealId===changed.dealId){notify('Подтверждение сохранения ещё проверяется.');return false;}
      const deal = state.deals.find(d => d.id === changed.dealId);
      if (!deal?.revision) throw new Error('Загрузите актуальную сделку перед сохранением.');
      pendingSync = { dealId:changed.dealId, operationId: crypto.randomUUID(), expectedRevision: deal.revision,assignedMasterId:masterIds(changed)[0] || '', draft: changed, cancel: changed.status === 'cancelled' };
      updateAvailability();
      const result = await api('/bookings', pendingSync);
      mergeDeal(result); pendingSync = null;
      if(result.booking?.awaitingExport){
        editingBooking=result.booking.id;
        $('#booking-notice').dataset.exportId=editingBooking;
        $('#save-booking').textContent='Сохранить изменения';
        renderAll();
        notify('Не удалось перенести в Wialon. Причина: '+(result.exportError || result.booking.wialon?.message || 'Нет подтверждения.')+' Данные CRM сохранены.',true);
        return false;
      }
      renderAll(); notify(result.booking?.removalWarning || 'Выезд сохранён.',Boolean(result.booking?.removalWarning));tripUpdates?.postMessage('changed');
    } else {
      const result = await api('/settings', { revision: state.revision, masters: next.masters.filter(m=>!m.deletedAt) });
      Object.assign(state, result); renderAll(); notify(message || 'Настройки сохранены на сервере приложения.');
    }
    return true;
  } catch (error) {
    if(bookingSaving && error.code?.startsWith('WIALON_')){
      pendingSync=null;
      notify('Не удалось перенести в Wialon. Причина: '+error.message,true);
      return false;
    }
    if (!['CRM_SYNC_UNCERTAIN', 'APP_UNAVAILABLE'].includes(error.code) && !(error.status >= 500)) pendingSync = null;
    updateAvailability(); notify(error.message, true); return false;
  }
}
function renderEmployees(selected = '') {
  const existing = state.masters.filter(m => !m.deletedAt && m.source!=='manual' && m.id !== editingMaster).map(m => m.bitrixUserId || String(501 + state.masters.indexOf(m)));
  options($('#master-employee'), employeeResults.filter(p => !existing.includes(p.id)).map(p => ({value:p.id,label:p.name})), 'Выберите сотрудника');
  if (selected) $('#master-employee').value = selected;
  if($('#master-employee').value){$('#employee-search').value=$('#master-employee').selectedOptions[0]?.textContent || '';$('#master-form').elements.namedItem('name').value=$('#employee-search').value;}
}
let employeeDirectory = null, employeeRequest = null, employeeGeneration = 0;
async function loadEmployees(query) {
  if($('#master-source').value==='manual')return;
  const generation=++employeeGeneration;
  $('#master-error').hidden=true;
  if(!employeeDirectory) { options($('#master-employee'),[],'Загрузка сотрудников…');$('#master-employee').disabled=true; }
  try {
    if(!employeeDirectory) {
      employeeRequest ||= live ? api('/employees?q=') : Promise.resolve([
        ...createDemoState().masters.map((m,i)=>({id:String(501+i),name:m.name})),{id:'601',name:'Тестовый мастер Алексей'},{id:'602',name:'Тестовый мастер Ольга'}
      ]);
      try{employeeDirectory=await employeeRequest;}finally{employeeRequest=null;}
    }
    if(generation!==employeeGeneration || editingMaster || $('#master-source').value==='manual')return;
    const words=query.toLocaleLowerCase('ru').trim().split(/\s+/).filter(Boolean);
    employeeResults=employeeDirectory.filter(p=>words.every(word=>p.name.toLocaleLowerCase('ru').includes(word)));
    $('#master-employee').disabled=false;renderEmployees();
    if(!$('#master-employee').options.length || $('#master-employee').options.length===1) { $('#master-error').textContent='Подходящие сотрудники не найдены или уже добавлены.';$('#master-error').hidden=false; }
  } catch(error) {
    if(generation!==employeeGeneration || $('#master-source').value==='manual')return;
    options($('#master-employee'),[],'Список сотрудников недоступен');$('#master-employee').disabled=true;
    $('#master-error').textContent=error.message;$('#master-error').hidden=false;
  }
}
let employeeTimer, dealTimer, dealSearchGeneration = 0;
$('#master-employee').addEventListener('change',()=>{$('#master-form').elements.namedItem('name').value=$('#master-employee').selectedOptions[0]?.textContent || '';});
$('#employee-search').addEventListener('input',event=>{clearTimeout(employeeTimer);employeeTimer=setTimeout(()=>loadEmployees(event.target.value),250);});
let dealLookup = Promise.resolve();
function loadDealChoices(query) {
  const generation=++dealSearchGeneration;
  dealLookup=dealLookup.then(async()=>{
  if(generation!==dealSearchGeneration)return;
  const selected=field('dealId').value;
  options($('#booking-deal'),[],'Поиск сделок…');
  try {
    const results=live ? await api('/deals?'+new URLSearchParams({q:query})) : state.deals.filter(d=>!query || (d.id+' '+d.client).toLowerCase().includes(query.toLowerCase()));
    if(generation!==dealSearchGeneration)return;
    dealResults=results;
    const chosen=state.deals.find(d=>d.id===selected);
    const choices=chosen && !results.some(d=>d.id===selected) ? [chosen,...results] : results;
    options($('#booking-deal'),choices.map(d=>({value:d.id,label:'№'+d.id+' · '+(d.title || d.client)})),results.length?'Выберите сделку':'Сделки не найдены');
    if(chosen)field('dealId').value=selected;
  } catch(error) { if(generation===dealSearchGeneration){options($('#booking-deal'),[],'Не удалось загрузить сделки');notify(error.message,true);} }
  });
  return dealLookup;
}
$('#deal-search').addEventListener('input',event=>{
  clearTimeout(dealTimer);++dealSearchGeneration;
  const query=event.target.value.trim();dealTimer=setTimeout(()=>loadDealChoices(query),350);
});
$('#refresh-references').addEventListener('click',async()=>{
  if(document.querySelector('dialog[open]')){notify('Закройте окно редактирования перед обновлением справочников.',true);return;}
  const button=$('#refresh-references');button.disabled=true;button.textContent='Загрузка…';
  try {
    const fresh=await api('/bootstrap?refresh=1');
    state={...state,revision:fresh.state.revision,routeOptions:fresh.state.routeOptions,funnelOptions:fresh.state.funnelOptions,masters:fresh.state.masters,groups:fresh.state.groups};
    runtimeInfo={...runtimeInfo,user:fresh.user,canManage:fresh.canManage,appAccess:fresh.appAccess};
    employeeDirectory=null;renderAll();updateAvailability();
    $('#add-master').disabled=!fresh.canManage;
    applyAccess();notify(fresh.warning || 'Данные обновлены.',Boolean(fresh.warning));
  }catch(error){notify(error.message,true);}
  finally{button.disabled=false;button.textContent='Подгрузить данные';}
});
$('#refresh-calendar').addEventListener('click', () => loadLiveCalendar(false,true));
$('#calendar-more').addEventListener('click', () => loadLiveCalendar(true));
$('#sheet-date').addEventListener('change', () => { if (live) loadLiveCalendar(); });
$('#reload-deal').addEventListener('click', () => { if (live) void loadLiveDeal(field('dealId').value,{preserve:true}); else renderDealInfo(); });

function disableDataControls(disabled) {
  document.querySelectorAll('form input,form select,form textarea,form button:not([data-view]),#add-master,#new-booking,#reload-deal,#refresh-calendar,#reset-demo,#calendar-more,#refresh-references').forEach(el => el.disabled = disabled);
}
async function initializeRuntime() {
  if (initializing) return;
  initializing = true; runtimeInfo.loading = true;
  $('#retry-connection').hidden = false; $('#retry-connection').disabled = true; $('#retry-connection').textContent = 'Загрузка данных…';
  $('#mode-badge').textContent = 'Загрузка данных'; disableDataControls(true);
  notify('Загружаем данные Битрикс24. Разделы приложения доступны; формы откроются после загрузки.');
  try {
    runtimeInfo = {...await runtime(),loading:false}; live = runtimeInfo.mode === 'bitrix';
    state = live ? runtimeInfo.state || emptyState() : createDemoState();
    let storageError = '';
    if (!live) { try { state = readStorage() || state; } catch { storageError = 'Не удалось прочитать демо-данные. Проверьте хранилище браузера.'; } }
    calendarGeneration++; calendarCursor = null; calendarLoading = false; dealResults = []; editingBooking = null;
    disableDataControls(false);
    $('#mode-badge').textContent = runtimeInfo.error ? 'Данные недоступны' : live ? 'Битрикс24' : 'Тестовая версия';
    $('#reset-demo').hidden = live;
    $('#refresh-references').hidden = !live;
    $('#open-logistics').hidden=!live || !runtimeInfo.wialon?.enabled;
    if(runtimeInfo.wialon?.logisticsUrl)$('#open-logistics').href=runtimeInfo.wialon.logisticsUrl;
    $('#refresh-calendar').hidden = !live;

    if (live) {
      $('.demo-rule').innerHTML = '<summary>Как считается доступность</summary><p>Работа целиком помещается в окно клиента и смену мастера. Шаг планирования — 30 минут, между выездами — 30 минут на дорогу. Итоговый резерв проверяется сервером при сохранении.</p>';
      $('#reload-deal').hidden = false;
      $('#view-booking .section-heading .muted').hidden = true;
      $('.app-footer span').textContent = `Версия ${runtimeInfo.version || 'не определена'} · Битрикс24`;
      const now = new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Minsk'}).format(new Date());
      $('#sheet-date').value = now; scheduleUI.setDate(now);
      $('#add-master').disabled = !runtimeInfo.canManage;
    }
    renderSelectors();
    for(const select of document.querySelectorAll('.filters select')){select.selectedIndex=-1;rebuildFilter(select);}
    if(!live || runtimeInfo.error)loadingSheet(false);
    wialonReady=false;wialonMessage=checkingMessage;
    renderAll(); resetBooking();
    applyAccess();
    if(!runtimeInfo.error && runtimeInfo.wialon?.enabled)void refreshWialon();
    if (!runtimeInfo.error && contextId && live && canView('booking')) {
      $('#deal-search').readOnly = true; $('#booking-deal').disabled = true;
      await loadLiveDeal(contextId);
    } else if (!runtimeInfo.error && contextId && !live && state.deals.some(d => d.id === contextId)) {
      const booking = state.bookings.find(b => b.dealId === contextId);
      if (booking) editBooking(booking.id); else resetBooking('09:00',contextId);
    }
    if(!runtimeInfo.error && canView(requestedView))showView(requestedView);
    if (runtimeInfo.error) {
      disableDataControls(true);
      notify(runtimeInfo.error + ' Нажмите «Повторить загрузку». Разделы доступны, сохранение отключено до восстановления данных.', true);
    } else if (runtimeInfo.warning) notify(runtimeInfo.warning,true);
    else if (storageError) notify(storageError,true);
    else if ($('#notice').textContent.startsWith('Загружаем данные')) $('#notice').hidden = true;
  } catch {
    loadingSheet(false);
    runtimeInfo = {...runtimeInfo,loading:false,error:'Не удалось запустить интерфейс. Повторите загрузку данных.'};
    disableDataControls(true); notify(runtimeInfo.error,true);
  } finally {
    initializing = false; runtimeInfo.loading = false;
    $('#retry-connection').hidden = !runtimeInfo.error; $('#retry-connection').disabled = false; $('#retry-connection').textContent = 'Повторить загрузку';
  }
}
$('#retry-connection').addEventListener('click', () => initializeRuntime());
createPicker($('#deal-search'),$('#booking-deal'));
createPicker($('#employee-search'),$('#master-employee'));
const showAddressMap=setupMaps({field,notify,escape,masterNames,state:()=>state,api,live:()=>live});
const warehouse=setupWarehouse({api,live:()=>live,state:()=>state,escape,options});
const scheduleUI=setupSchedule({saveCalendar,state:()=>state,canManage:()=>!live || Boolean(runtimeInfo.canManage),routeOptions,notify,escape,dateLabel});
renderAll(); resetBooking();
loadingSheet(true);
void initializeRuntime();
function refreshWarehouse(){
  if(live && currentView==='warehouse' && !runtimeInfo.error && !runtimeInfo.loading && document.visibilityState==='visible' && !document.querySelector('dialog[open]'))void warehouse.refresh();
}
setInterval(refreshWarehouse,15000);
setInterval(() => { if (live && currentView === 'sheet' && document.visibilityState==='visible' && !calendarLoading && !document.querySelector('dialog[open]')) loadLiveCalendar(); }, 15000);
setInterval(()=>{if(document.visibilityState==='visible')void refreshWialon();},2000);
// Active forms also need Gateway requests; calendar refresh only covers the sheet.
let lastActivity = Date.now();
for (const event of ['pointerdown','keydown','input']) document.addEventListener(event, () => { lastActivity = Date.now(); }, {passive:true});
setInterval(() => {
  if (live && !runtimeInfo.error && document.visibilityState === 'visible' && Date.now() - lastActivity < 5 * 60000) api('/runtime').catch(() => {});
}, 4 * 60000);

let checkingSave=false;
setInterval(async()=>{
  if(!live || bookingSaving || !pendingSync || checkingSave || document.visibilityState!=='visible')return;
  checkingSave=true;const operation=pendingSync;
  try{
    const result=await api('/deals/'+operation.dealId);
    if(pendingSync?.operationId!==operation.operationId)return;
    const desired=operation.draft || {},keys=Object.keys(desired).filter(k=>['address','apartment','date','windowStart','windowEnd','comment','installationDate'].includes(k)),same=keys.length>0 && keys.every(k=>String(result.deal[k] ?? '')===String(desired[k] ?? ''));
    if(!result.pendingOperation && (same || result.confirmedOperationIds?.includes(operation.operationId))){mergeDeal(result);pendingSync=null;renderAll();updateAvailability();notify(result.booking?.awaitingExport?'Не удалось перенести в Wialon. Причина: '+(result.booking.wialon?.message || 'Нет подтверждения.'):'Выезд сохранён.',Boolean(result.booking?.awaitingExport));tripUpdates?.postMessage('changed');}
  }catch(error){if(![403,404].includes(error.status))notify(error.message,true);}
  finally{checkingSave=false;}
},5000);
const tripUpdates=typeof BroadcastChannel==='function'?new BroadcastChannel('yuktari-trip-updates'):null;
function refreshVisible(){refreshWarehouse();if(live && currentView==='sheet' && document.visibilityState==='visible' && !calendarLoading)void loadLiveCalendar();}
tripUpdates?.addEventListener('message',refreshVisible);
window.addEventListener('focus',refreshVisible);
document.addEventListener('visibilitychange',refreshVisible);

createPicker($('#access-employee-search'),$('#access-employee'));
$('#access-employee-search').addEventListener('focus',async()=>{
  try{
    if(!employeeDirectory){
      employeeRequest ||= api('/employees?q=');
      try{employeeDirectory=await employeeRequest;}finally{employeeRequest=null;}
    }
    options($('#access-employee'),employeeDirectory.filter(p=>!accessEntries.some(row=>row.userId===p.id)).map(p=>({value:p.id,label:p.name})),'Выберите сотрудника');
  }catch(error){notify(error.message,true);}
});
$('#add-access-employee').addEventListener('click',()=>{
  const select=$('#access-employee'),userId=select.value;
  if(!accessReady || accessLoading || !userId || accessEntries.some(row=>row.userId===userId)){notify('Выберите нового сотрудника Битрикс24.',true);return;}
  accessEntries.unshift(removedAccess.get(userId) || {userId,name:select.selectedOptions[0].textContent,role:'master',sections:masterDefaults()});
  removedAccess.delete(userId);
  select.value='';$('#access-employee-search').value='';renderAccess();
});
$('#district-filter').addEventListener('change',renderSheet);
