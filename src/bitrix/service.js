import { randomUUID } from 'node:crypto';
import { AppError, requireId } from './errors.js';
import { findSlot, validateDraft, minutes, time, validDate, masterIds, migrateMaster } from '../../public/js/planner.js';
import { PLANNING_FUNNEL_IDS } from './fields.js';
import { accessFor,requireSection,requireAdmin,MASTER_SECTIONS } from './access.js';

const properties = ['address', 'apartment', 'route', 'date', 'windowStart', 'windowEnd', 'duration', 'comment', 'years'];
function cleanDraft(input) {
  const draft = { dealId: requireId(input?.dealId, 'сделки'), city: '', region: '', district: '', lat: '', lon: '', special: false, status: 'planned' };
  for (const property of properties) draft[property] = property === 'duration' ? Number(input[property]) : String(input[property] ?? '').trim();
  if (draft.address.length > 2000 || draft.apartment.length > 100 || draft.comment.length > 10000) throw new AppError(400, 'VALUE_TOO_LONG', 'Слишком длинный адрес, квартира или комментарий.');
  draft.position = Number.isFinite(minutes(draft.windowStart)) ? time(Math.max(540, Math.min(1050, Math.floor(minutes(draft.windowStart) / 30) * 30))) : '09:00';
  return draft;
}
function matches(deal, draft) {
  return properties.every(key => key === 'duration' ? Number(deal[key]) === Number(draft[key]) : key === 'years' && draft[key] !== '' && Number.isFinite(Number(draft[key])) ? Number(deal[key]) === Number(draft[key]) : String(deal[key] ?? '') === String(draft[key] ?? ''));
}
function recordFromDeal(deal, old) {
  if (!deal.date && old?.status !== 'cancelled' && old?.syncState !== 'pending') return null;
  const from = minutes(deal.windowStart);
  const values = old?.syncState === 'pending' ? {...deal,...old} : deal;
  return {
    id: old?.id || `crm-${deal.id}`, dealId: deal.id, date: values.date || old?.date,
    address: values.address, apartment: values.apartment, route: values.route, years: values.years,
    windowStart: values.windowStart, windowEnd: values.windowEnd, duration: values.duration, comment: values.comment,
    position: old?.position || (Number.isFinite(from) ? time(Math.max(540, Math.min(1050, Math.floor(from / 30) * 30))) : '09:00'),
    actualStart: old?.actualStart || deal.windowStart || '09:00', masterId: old?.masterId || '',
    masterIds:old ? masterIds(old) : [],
    status: old?.status === 'cancelled' ? 'cancelled' : deal.completion === 'Выполнен' ? 'done' : 'planned',
    syncState: old?.syncState || 'synced', special: false, city: '', region: '', district: '', lat: '', lon: '',
  };
}
function visibleRecord(deal,saved){
  const old=saved.bookings.find(b=>b.dealId===deal.id);
  const changedContact=old?.syncState==='pending' && saved.operations.some(op=>op.dealId===deal.id && op.status!=='done' && op.contactId!==deal.contactId);
  return recordFromDeal(deal,changedContact ? {...old,syncState:'blocked'} : old);
}
export function createPlanningService({ crm, store, managerIds = [], appUrl }) {
  const canManage = context => context.isAdmin || context.appAccess?.role==='admin';
  const permissions=async context=>accessFor(context,await store.read());
  async function authorize(context,path){
    const access=await permissions(context);
    if(path==='/api/bootstrap')return {...context,appAccess:access};
    if(path==='/api/access' || path==='/api/settings' || path==='/api/employees' || path==='/api/placement' || path.startsWith('/api/masters/'))requireAdmin(access);
    else if(path==='/api/calendar')requireSection(access,'sheet');
    else requireSection(access,'booking');
    return {...context,appAccess:access};
  }
  async function bootstrap(context,{refresh=false}={}) {
    const appAccess=await permissions(context);
    if(!appAccess.sections.length)return {mode:'bitrix',portal:context.portal,user:{id:context.id,name:context.name,isAdmin:context.isAdmin},appAccess,canManage:false,state:{schema:2,revision:0,mode:'bitrix',funnelOptions:[],routeOptions:[],masters:[],groups:[],bookings:[],deals:[],audit:[]}};
    const meta = await crm.metadata(context,{refresh});
    let warning='';
    if(refresh && appAccess.role==='admin')try{await crm.employeeDirectory(context,{refresh:true});}catch(error){warning=error instanceof AppError ? error.message : 'Не удалось обновить список сотрудников.';}
    const saved = await store.read();
    return { mode: 'bitrix', portal: context.portal, user: { id: context.id, name: context.name, isAdmin: context.isAdmin },appAccess, canManage:appAccess.role==='admin',
      warning, pendingOperations: saved.operations.filter(op => op.userId === context.id && op.status !== 'done').map(op => ({operationId:op.id, dealId:op.dealId})),
      state: { schema: 2, revision: saved.revision, mode: 'bitrix', funnelOptions:meta.funnels, routeOptions: meta.routes, masters: saved.masters, groups: saved.groups, bookings: [], deals: [], audit: [] } };
  }
  async function deal(id, context) {
    const item = await crm.getDeal(id, context);let saved = await store.read();
    const operations = saved.operations.filter(op=>op.dealId===item.id && op.userId===context.id && op.status!=='done');
    const confirmed=operations.filter(op=>item.contactId===op.contactId && matches(item,op.draft));
    if(confirmed.length)saved=await store.transaction(async(state,persist)=>{
      for(const old of confirmed){const op=state.operations.find(o=>o.id===old.id);if(op)op.status='done';const b=state.bookings.find(b=>b.dealId===item.id);if(b){b.syncState='synced';if(old.cancel)b.status='cancelled';}}
      await persist(state);return state;
    });
    const pending=saved.operations.find(op=>op.dealId===item.id && op.userId===context.id && op.status!=='done');
    return { deal:item,booking:visibleRecord(item,saved),revision:saved.revision,
      confirmedOperationIds:saved.operations.filter(op=>op.dealId===item.id && op.userId===context.id && op.status==='done').map(op=>op.id),
      pendingOperation:pending ? {operationId:pending.id,dealId:pending.dealId,cancel:pending.cancel} : null };
  }
  async function calendar(date, cursor, context) {
    if (!validDate(date) || (cursor && !/^\d{1,2}:[1-9]?\d{0,14}$/.test(cursor))) throw new AppError(400, 'INVALID_CALENDAR_QUERY', 'Некорректная дата или страница календаря.');
    const saved = await store.read();let page;
    try{page=await crm.calendar(date,cursor,context);}
    catch(error){
      if(error.code!=='UNKNOWN_FILTER_FIELD')throw error;
      page={deals:[],next:null,partial:true,warning:error.message};
    }
    // A durable reservation must also be visible when its UF date was not yet
    // confirmed by CRM. Recheck access before exposing any stored trip.
    if(!cursor || page.partial)for(const booking of saved.bookings.filter(b=>b.date===date && (page.partial || b.syncState==='pending') && !page.deals.some(d=>d.id===b.dealId))){
      try{const current=await crm.getDeal(booking.dealId,context);if(PLANNING_FUNNEL_IDS.includes(current.funnel) && (current.date===date || booking.syncState==='pending'))page.deals.push(current);}
      catch(error){if(![403,404].includes(error.status))throw error;}
    }
    return { ...page, bookings: page.deals.map(d => visibleRecord(d,saved)).filter(Boolean), revision: saved.revision };
  }
  async function save(input, context) {
    requireSection(await permissions(context),'booking');
    const operationId = String(input?.operationId || '');
    if (!/^[a-f0-9-]{36}$/i.test(operationId)) throw new AppError(400, 'OPERATION_ID_REQUIRED', 'Повторите сохранение из формы приложения.');
    return store.transaction(async (state, persist) => {
      requireSection(accessFor(context,state),'booking');
      const previous = state.operations.find(op => op.id === operationId && op.userId === context.id);
      if (previous) {
        const current = await crm.getDeal(previous.dealId, context);
        if (current.contactId === previous.contactId && matches(current, previous.draft)) {
          const booking = state.bookings.find(b => b.dealId === previous.dealId);
          if (booking) { booking.syncState = 'synced'; if (previous.cancel) booking.status = 'cancelled'; } previous.status = 'done'; await persist(state);
          return { deal: current, booking: recordFromDeal(current, booking), revision: state.revision };
        }
        throw new AppError(409, 'CRM_RECONCILIATION_REQUIRED', 'Предыдущее сохранение выполнено не полностью. Проверьте контакт и сделку в CRM; автоматическая повторная запись остановлена.');
      }
      let draft = cleanDraft(input.draft); const meta = await crm.metadata(context), cancelling = input.cancel === true;
      const current = await crm.getDeal(draft.dealId, context);
      if (!input.expectedRevision || current.revision !== input.expectedRevision) throw new AppError(409, 'CRM_CHANGED', 'Контакт или сделка изменены после открытия формы. Загрузите актуальные данные и повторите сохранение.');
      if (state.bookings.some(b => b.dealId === draft.dealId && b.syncState === 'pending')) throw new AppError(409, 'CRM_RECONCILIATION_REQUIRED', 'По этой сделке есть незавершённая синхронизация. Проверьте результат предыдущей операции.');
      const old = state.bookings.find(b => b.dealId === draft.dealId);
      if (cancelling) draft = cleanDraft({ ...current, dealId: current.id });
      const planning = { ...state, mode: 'bitrix', deals: [current], routeOptions: meta.routes };
      const error = validateDraft(draft, planning); if (!cancelling && error) throw new AppError(400, 'INVALID_BOOKING', error);
      const slot = cancelling ? { masterId: old?.masterId || '',masterIds:old ? masterIds(old):[], actualStart: old?.actualStart || current.windowStart || '09:00' } : findSlot(draft, planning, old?.id);
      if (slot.error) throw new AppError(409, 'NO_CAPACITY', slot.error);
      const booking = { ...draft, ...slot, id: old?.id || randomUUID(), syncState: 'pending', updatedBy: context.id };
      state.bookings = state.bookings.filter(b => b.dealId !== draft.dealId); state.bookings.push(booking);
      const writeDraft = cancelling ? { ...draft, date: '', windowStart: '', windowEnd: '' } : draft;
      const operation = { id: operationId, userId: context.id, dealId: draft.dealId, contactId: current.contactId, draft: writeDraft, cancel: cancelling, status: 'pending', at: new Date().toISOString() };
      state.operations.push(operation); state.operations = state.operations.filter(op => op.status !== 'done').concat(state.operations.filter(op => op.status === 'done').slice(-100));
      await persist(state); // Reserve durably before any CRM write; unresolved writes keep the reservation.
      try {
        const fields = crm.writeFields({...writeDraft,address:writeDraft.address===current.address ? current.addressValue || current.address : writeDraft.address}, meta);
        if (cancelling) { fields.contact = {}; fields.deal = Object.fromEntries(['date', 'windowStart', 'windowEnd'].map(key => [meta.deal[key].key, fields.deal[meta.deal[key].key]])); }
        // Only supplied UF fields are patched: no stages, products or Wialon calls.
        await crm.write(draft.dealId, current.contactId, fields, context);
        const actual = await crm.getDeal(draft.dealId, context);
        if (actual.contactId !== current.contactId || !matches(actual, writeDraft)) throw new AppError(502, 'CRM_READBACK_MISMATCH', 'CRM не подтвердила все сохранённые значения. Проверьте результат в сделке и контакте.');
        booking.syncState = 'synced'; if (cancelling) booking.status = 'cancelled'; operation.status = 'done';
        state.audit.push({ at: new Date().toISOString(), userId: context.id, action: 'booking.saved', dealId: draft.dealId, operationId });
        await persist(state); return { deal: actual, booking: recordFromDeal(actual, booking), revision: state.revision };
      } catch (error) {
        operation.status = 'uncertain'; await persist(state);
        throw new AppError(502, 'CRM_SYNC_UNCERTAIN', 'Подтверждение сохранения задерживается. Выезд зарезервирован; приложение автоматически проверит результат.');
      }
    });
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
        const source=inputMaster.source || 'bitrix',manual=source==='manual';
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
        if (Object.keys(exceptions).length > 730) throw new AppError(400, 'TOO_MANY_EXCEPTIONS', 'Слишком много исключений графика.');
        const migrated=migrateMaster(inputMaster,state.legacyGroups || []);
        const directions = migrated.directions || [],funnels=migrated.funnels || [];
        if (!Array.isArray(directions) || directions.some(id => !meta.routes.some(r => r.id === id))) throw new AppError(400, 'INVALID_DIRECTIONS', 'Выберите направления из справочника маршрутов.');
        if(!Array.isArray(funnels) || funnels.some(id=>!meta.funnels.some(f=>f.id===id)))throw new AppError(400,'INVALID_FUNNELS','Выберите воронки из справочника Битрикс24.');
        masters.push({ id: existing?.id || randomUUID(), source,bitrixUserId: userId, name, active: inputMaster.active === true, funnels:[...new Set(funnels)], directions: [...new Set(directions)], wialon: String(inputMaster.wialon || '').slice(0, 100), week, exceptions });
      }
      const employees=masters.filter(m=>m.bitrixUserId);
      if (new Set(employees.map(m => m.bitrixUserId)).size !== employees.length) throw new AppError(400, 'DUPLICATE_SETTINGS', 'Сотрудник добавлен повторно.');
      if (state.masters.some(m => !m.deletedAt && !masters.some(updated => updated.id === m.id))) throw new AppError(400, 'MASTER_HISTORY_REQUIRED', 'Для удаления мастера используйте кнопку «Удалить» в его карточке.');
      masters.push(...state.masters.filter(m=>m.deletedAt));
      state.masters = masters; state.groups = [];
      state.audit.push({ at: new Date().toISOString(), userId: context.id, action: 'settings.saved' }); await persist(state);
      return { masters, groups:[], revision: state.revision };
    });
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
      state.audit.push({at:master.deletedAt,userId:context.id,action:'master.deleted',masterId:id});await persist(state);
      return {masters:state.masters,revision:state.revision};
    });
  }
  async function accessList(context){
    const state=await store.read();requireAdmin(accessFor(context,state));return {entries:state.access || [],revision:state.revision};
  }
  async function saveAccess(input,context){
    requireAdmin(await permissions(context));
    if(!Array.isArray(input.entries) || input.entries.length>500)throw new AppError(400,'INVALID_ACCESS','Некорректный список доступов.');
    const entries=[];
    for(const row of input.entries){
      const userId=requireId(row.userId,'сотрудника');
      if(!['admin','master'].includes(row.role) || !Array.isArray(row.sections) || row.sections.some(s=>!MASTER_SECTIONS.includes(s)))throw new AppError(400,'INVALID_ACCESS','Проверьте роль и разделы сотрудника.');
      const employee=(await crm.api('/users/'+userId,context)).data;
      if(!employee || employee.active===false)throw new AppError(400,'EMPLOYEE_INACTIVE','Выберите активного сотрудника Битрикс24.');
      entries.push({userId,role:row.role,sections:row.role==='master'?[...new Set(row.sections)]:[],name:[employee.lastName,employee.name,employee.secondName].filter(Boolean).join(' ')});
    }
    if(new Set(entries.map(r=>r.userId)).size!==entries.length)throw new AppError(400,'DUPLICATE_ACCESS','Сотрудник указан повторно.');
    return store.transaction(async(state,persist)=>{
      requireAdmin(accessFor(context,state));
      if(state.revision!==input.revision)throw new AppError(409,'STATE_CHANGED','Права изменены. Перезагрузите список доступов.');
      state.access=entries;state.audit.push({at:new Date().toISOString(),userId:context.id,action:'access.saved'});await persist(state);return {entries,revision:state.revision};
    });
  }
  async function placement(context) {
    if (!context.isAdmin) throw new AppError(403, 'ADMIN_REQUIRED', 'Встраивание настраивает администратор портала.');
    if (!appUrl || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(appUrl)) throw new AppError(503, 'APP_URL_REQUIRED', 'Укажите точный HTTPS APP_URL сервера приложения.');
    const result = await crm.api('/placements/bind', context, { method: 'POST', body: { placement: 'CRM_DEAL_DETAIL_TAB', handler: appUrl, title: 'Планирование выездов' } });
    return { submitted: true, message: 'VibeCode принял привязку вкладки. Откройте сделку и проверьте появление приложения.' };
  }
  async function reconcile(input, context) {
    return store.transaction(async (state, persist) => {
      const operation = state.operations.find(op => op.id === input.operationId && op.userId === context.id);
      if (!operation) throw new AppError(404, 'OPERATION_NOT_FOUND', 'Операция сохранения не найдена.');
      const current = await crm.getDeal(operation.dealId, context);
      if (current.contactId !== operation.contactId || !matches(current, operation.draft)) throw new AppError(409, 'CRM_RECONCILIATION_REQUIRED', 'CRM пока не подтверждает все значения. Проверьте контакт и сделку; резерв сохранён.');
      const booking = state.bookings.find(b => b.dealId === operation.dealId);
      if (booking) { booking.syncState = 'synced'; if (operation.cancel) booking.status = 'cancelled'; }
      operation.status = 'done'; await persist(state);
      return { deal: current, booking: recordFromDeal(current, booking), revision: state.revision };
    });
  }
  async function pending(id, context) {
    const saved = await store.read(), operation = saved.operations.find(op => op.id === id && op.userId === context.id && op.status !== 'done');
    if (!operation) throw new AppError(404, 'OPERATION_NOT_FOUND', 'Незавершённая операция не найдена.');
    const current=await crm.getDeal(operation.dealId, context); // Recheck current CRM access before returning the private draft.
    if(current.contactId!==operation.contactId)throw new AppError(409,'CRM_CHANGED','Контакт сделки изменён. Загрузите актуальные данные.');
    return { draft:operation.draft, cancel:operation.cancel };
  }
  return { permissions, authorize,accessList,saveAccess,deleteMaster, bootstrap, deal, calendar, save, reconcile, pending, settings, placement, canManage };
}
