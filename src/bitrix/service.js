import { randomUUID } from 'node:crypto';
import {warehouseEligible,warehouseRows} from '../../public/js/warehouse.js';
import {normalizeHouse} from '../../public/js/planner.js';
import { AppError, requireId } from './errors.js';
import { calendarBase, reserveGroups, workingHours, addressPoint, findSlot, validateDraft, minutes, time, validDate, masterIds, migrateMaster,assignmentError } from '../../public/js/planner.js';
import { accessFor,accessRows,replaceAccess,requireSection,requireAdmin,MASTER_SECTIONS } from './access.js';
import { assignmentMatches, DEAL_PAGE_SIZE } from './crm.js';

const crmProperties = ['address', 'apartment', 'date', 'windowStart', 'windowEnd', 'comment', 'installationDate'];
const properties = [...crmProperties, 'route', 'duration'];
function contactDistricts(state){
  return [...new Set(state.bookings.map(b=>b.district).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ru'));
}
function sheetFields(deal){
  return {district:deal.district || '',funnel:String(deal.funnel),funnelName:deal.funnelName || ''};
}
function serviceItems(deal){
  if(deal.productsUnavailable || deal.productsPending || !Array.isArray(deal.products))return;
  return deal.products.map(({name,quantity})=>({name,quantity}));
}

function cleanDraft(input) {
  const draft = { dealId: requireId(input?.dealId, 'сделки'), city: '', region: '', district: '', lat: '', lon: '', special: false, status: 'planned' };
  for (const property of properties) draft[property] = property === 'duration' ? Number(input[property]) : String(input[property] ?? '').trim();
  draft.address=normalizeHouse(draft.address);
  if(draft.address.includes('|'))throw new AppError(400,'INVALID_ADDRESS','Выберите адрес без служебного разделителя.');
  if (draft.address.length > 2000 || draft.apartment.length > 100 || draft.comment.length > 10000) throw new AppError(400, 'VALUE_TOO_LONG', 'Слишком длинный адрес, квартира или комментарий.');
  for(const key of ['lat','lon'])draft[key]=String(input[key] ?? '').trim();
  if((draft.lat || draft.lon) && !addressPoint('|'+draft.lat+';'+draft.lon))throw new AppError(400,'INVALID_COORDINATES','Проверьте точку на карте.');
  draft.position = Number.isFinite(minutes(draft.windowStart)) ? time(Math.max(540, Math.min(1050, Math.floor(minutes(draft.windowStart) / 30) * 30))) : '09:00';
  return draft;
}
function matches(deal, draft, expected) {
  if(!assignmentMatches(deal,expected))return false;
  if(draft.address && !deal.addressValue && draft.date)return false;
  if(draft.date && draft.lat && draft.lon){
    const point=addressPoint(deal.addressValue);
    if(!point || Math.abs(point.lat-Number(draft.lat))>1e-6 || Math.abs(point.lon-Number(draft.lon))>1e-6)return false;
  }
  return crmProperties.every(key => String(deal[key] ?? '') === String(draft[key] ?? ''));
}
function recordFromDeal(deal, old) {
  if (!old) return null;
  const from = minutes(deal.windowStart);
  const values = old.syncState === 'pending' ? {...deal,...old} : deal;
  return {
    id: old.id, source:'application', dealId: deal.id, date: old.date,funnel:String(deal.funnel),
    address: values.address, apartment: values.apartment, route: old.route, installationDate: values.installationDate,
    windowStart: values.windowStart, windowEnd: values.windowEnd, duration: old.duration, comment: values.comment,
    position: old?.position || (Number.isFinite(from) ? time(Math.max(540, Math.min(1050, Math.floor(from / 30) * 30))) : ''),
    actualStart: old?.actualStart || deal.windowStart || '', masterId: old?.masterId || '',
    masterIds:masterIds(old),
    candidateIds:old?.candidateIds || [],dayRouteMasterIds:old?.dayRouteMasterIds || [],settingsMasterIds:old?.settingsMasterIds || [],
    manualAssignment:old?.manualAssignment===true,
    removalWarning:old.removalWarning,removalPending:Boolean(old.removedMasters?.length && old.syncState!=='pending'),
    assignmentSource:old.assignmentSource || '',wialon:old.wialon,awaitingExport:Boolean(old.awaitingExport),
    status: old?.status === 'cancelled' ? 'cancelled' : deal.completion === 'Выполнен' ? 'done' : 'planned',
    syncState: old?.syncState || 'synced', special: false, city: '', region: '', district: deal.district || '', lat: '', lon: '',
  };
}
function visibleRecord(deal,saved,old=saved.bookings.find(b=>b.dealId===deal.id)){
  const changedContact=old?.syncState==='pending' && saved.operations.some(op=>op.dealId===deal.id && op.status!=='done' && op.contactId!==deal.contactId);
  return recordFromDeal(deal,changedContact ? {...old,syncState:'blocked'} : old);
}
function recalculateCandidates(booking,deal,state){
  if(!booking || booking.status==='cancelled')return booking;
  if(masterIds(booking).length)return {...booking,candidateIds:[],dayRouteMasterIds:[],settingsMasterIds:[]};
  const start=minutes(booking.actualStart),result=findSlot({...booking,windowStart:booking.actualStart,windowEnd:time(start+Number(booking.duration))},{...state,deals:[deal],routeOptions:state.routeOptions},booking.id);
  return {...booking,candidateIds:result.masterIds || [],dayRouteMasterIds:result.dayRouteMasterIds || [],settingsMasterIds:result.settingsMasterIds || []};
}
export function createPlanningService({ crm, store, managerIds = [], appUrl, wialon }) {
  const canManage = context => context.isAdmin || context.appAccess?.role==='admin';
  const permissions=async context=>accessFor(context,await store.read());
  const planningState=state=>wialon?.enabled===false?{...state,reservations:[]}:state;
  async function postRemovals(state,booking,persist,context){
    if(!booking?.removedMasters?.length || booking.syncState==='pending')return;
    while(booking.removedMasters.length){
      const id=booking.removedMasters[0],master=state.masters.find(m=>m.id===id);
      const name=master?.name || '№'+id;
      try{
        const current=await crm.getDeal(booking.dealId,context,{includeProducts:false});
        if(!booking.masterId || booking.status==='cancelled'){
          await crm.clearMaster(current,master,await crm.metadata(context),context);
        }
      }catch(error){
        booking.removalWarning=error.code==='ENTITY_NOT_FOUND'
          ? 'Сделка недоступна. Проверьте права или наличие карточки.'
          : 'Снятие мастера ожидает подтверждения CRM.';
        await persist(state);
        return;
      }
      booking.removedMasters.shift();
      // A timeout may happen after Bitrix has already published the comment.
      // Claim the event durably before POST so another poll cannot duplicate it.
      booking.removalWarning='Снятие мастера сохранено. Проверьте комментарий в таймлайне сделки.';
      await persist(state);
      try{
        await crm.api('/timelines',context,{method:'POST',body:{
          entityType:'deal',entityId:Number(requireId(booking.dealId)),comment:'Мастер '+name+' снят с заявки'
        }});
        delete booking.removalWarning;
      }catch{
        return;
      }
    }
    await persist(state);
  }
  // Заполняем услуги из уже загруженных данных листа, включая старые выезды.
  async function rememberServices(deals,bookings){
    const byDeal=new Map(deals.map(d=>[d.id,serviceItems(d)]));
    const changes=new Map();
    for(const b of bookings){
      const items=byDeal.get(b.dealId);
      if(items && JSON.stringify(items)!==JSON.stringify(b.services))changes.set(b.id,{items,previous:b.services});
    }
    if(!changes.size)return;
    await store.transaction(async(state,persist)=>{
      let changed=false;
      for(const b of state.bookings){
        const change=changes.get(b.id);
        if(!change || JSON.stringify(b.services)!==JSON.stringify(change.previous))continue;
        b.services=change.items;
        changed=true;
      }
      if(changed)await persist(state);
    });
  }
  async function rememberSheetFields(deals){
    const byId=new Map(deals.map(d=>[d.id,sheetFields(d)]));
    await store.transaction(async(state,persist)=>{
      let changed=false,funnelChanged=false;
      for(const booking of state.bookings){
        const fields=byId.get(booking.dealId);
        if(!fields || Object.keys(fields).every(k=>booking[k]===fields[k]))continue;
        funnelChanged ||= fields.funnel!==booking.funnel;
        Object.assign(booking,fields);
        changed=true;
      }
      if(funnelChanged)wialon?.invalidate(state);
      if(changed)await persist(state);
    });
  }
  async function authorize(context,path){
    const access=await permissions(context);
    if(path==='/api/bootstrap')return {...context,appAccess:access};
    if(path.startsWith('/api/wialon/') && path!=='/api/wialon/availability')requireAdmin(access);
    else if(path==='/api/wialon/availability')requireSection(access,'sheet','booking');
    else if(path==='/api/access' || path==='/api/settings' || path==='/api/employees' || path==='/api/placement' || path.startsWith('/api/masters/'))requireAdmin(access);
    else if(path.endsWith('/cancel'))requireSection(access,'sheet');
    else if(path==='/api/calendar')requireSection(access,'sheet');
    else if(path==='/api/warehouse')requireSection(access,'warehouse');
    else if(path==='/api/bookings' || path.endsWith('/assign') || path.endsWith('/sync-assignment'))requireSection(access,'sheet','booking');
    else requireSection(access,'booking');
    return {...context,appAccess:access};
  }
  async function bootstrap(context,{refresh=false}={}) {
    const appAccess=await permissions(context);
    if(!appAccess.sections.some(section=>section!=='warehouse'))return {mode:'bitrix',portal:context.portal,user:{id:context.id,name:context.name,isAdmin:context.isAdmin},appAccess,canManage:false,state:{schema:2,revision:0,mode:'bitrix',funnelOptions:[],routeOptions:[],masters:[],groups:[],bookings:[],deals:[],audit:[]}};
    const meta = await crm.metadata(context,{refresh});
    let warning='';
    if(refresh && appAccess.role==='admin')try{await crm.employeeDirectory(context,{refresh:true});}catch(error){warning=error instanceof AppError ? error.message : 'Не удалось обновить список сотрудников.';}
    const saved = await store.read();
    return { mode: 'bitrix', portal: context.portal, user: { id: context.id, name: context.name, isAdmin: context.isAdmin },appAccess, canManage:appAccess.role==='admin',
      warning,wialon:wialon?.status(), pendingOperations: saved.operations.filter(op => op.userId === context.id && op.status !== 'done').map(op => ({operationId:op.id, dealId:op.dealId})),
      state: { schema: 2, revision: saved.revision, mode: 'bitrix', funnelOptions:meta.funnels, routeOptions: meta.routes, masters: saved.masters, groups: saved.groups, bookings: [], deals: [], audit: [] } };
  }
  async function deal(id, context) {
    await wialon?.pull().catch(()=>{}); // CRM remains readable; writes still require a fresh Wialon read.
    const item = await crm.getDeal(id, context);await rememberSheetFields([item]);let saved = await store.read();
    const operations = saved.operations.filter(op=>op.dealId===item.id && op.userId===context.id && op.status!=='done');
    const confirmed=operations.filter(op=>item.contactId===op.contactId && matches(item,op.draft,op.assignment));
    if(confirmed.length)saved=await store.transaction(async(state,persist)=>{
      for(const old of confirmed){const op=state.operations.find(o=>o.id===old.id);if(op)op.status='done';const b=state.bookings.find(b=>b.dealId===item.id);if(b){b.syncState='synced';if(old.cancel)b.status='cancelled';wialon?.capture(state,b,item);}}
      await persist(state);return state;
    });
    wialon?.kick();
    const pending=saved.operations.find(op=>op.dealId===item.id && op.userId===context.id && op.status!=='done');
    const meta=await crm.metadata(context);
    return { deal:item,booking:recalculateCandidates(visibleRecord(item,saved),item,{...planningState(saved),routeOptions:meta.routes}),revision:saved.revision,
      confirmedOperationIds:saved.operations.filter(op=>op.dealId===item.id && op.userId===context.id && op.status==='done').map(op=>op.id),
      pendingOperation:pending ? {operationId:pending.id,dealId:pending.dealId,cancel:pending.cancel} : null };
  }
  async function warehouse(from,to,after,context){
    const state=await store.read();
    requireSection(accessFor(context,state),'warehouse');
    if(!validDate(from) || !validDate(to) || from>to || (after && !/^[1-9]\d{0,14}$/.test(after)))
      throw new AppError(400,'INVALID_PERIOD','Проверьте начало и конец периода.');
    const pending=[...new Set(state.bookings.filter(b=>warehouseEligible(b,from,to) && Number(b.dealId)>Number(after || 0))
      .map(b=>b.dealId))].sort((a,b)=>Number(a)-Number(b));
    const batch=pending.slice(0,DEAL_PAGE_SIZE);
    if(!batch.length)return {rows:[],next:null,unavailable:0};
    const selected=new Set(batch);
    const rows=warehouseRows(state.bookings.filter(b=>selected.has(b.dealId)),state.masters,null,from,to);
    return {rows,next:pending.length>batch.length?batch.at(-1):null};
  }
  async function calendar(date, cursor, context,{summary=false,refresh=false}={}) {
    // The sheet receives Wialon changes separately. Admission still checks live availability.
    if(!summary)await wialon?.pull().catch(()=>{});
    if (!validDate(date) || (cursor && !/^\d{1,2}:[1-9]?\d{0,14}$/.test(cursor))) throw new AppError(400, 'INVALID_CALENDAR_QUERY', 'Некорректная дата или страница календаря.');
    let saved = await store.read();
    const after=Number(cursor?.split(':')[1] || 0);
    const scheduled=saved.bookings.filter(booking=>booking.date===date && Number(booking.dealId)>after).sort((a,b)=>Number(a.dealId)-Number(b.dealId));
    const selected=scheduled.slice(0,DEAL_PAGE_SIZE);
    if(!selected.length)return {districts:contactDistricts(saved),deals:[],bookings:[],next:null,unavailable:0,revision:saved.revision};
    // The local booking date is authoritative. CRM is read only for these IDs
    // and current access; changing a CRM service date never creates/moves a trip.
    const ids=selected.map(booking=>booking.dealId);
    // Reconciliation can send products to Wialon and always needs the complete deal.
    const defer=summary && !saved.operations.some(op=>op.status!=='done' && ids.includes(op.dealId));
    const {routes:routeOptions,...page}=await crm.getDealsByIds(ids,context,{includeProducts:!defer});
    if(defer)crm.prepareProducts(page.deals,context,refresh);
    await rememberServices(page.deals,selected);
    await rememberSheetFields(page.deals);saved=await store.read();
    const next=scheduled.length>DEAL_PAGE_SIZE?'0:'+selected.at(-1).dealId:null;
    const confirmed=defer?[]:saved.operations.filter(op=>op.userId===context.id && op.status!=='done' && page.deals.some(deal=>deal.id===op.dealId && deal.contactId===op.contactId && matches(deal,op.draft,op.assignment)));
    if(confirmed.length)saved=await store.transaction(async(state,persist)=>{
      let changed=false;
      for(const row of confirmed){const op=state.operations.find(op=>op.id===row.id && op.status!=='done');if(!op)continue;op.status='done';const booking=state.bookings.find(b=>b.dealId===op.dealId);if(booking){booking.syncState='synced';if(op.cancel)booking.status='cancelled';}changed=true;}
      if(changed){for(const row of confirmed){const b=state.bookings.find(b=>b.dealId===row.dealId),d=page.deals.find(d=>d.id===row.dealId);if(b && d)wialon?.capture(state,b,d);}await persist(state);}return state;
    });
    wialon?.kick();
    const byDeal=new Map(saved.bookings.map(booking=>[booking.dealId,booking]));
    return { ...page,districts:contactDistricts(saved),next,rememberServices:items=>rememberServices(items,selected),bookings:page.deals.map(deal=>recalculateCandidates(visibleRecord(deal,saved,byDeal.get(deal.id)),deal,{...planningState(saved),routeOptions})).filter(b=>b && !b.awaitingExport),revision:saved.revision };
  }
  async function save(input, context) {
    requireSection(await permissions(context),input.cancel?'sheet':'booking');
    if(!input.cancel)await wialon?.pull();
    const operationId = String(input?.operationId || '');
    if (!/^[a-f0-9-]{36}$/i.test(operationId)) throw new AppError(400, 'OPERATION_ID_REQUIRED', 'Повторите сохранение из формы приложения.');
    const result=await store.transaction(async (state, persist) => {
      requireSection(accessFor(context,state),input.cancel?'sheet':'booking');
      const previous = state.operations.find(op => op.id === operationId && op.userId === context.id);
      if (previous) {
        const active=state.bookings.find(b=>b.dealId===previous.dealId);
        if(previous.bookingId && active?.id!==previous.bookingId || !previous.bookingId && state.retiredBookings?.some(b=>b.dealId===previous.dealId))throw new AppError(409,'OPERATION_SUPERSEDED','Операция относится к предыдущему выезду. Откройте актуальную запись.');
        const current = await crm.getDeal(previous.dealId, context);
        if (current.contactId === previous.contactId && matches(current, previous.draft,previous.assignment)) {
          const booking = state.bookings.find(b => b.dealId === previous.dealId);
          if (booking) { booking.syncState = 'synced'; if (previous.cancel) booking.status = 'cancelled';wialon?.capture(state,booking,current); } previous.status = 'done'; await persist(state);
          await postRemovals(state,booking,persist,context);
          return { deal: current, booking: recordFromDeal(current, booking), revision: state.revision };
        }
        throw new AppError(409, 'CRM_RECONCILIATION_REQUIRED', 'Предыдущее сохранение выполнено не полностью. Проверьте контакт и сделку в CRM; автоматическая повторная запись остановлена.');
      }
      let draft = cleanDraft(input.draft); const meta = await crm.metadata(context), cancelling = input.cancel === true;
      const current = await crm.getDeal(draft.dealId, context);
      if (!input.expectedRevision || current.revision !== input.expectedRevision) throw new AppError(409, 'CRM_CHANGED', 'Контакт или сделка изменены. Нажмите «Перечитать сделку», проверьте данные формы и повторите сохранение.');
      if (state.bookings.some(b => b.dealId === draft.dealId && b.syncState === 'pending')) throw new AppError(409, 'CRM_RECONCILIATION_REQUIRED', 'По этой сделке есть незавершённая синхронизация. Проверьте результат предыдущей операции.');
      const old = state.bookings.find(b => b.dealId === draft.dealId);
      if(cancelling && !old)throw new AppError(404,'BOOKING_NOT_FOUND','Выезд не найден.');
      if (cancelling) draft = cleanDraft({ ...current, dealId: current.id, date: old.date, route:old.route, duration:old.duration });
      // Recheck after slow CRM reads, immediately before admitting a reservation.
      Object.assign(draft,sheetFields(current));
      if(!cancelling)await wialon?.refreshState(state,persist);
      const newLifecycle=!cancelling && (old?.status==='cancelled' || old?.wialon?.code==='WIALON_ORDER_MISSING');
      const planning = { ...planningState(state), mode: 'bitrix', deals: [current], routeOptions: meta.routes };
      const error = validateDraft(draft, planning); if (!cancelling && error) throw new AppError(400, 'INVALID_BOOKING', error);
      const selected=input.assignedMasterId===undefined ? masterIds(old?.status==='cancelled'?{}:old || {}) : input.assignedMasterId ? [String(input.assignedMasterId)] : [];
      const slot = cancelling ? { masterId: old?.masterId || '',masterIds:old ? masterIds(old):[], actualStart: old?.actualStart || current.windowStart || '09:00' } : findSlot(draft, planning, old?.id,selected);
      if (slot.error) throw new AppError(409, 'NO_CAPACITY', slot.error);
      const assigned=cancelling?masterIds(old || {}):selected;
      if(!cancelling)for(const id of assigned){const issue=assignmentError(id,{...draft,actualStart:slot.actualStart},planning,old?.id);if(issue)throw new AppError(409,'MASTER_UNAVAILABLE',issue);}
      const changedMaster=assigned[0] && (newLifecycle || old?.masterId!==assigned[0] || old?.crmAssignmentPending);
      const change=!cancelling && changedMaster ? await crm.assignment(current,state.masters.find(m=>m.id===assigned[0]),meta,context) : null;
      const booking = { ...draft, ...slot,services:serviceItems(current),manualAssignment:!cancelling && (input.assignedMasterId!==undefined ? Boolean(input.assignedMasterId) : old?.manualAssignment===true && old?.status!=='cancelled'),candidateIds:cancelling?old?.candidateIds || []:slot.masterIds,masterIds:assigned,masterId:assigned[0] || '', id: newLifecycle?randomUUID():old?.id || randomUUID(), syncState: 'pending', updatedBy: context.id };
      if(wialon?.enabled && !cancelling)booking.awaitingExport=true;
      if(old && !newLifecycle){
        if(old.removedMasters?.length)booking.removedMasters=[...old.removedMasters];
        if(old.masterId && (cancelling || !assigned.length))(booking.removedMasters ||= []).push(old.masterId);
      }
      if(newLifecycle){
        state.retiredBookings ||= [];state.retiredBookings.push({...old,status:'cancelled',retiredAt:new Date().toISOString(),replacedBy:booking.id});
        wialon?.retire(state,old);
      }
      state.bookings = state.bookings.filter(b => b.dealId !== draft.dealId); state.bookings.push(booking);
      const writeDraft = cancelling ? { ...draft, date: '', windowStart: '', windowEnd: '' } : draft;
      const operation = { assignment:change?.expected,id: operationId,bookingId:booking.id, userId: context.id, dealId: draft.dealId, contactId: current.contactId, draft: writeDraft, cancel: cancelling, status: 'pending', at: new Date().toISOString() };
      state.operations.push(operation); state.operations = state.operations.filter(op => op.status !== 'done').concat(state.operations.filter(op => op.status === 'done').slice(-100));
      await persist(state); // Reserve durably before any CRM write; unresolved writes keep the reservation.
      try {
        const point=draft.lat!=='' && draft.lon!=='' ? '|'+draft.lat+';'+draft.lon : '';
        const original=addressPoint(current.addressValue);
        const unchanged=writeDraft.address===current.address && (!point || (original?.lat===Number(draft.lat) && original?.lon===Number(draft.lon)));
        const addressValue=unchanged && current.addressValue ? current.addressValue : writeDraft.address+point;
        const fields = crm.writeFields({...writeDraft,address:addressValue}, meta);
        if (cancelling) { fields.contact = {}; fields.deal = Object.fromEntries(['date', 'windowStart', 'windowEnd'].map(key => [meta.deal[key].key, fields.deal[meta.deal[key].key]])); }
        if(change)Object.assign(fields.deal,change.fields);
        await crm.write(draft.dealId, current.contactId, fields, context);
        const actual = await crm.getDeal(draft.dealId, context);
        if (actual.contactId !== current.contactId || !matches(actual, writeDraft, operation.assignment)) throw new AppError(502, 'CRM_READBACK_MISMATCH', 'CRM не подтвердила все сохранённые значения. Проверьте результат в сделке и контакте.');
        Object.assign(booking,sheetFields(actual));
        booking.services=serviceItems(actual) ?? booking.services;
        booking.syncState = 'synced'; if (cancelling) booking.status = 'cancelled'; operation.status = 'done';
        wialon?.invalidate(state);
        wialon?.capture(state,booking,actual);
        state.audit.push({ at: new Date().toISOString(), userId: context.id,userName:context.name || '', action: cancelling?'booking.cancelled':'booking.saved', dealId: draft.dealId, masterIds:assigned, operationId });
        await persist(state);
        await postRemovals(state,booking,persist,context);
        return { deal: actual, booking: recordFromDeal(actual, booking), revision: state.revision };
      } catch (error) {
        operation.status = 'uncertain'; await persist(state);
        throw new AppError(502, 'CRM_SYNC_UNCERTAIN', 'Подтверждение сохранения задерживается. Выезд зарезервирован; приложение автоматически проверит результат.');
      }
    });
    if(wialon?.enabled && !input.cancel && result.booking?.awaitingExport){
      const id=result.booking.id;
      await wialon.flush(id);
      let saved=await store.read();
      // Another export may have been running before this save entered the queue.
      if(saved.wialonJobs?.some(j=>j.id===id && j.status==='queued')){
        await wialon.flush(id);
        saved=await store.read();
      }
      const latest=saved.bookings.find(b=>b.id===id);
      if(latest){
        result.booking=recordFromDeal(result.deal,latest);
        result.revision=saved.revision;
        if(latest.awaitingExport){
          const health=wialon.status();
          result.exportError=latest.wialon?.message || (!health.ok && health.message) || 'Нет подтверждения создания заявки.';
        }
      }
    }
    wialon?.kick();return result;
  }
  async function settings(input, context) {
    requireAdmin(await permissions(context));
    const meta = await crm.metadata(context);
    return store.transaction(async (state, persist) => {
      requireAdmin(accessFor(context,state));
      if (input.revision !== state.revision) throw new AppError(409, 'STATE_CHANGED', 'Настройки изменены другим сотрудником. Обновите страницу.');
      if(!Array.isArray(input.masters) || input.masters.length>300)throw new AppError(400,'INVALID_SETTINGS','Некорректный список мастеров.');
      const masters = [];
      for (const inputMaster of input.masters) {
        const existing = state.masters.find(m => m.id === inputMaster.id);
        if(existing?.deletedAt)throw new AppError(409,'MASTER_DELETED','Мастер удалён. Обновите список мастеров.');
        if(inputMaster.reserveGroups!==undefined && (!Array.isArray(inputMaster.reserveGroups) || inputMaster.reserveGroups.some(id=>!['0','6'].includes(id)))){
          throw new AppError(400,'INVALID_RESERVE','Проверьте списки резервных мастеров.');
        }
        const source=inputMaster.source || 'bitrix',manual=source==='manual';
        if(manual && !existing)throw new AppError(400,'BITRIX_EMPLOYEE_REQUIRED','Добавить мастера можно только из сотрудников Битрикс24.');
        if(!['bitrix','manual'].includes(source))throw new AppError(400,'INVALID_MASTER_SOURCE','Выберите способ добавления мастера.');
        const userId = manual ? '' : requireId(inputMaster.bitrixUserId, 'сотрудника');
        if(manual && inputMaster.bitrixUserId)throw new AppError(400,'INVALID_MANUAL_MASTER','У мастера, добавленного вручную, нет ID сотрудника Битрикс24.');
        if (existing && ((existing.source || 'bitrix')!==source || (existing.bitrixUserId || '') !== userId)) throw new AppError(400, 'EMPLOYEE_IMMUTABLE', 'Для замены сотрудника или способа добавления создайте нового мастера; история старого должна сохраниться.');
        let name;
        if(manual){
          name=String(inputMaster.name || '').trim();
          if(!name || name.length>200 || /[\u0000-\u001f\u007f]/.test(name))throw new AppError(400,'INVALID_MASTER_NAME','Укажите ФИО мастера: от 1 до 200 символов, без переносов строк.');
        }else{
          const employee = (await crm.api(`/users/${userId}`, context)).data;
          if (!employee || (employee.active === false && inputMaster.active)) throw new AppError(400, 'EMPLOYEE_INACTIVE', 'Выберите действующего сотрудника Битрикс24.');
          name=[employee.lastName,employee.name,employee.secondName].filter(Boolean).join(' ');
        }

        const validateShift = shift => shift === null || (shift && Number.isFinite(minutes(shift.start)) && Number.isFinite(minutes(shift.end)) && minutes(shift.start) < minutes(shift.end));
        const week = {}, exceptions = {};
        for (const [day, shift] of Object.entries(inputMaster.week || {})) {
          if (!/^[0-6]$/.test(day) || !shift || !validateShift(shift)) throw new AppError(400, 'INVALID_SHIFT', 'Проверьте недельный график мастера.'); week[day] = { start: shift.start, end: shift.end };
        }
        for (const [date, shift] of Object.entries(inputMaster.exceptions || {})) {
          if (!validDate(date) || !validateShift(shift)) throw new AppError(400, 'INVALID_SHIFT', 'Проверьте исключения в графике мастера.'); exceptions[date] = shift ? { start: shift.start, end: shift.end } : null;
        }
        if (Object.keys(exceptions).length > 3660) throw new AppError(400, 'TOO_MANY_EXCEPTIONS', 'Слишком много исключений графика.');
        const migrated=migrateMaster(inputMaster,state.legacyGroups || []);
        const directions = migrated.directions || [],funnels=migrated.funnels || [];
        if (!Array.isArray(directions) || directions.some(id => !meta.routes.some(r => r.id === id))) throw new AppError(400, 'INVALID_DIRECTIONS', 'Выберите направления из справочника маршрутов.');
        if(!Array.isArray(funnels) || funnels.some(id=>!meta.funnels.some(f=>f.id===id)))throw new AppError(400,'INVALID_FUNNELS','Выберите воронки из справочника Битрикс24.');
        const scheduleRules=inputMaster.scheduleRules || [],routeOverrides=inputMaster.routeOverrides || {};
        if(!Array.isArray(scheduleRules) || scheduleRules.length>100 || scheduleRules.some(r=>!r || !validDate(r.startDate) || !['5/2','2/2'].includes(r.mode) || !validateShift(r)) || new Set(scheduleRules.map(r=>r.startDate)).size!==scheduleRules.length)throw new AppError(400,'INVALID_SCHEDULE','Проверьте режим, дату активации и время графика.');
        if(!routeOverrides || Array.isArray(routeOverrides) || typeof routeOverrides!=='object' || Object.keys(routeOverrides).length>3660 || Object.entries(routeOverrides).some(([date,ids])=>!validDate(date) || !Array.isArray(ids) || ids.some(id=>!meta.routes.some(r=>r.id===id))))throw new AppError(400,'INVALID_DAY_ROUTES','Проверьте даты и направления в календаре.');
        masters.push({ id: existing?.id || randomUUID(), source,bitrixUserId: userId, name, active: inputMaster.active === true,reserveGroups:["0","6"].filter(group=>reserveGroups(inputMaster).includes(group)),scheduleRules:scheduleRules.map(r=>({mode:r.mode,startDate:r.startDate,start:r.start,end:r.end})),routeOverrides:Object.fromEntries(Object.entries(routeOverrides).map(([date,ids])=>[date,[...new Set(ids)]])), funnels:[...new Set(funnels)], directions: [...new Set(directions)], wialon: String(inputMaster.wialon || '').slice(0, 100), week, exceptions });
      }
      const employees=masters.filter(m=>m.bitrixUserId);
      if(wialon?.enabled){
        const linked=masters.filter(m=>m.wialon && !m.deletedAt);
        if(linked.some(m=>!/^\d{1,15}$/.test(m.wialon) || Number(m.wialon)===0))throw new AppError(400,'INVALID_WIALON_UNIT','Укажите числовой ID объекта Wialon.');
        if(new Set(linked.map(m=>m.wialon)).size!==linked.length)throw new AppError(400,'DUPLICATE_WIALON_UNIT','Один объект Wialon можно сопоставить только одному мастеру.');
      }
      if (new Set(employees.map(m => m.bitrixUserId)).size !== employees.length) throw new AppError(400, 'DUPLICATE_SETTINGS', 'Сотрудник добавлен повторно.');
      if (state.masters.some(m => !m.deletedAt && !masters.some(updated => updated.id === m.id))) throw new AppError(400, 'MASTER_HISTORY_REQUIRED', 'Для удаления мастера используйте кнопку «Удалить» в его карточке.');
      masters.push(...state.masters.filter(m=>m.deletedAt));
      state.masters = masters; state.groups = [];
      wialon?.invalidate(state);
      state.audit.push({ at: new Date().toISOString(), userId: context.id, action: 'settings.saved' }); await persist(state);
      return { masters, groups:[], revision: state.revision };
    });
  }
  async function updateCalendar(id,input,context){
    requireAdmin(await permissions(context));
    if(!['pattern','hours','working','routes'].includes(input.kind))throw new AppError(400,'INVALID_CALENDAR_EDIT','Выберите изменение календаря.');
    const dates=[...new Set(Array.isArray(input.dates)?input.dates:[])];
    if(input.kind!=='pattern' && (!dates.length || dates.length>3660 || dates.some(date=>!validDate(date))))throw new AppError(400,'INVALID_CALENDAR_EDIT','Выберите корректные даты.');
    const validShift=shift=>shift && Number.isFinite(minutes(shift.start)) && Number.isFinite(minutes(shift.end)) && minutes(shift.end)>minutes(shift.start);
    let rule,shift,routes;
    if(input.kind==='pattern'){
      rule=input.rule;
      if(!rule || !validDate(rule.startDate) || !['5/2','2/2'].includes(rule.mode) || !validShift(rule))throw new AppError(400,'INVALID_SCHEDULE','Проверьте режим, дату активации и рабочее время.');
      rule={startDate:rule.startDate,mode:rule.mode,start:rule.start,end:rule.end};
    }else if(input.kind==='hours'){
      if(input.shift!==null && !validShift(input.shift))throw new AppError(400,'INVALID_SHIFT','Проверьте рабочее время.');
      shift=input.shift===null?null:{start:input.shift.start,end:input.shift.end};
    }else if(input.kind==='routes'){
      const meta=await crm.metadata(context);routes=input.routes;
      if(!Array.isArray(routes) || routes.some(id=>!meta.routes.some(route=>route.id===id)))throw new AppError(400,'INVALID_DAY_ROUTES','Выберите маршруты из справочника.');
      routes=[...new Set(routes)];
    }
    return store.transaction(async(state,persist)=>{
      requireAdmin(accessFor(context,state));
      const master=state.masters.find(m=>m.id===id && !m.deletedAt);
      if(!master)throw new AppError(404,'MASTER_NOT_FOUND','Мастер не найден.');
      const conflict=input.calendarBase===undefined
        ? input.revision!==state.revision
        : input.calendarBase!==calendarBase(master,{kind:input.kind,dates});
      if(conflict)throw new AppError(409,'STATE_CHANGED','Этот график уже изменён. Обновите данные и проверьте выбранные дни перед сохранением.');
      if(input.kind==='pattern'){
        const rules=[...(master.scheduleRules || []).filter(r=>r.startDate<rule.startDate),rule];
        if(rules.length>100)throw new AppError(400,'INVALID_SCHEDULE','Слишком много правил графика.');master.scheduleRules=rules;
      }else if(input.kind==='hours' || input.kind==='working'){
        const overrides={...master.exceptions};
        for(const date of dates)overrides[date]=input.kind==='working'?workingHours(master,date):shift;
        if(Object.keys(overrides).length>3660)throw new AppError(400,'INVALID_CALENDAR_EDIT','Слишком много изменённых дат.');master.exceptions=overrides;
      }else{
        const overrides={...master.routeOverrides};for(const date of dates)overrides[date]=routes;
        if(Object.keys(overrides).length>3660)throw new AppError(400,'INVALID_CALENDAR_EDIT','Слишком много изменённых дат.');master.routeOverrides=overrides;
      }
      wialon?.invalidate(state);
      state.audit.push({at:new Date().toISOString(),userId:context.id,action:'calendar.'+input.kind,masterId:id});await persist(state);
      return {master,revision:state.revision};
    });
  }
  async function writeAssignment(current,master,meta,context){
    const change=await crm.assignment(current,master,meta,context);
    if(assignmentMatches(current,change.expected))return;
    try{
      await crm.write(current.id,current.contactId,{contact:{},deal:change.fields},context);
    }catch(error){
      if(error.code!=='CRM_WRITE_UNCERTAIN')throw error;
    }
    const actual=await crm.getDeal(current.id,context,{includeProducts:false});
    if(!assignmentMatches(actual,change.expected))throw new AppError(409,'ASSIGNMENT_NOT_CONFIRMED','CRM не подтвердила мастера и этап. Проверьте сделку.');
  }

  async function syncAssignment(id,context){
    requireSection(await permissions(context),'sheet','booking');
    const meta=await crm.metadata(context);
    return store.transaction(async(state,persist)=>{
      requireSection(accessFor(context,state),'sheet','booking');
      const booking=state.bookings.find(b=>b.id===id);
      if(booking?.removedMasters?.length && booking.syncState!=='pending'){
        await postRemovals(state,booking,persist,context);
        return {synced:!booking.removedMasters.length,revision:state.revision,warning:booking.removalWarning};
      }
      if(!booking?.crmAssignmentPending || booking.status==='cancelled' || booking.syncState==='pending' ||
        booking.assignmentSource!=='wialon' || !booking.masterId)return {synced:false};
      try{
        const current=await crm.getDeal(booking.dealId,context,{includeProducts:false});
        // The assignment is already confirmed by Logistics. Do not book it twice.
        await writeAssignment(current,state.masters.find(m=>m.id===booking.masterId),meta,context);
      }catch(error){
        // A missing entity can mean insufficient rights for this particular employee.
        if(error.code!=='ENTITY_NOT_FOUND')throw error;
        return {synced:false,reason:error.code,warning:'Сделка или её контакт недоступны. Назначение ожидает записи в CRM.'};
      }
      delete booking.crmAssignmentPending;
      state.audit.push({at:new Date().toISOString(),userId:context.id,action:'booking.crm-assigned',dealId:booking.dealId,masterId:booking.masterId});
      await persist(state);
      return {synced:true,revision:state.revision};
    });
  }

  async function assignMaster(id,input,context){
    const result=await store.transaction(async(state,persist)=>{
      requireSection(accessFor(context,state),'sheet','booking');
      if(input.revision!==state.revision)throw new AppError(409,'STATE_CHANGED','Выезды изменились. Обновите маршрутный лист.');
      const booking=state.bookings.find(b=>b.id===id);
      if(!booking || booking.status==='cancelled')throw new AppError(404,'BOOKING_NOT_FOUND','Активный выезд не найден.');
      if(input.expectedMasterId!==undefined && input.expectedMasterId!==(masterIds(booking)[0] || '')){
        throw new AppError(409,'STATE_CHANGED','Назначение уже изменилось. Проверьте выезд.');
      }
      const current=await crm.getDeal(booking.dealId,context,{includeProducts:wialon?.enabled===true}),meta=await crm.metadata(context);
      if(booking.syncState==='pending')throw new AppError(409,'CRM_RECONCILIATION_REQUIRED','Дождитесь подтверждения сохранения выезда.');
      const masterId=String(input.masterId || '');
      Object.assign(booking,sheetFields(current));
      // One fresh Wialon snapshot under the lock, after the slower CRM reads.
      await wialon?.refreshState(state,persist);
      if(input.revision!==state.revision)throw new AppError(409,'STATE_CHANGED','Занятость изменилась. Проверьте выезд и повторите выбор.');
      if(masterId){const issue=assignmentError(masterId,booking,planningState(state));if(issue)throw new AppError(409,'MASTER_UNAVAILABLE',issue);}
      if(masterId && (booking.masterId!==masterId || booking.crmAssignmentPending)){
        await writeAssignment(current,state.masters.find(m=>m.id===masterId),meta,context);
      }
      delete booking.crmAssignmentPending;
      if(!masterId && booking.masterId)(booking.removedMasters ||= []).push(booking.masterId);
      booking.masterIds=masterId?[masterId]:[];booking.masterId=masterId;booking.manualAssignment=Boolean(masterId);booking.assignmentSource='application';
      wialon?.capture(state,booking,current);wialon?.invalidate(state);
      Object.assign(booking,recalculateCandidates(booking,current,{...planningState(state),routeOptions:meta.routes}));
      state.audit.push({at:new Date().toISOString(),userId:context.id,userName:context.name || '',action:'booking.assigned',dealId:booking.dealId,masterId});await persist(state);
      await postRemovals(state,booking,persist,context);
      return {booking,revision:state.revision};
    });wialon?.kick();return result;
  }
  async function cancelBooking(id,input,context){
    requireSection(await permissions(context),'sheet');
    const saved=await store.read(),booking=saved.bookings.find(b=>b.id===id);
    if(!booking)throw new AppError(404,'BOOKING_NOT_FOUND','Выезд не найден.');
    const deal=await crm.getDeal(booking.dealId,context,{includeProducts:false});
    return save({operationId:input.operationId,expectedRevision:deal.revision,draft:{...deal,dealId:deal.id},cancel:true},context);
  }
  async function deleteMaster(id,input,context){
    requireAdmin(await permissions(context));
    return store.transaction(async(state,persist)=>{
      requireAdmin(accessFor(context,state));
      if(input.revision!==state.revision)throw new AppError(409,'STATE_CHANGED','Список мастеров изменён. Нажмите «Подгрузить данные» и повторите действие.');
      const master=state.masters.find(m=>m.id===id);
      if(!master)throw new AppError(404,'MASTER_NOT_FOUND','Мастер не найден.');
      if(master.deletedAt)return {masters:state.masters,revision:state.revision};
      master.deletedAt=new Date().toISOString();master.deletedBy=context.id;master.active=false;
      wialon?.invalidate(state);
      state.audit.push({at:master.deletedAt,userId:context.id,action:'master.deleted',masterId:id});await persist(state);
      return {masters:state.masters,revision:state.revision};
    });
  }
  async function accessList(context){
    const state=await store.read();requireAdmin(accessFor(context,state));return {entries:accessRows(state),revision:state.revision};
  }
  async function saveAccess(input,context){
    requireAdmin(await permissions(context));
    if(!Array.isArray(input.entries) || input.entries.length>500)throw new AppError(400,'INVALID_ACCESS','Некорректный список доступов.');
    const entries=[];
    for(const row of input.entries){
      const userId=requireId(row.userId,'сотрудника');
      if(!['admin','master','storekeeper'].includes(row.role) || !Array.isArray(row.sections) || row.sections.some(s=>!MASTER_SECTIONS.includes(s)))throw new AppError(400,'INVALID_ACCESS','Проверьте роль и разделы сотрудника.');
      const employee=(await crm.api('/users/'+userId,context)).data;
      if(!employee || employee.active===false)throw new AppError(400,'EMPLOYEE_INACTIVE','Выберите активного сотрудника Битрикс24.');
      entries.push({userId,role:row.role,sections:row.role==='admin'?[]:[...new Set(row.sections)],name:[employee.lastName,employee.name,employee.secondName].filter(Boolean).join(' ')});
    }
    if(new Set(entries.map(r=>r.userId)).size!==entries.length)throw new AppError(400,'DUPLICATE_ACCESS','Сотрудник указан повторно.');
    return store.transaction(async(state,persist)=>{
      requireAdmin(accessFor(context,state));
      if(state.revision!==input.revision)throw new AppError(409,'STATE_CHANGED','Права изменены. Перезагрузите список доступов.');
      replaceAccess(state,entries);state.audit.push({at:new Date().toISOString(),userId:context.id,action:'access.saved'});await persist(state);return {entries:accessRows(state),revision:state.revision};
    });
  }
  async function placement(context) {
    if (!context.isAdmin) throw new AppError(403, 'ADMIN_REQUIRED', 'Встраивание настраивает администратор портала.');
    if (!appUrl || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(appUrl)) throw new AppError(503, 'APP_URL_REQUIRED', 'Укажите точный HTTPS APP_URL сервера приложения.');
    const result = await crm.api('/placements/bind', context, { method: 'POST', body: { placement: 'CRM_DEAL_DETAIL_TAB', handler: appUrl, title: 'Планирование выездов' } });
    return { submitted: true, message: 'VibeCode принял привязку вкладки. Откройте сделку и проверьте появление приложения.' };
  }
  async function reconcile(input, context) {
    const result=await store.transaction(async (state, persist) => {
      const operation = state.operations.find(op => op.id === input.operationId && op.userId === context.id);
      if (!operation) throw new AppError(404, 'OPERATION_NOT_FOUND', 'Операция сохранения не найдена.');
      const active=state.bookings.find(b=>b.dealId===operation.dealId);
      if(operation.bookingId && active?.id!==operation.bookingId || !operation.bookingId && state.retiredBookings?.some(b=>b.dealId===operation.dealId))throw new AppError(409,'OPERATION_SUPERSEDED','Операция относится к предыдущему выезду. Откройте актуальную запись.');
      const current = await crm.getDeal(operation.dealId, context);
      if (current.contactId !== operation.contactId || !matches(current, operation.draft,operation.assignment)) throw new AppError(409, 'CRM_RECONCILIATION_REQUIRED', 'CRM пока не подтверждает все значения. Проверьте контакт и сделку; резерв сохранён.');
      const booking = state.bookings.find(b => b.dealId === operation.dealId);
      if (booking) { booking.syncState = 'synced'; if (operation.cancel) booking.status = 'cancelled'; }
      operation.status = 'done';if(booking)wialon?.capture(state,booking,current); await persist(state);
      await postRemovals(state,booking,persist,context);
      return { deal: current, booking: recordFromDeal(current, booking), revision: state.revision };
    });
    wialon?.kick();return result;
  }
  async function pending(id, context) {
    const saved = await store.read(), operation = saved.operations.find(op => op.id === id && op.userId === context.id && op.status !== 'done');
    if (!operation) throw new AppError(404, 'OPERATION_NOT_FOUND', 'Незавершённая операция не найдена.');
    const current=await crm.getDeal(operation.dealId, context,{includeProducts:false}); // Recheck current CRM access before returning the private draft.
    if(current.contactId!==operation.contactId)throw new AppError(409,'CRM_CHANGED','Контакт сделки изменён. Загрузите актуальные данные.');
    return { draft:operation.draft, cancel:operation.cancel };
  }
  return { permissions, authorize,accessList,saveAccess,updateCalendar,deleteMaster,assignMaster,syncAssignment,cancelBooking, bootstrap, deal, calendar, warehouse, save, reconcile, pending, settings, placement, canManage };
}
