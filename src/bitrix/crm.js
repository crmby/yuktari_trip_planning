import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CONTACT_DISTRICT_FIELD, ROUTE_DIRECTORY_FIELD, CONTACT_FIELDS, DEAL_FIELDS, PLANNING_FUNNEL_IDS, normalizeField, ADDRESS_FALLBACK_FIELDS } from './fields.js';
import { AppError, requireId } from './errors.js';
import { mapConcurrent } from './concurrency.js';

const asArray = value => Array.isArray(value) ? value : [];
const scalar = value => value === null || value === undefined || value === false ? '' : Array.isArray(value) ? value.length === 1 ? String(value[0]) : value.length ? value.join(', ') : '' : typeof value === 'object' ? '' : String(value);
export const DEAL_PAGE_SIZE = 20;
const masterCode='UF_CRM_1553179535';
const assignmentStages={
  0:'Распределены на мастеров', 6:'Передана мастеру',
  8:'Распределена на мастеров', 10:'Передана мастеру',
};
function incompletePage(meta){
  const sample=meta?.pageErrorSample;
  return Boolean(Array.isArray(sample)?sample.length:sample) || meta?.warnings?.some(w=>/TRUNCATED|PARTIAL/.test(w.code));
}
const label=value=>scalar(value).trim().replace(/\s+/g,' ').toLowerCase();
export function assignmentMatches(deal,expected){
  return !expected || (deal.assignedValue===expected.assignedValue &&
    (expected.stageId===undefined || deal.closed || deal.stageId===expected.stageId));
}
export function crmDate(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return value;
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Minsk', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return ['year', 'month', 'day'].map(key => parts.find(p => p.type === key).value).join('-');
}
export function crmTime(value) {
  const text = scalar(value);
  if (/^\d{2}:\d{2}(?::\d{2})?$/.test(text)) return text.slice(0, 5);
  const date = new Date(text);
  return text && !Number.isNaN(date.getTime()) ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date) : '';
}
function districtName(contact,field){
  if(!field)return '';
  const raw=contact[field.key];
  const names=(Array.isArray(raw)?raw:[raw]).map(value=>{
    const id=scalar(value?.id ?? value?.ID ?? value).trim();
    const item=field.items.find(i=>String(i.id ?? i.ID)===id);
    return scalar(item?.value ?? item?.VALUE ?? item?.name ?? value?.value ?? value?.VALUE ?? value).trim().replace(/\s+/g,' ');
  });
  return [...new Set(names.filter(Boolean))].join(', ');
}

function bindFields(schema, mapping) {
  const result = {};
  for (const [property, code] of Object.entries(mapping)) {
    const key = Object.keys(schema.fields || {}).find(key => normalizeField(key) === normalizeField(code));
    if (!key || schema.fields[key].readonly === true || schema.fields[key].isReadOnly === true) throw new AppError(503, 'FIELD_NOT_AVAILABLE', `Поле ${code} отсутствует в доступной схеме или закрыто для записи.`);
    result[property] = { key, ...schema.fields[key] };
  }
  return result;
}
export function snapshotRevision(deal, contact, mapping) {
  return createHash('sha256').update(JSON.stringify({ contactId: String(contact.id), fallback:Object.values(mapping.fallback || {}).map(key=>contact[key] ?? null), contact: Object.values(mapping.contact).map(f => contact[f.key] ?? null), deal: Object.values(mapping.deal).map(f => deal[f.key] ?? null) })).digest('hex');
}
export function createCrm(call, { routeIblockId = '', referenceStore } = {}) {
  const cache = new Map(), inflight = new Map();
  const cacheKey = context => createHash('sha256').update(`${context.portal || ''}:${context.id}`).digest('hex');
  async function cached(context,kind,refresh,load) {
    const key=cacheKey(context)+':'+kind;
    if(inflight.has(key)) { const value=await inflight.get(key); if(!refresh)return value; }
    if(!refresh) {
      const saved=referenceStore ? (await referenceStore.read()).referenceCaches?.[key] : cache.get(key);
      if(saved?.version===2)return saved.value;
      if(inflight.has(key))return inflight.get(key);
    }
    const task=(async()=>{
      const value=await load(),entry={version:2,updatedAt:new Date().toISOString(),value};
      if(referenceStore) await referenceStore.transaction(async(state,persist)=>{
        state.referenceCaches ||= {};delete state.referenceCaches[key];state.referenceCaches[key]=entry;
        const keys=Object.keys(state.referenceCaches);
        while(keys.length>1 && (keys.length>40 || Buffer.byteLength(JSON.stringify(state))>3*1024*1024))delete state.referenceCaches[keys.shift()];
        await persist(state);
      });
      else cache.set(key,entry);
      return value;
    })();
    inflight.set(key,task);
    try{return await task;}finally{if(inflight.get(key)===task)inflight.delete(key);}
  }
  async function api(path, context, options = {}) { return call(path, { authorization: context.authorization, timeoutMs: context.timeoutMs, signal: context.signal, ...options }); }
  async function categoriesFor(context) {
    const result = [];
    for (let offset = 0; offset < 5000; offset += 50) {
      const page = await api('/categories/2?' + new URLSearchParams({limit:'50',offset:String(offset)}), context);
      const items = asArray(page.data); result.push(...items);
      if (items.length < 50 && !page.meta?.hasMore) return {data:result};
    }
    throw new AppError(502, 'CATEGORIES_INCOMPLETE', 'Не удалось полностью загрузить воронки Битрикс24.');
  }
  async function metadata(context,{refresh=false}={}) { return cached(context,'metadata-v5',refresh,async()=>{
    const [deal, contact, fields, categories] = await Promise.all([
      api('/deals/fields', context), api('/contacts/fields', context), api('/userfields/contacts', context), categoriesFor(context),
    ]);
    const mapping = { deal: bindFields(deal.data, DEAL_FIELDS), contact: bindFields(contact.data, CONTACT_FIELDS), fallback:Object.fromEntries(Object.entries(ADDRESS_FALLBACK_FIELDS).map(([property,code])=>[property,Object.keys(contact.data.fields || {}).find(key=>normalizeField(key)===normalizeField(code))])) };
    // Район читаем отдельно от полей, которые приложение записывает в контакт.
    const districtKey=Object.keys(contact.data.fields || {}).find(k=>normalizeField(k)===normalizeField(CONTACT_DISTRICT_FIELD));
    const districtField=asArray(fields.data).find(f=>normalizeField(f.fieldName)===normalizeField(CONTACT_DISTRICT_FIELD));
    if(districtKey)mapping.district={key:districtKey,items:[
      ...asArray(contact.data.fields[districtKey].items),...asArray(districtField?.list),...asArray(districtField?.items)
    ]};
    const field = asArray(fields.data).find(f => normalizeField(f.fieldName) === normalizeField(ROUTE_DIRECTORY_FIELD));
    const settings = field?.settings || {};
    const iblockId = requireId(routeIblockId || settings.IBLOCK_ID || settings.iblockId, 'инфоблока маршрутов (настройки поля контакта)');
    const detected = await api(`/lists/${iblockId}/type`, context);
    const iblockType = scalar(detected.data?.iblockTypeId);
    if (!['lists', 'lists_socnet', 'bitrix_processes', 'structure'].includes(iblockType)) throw new AppError(503, 'ROUTE_LIST_NOT_CONFIGURED', 'API не подтвердил поддерживаемый тип инфоблока поля «Маршрут». Проверьте, что поле ссылается на универсальный список, а не на товарный каталог.');
    const routes = [], seen = new Set(); let start = 0;
    for (let page = 0; page < 100; page++) {
      const query = new URLSearchParams({ iblockTypeId: iblockType, start: String(start), select: 'ID,NAME,ACTIVE' });
      const result = await api(`/lists/${iblockId}/elements?${query}`, context);
      for (const item of asArray(result.data)) { if (item.ACTIVE === 'N' || item.ACTIVE === false) continue; const id = requireId(item.ID); if (!routes.some(r => r.id === id)) routes.push({ id, label: scalar(item.NAME) }); }
      if (result.meta?.next === undefined || result.meta?.next === null) break;
      const next = Number(result.meta.next);
      if (!Number.isFinite(next) || next <= start || seen.has(next) || page === 99) throw new AppError(502, 'ROUTE_PAGINATION_FAILED', 'Не удалось полностью загрузить справочник маршрутов.');
      seen.add(next); start = next;
    }
    if (!routes.length) throw new AppError(503, 'ROUTES_EMPTY', 'В инфоблоке маршрутов нет доступных активных элементов.');
    const all = asArray(categories.data).map(category => ({ id: String(category.id ?? category.ID), name: scalar(category.name ?? category.NAME) }));
    const funnels = PLANNING_FUNNEL_IDS.map(id=>all.find(f=>f.id===id)).filter(Boolean);
    const key=Object.keys(deal.data.fields).find(k=>normalizeField(k)===normalizeField(masterCode));
    const masterField=key ? {...deal.data.fields[key],key} : null;
    const value = { ...mapping, routes, funnels, iblockId, iblockType, masterField };
    return value;
  }); }
  async function getProducts(id,context){
    for(let attempt=0;attempt<2;attempt++){
      try{return await api(`/deals/${requireId(id)}/products`,context,{timeoutMs:Math.min(context.timeoutMs || 10_000,12_000)});}
      catch(error){
        if(context.signal?.aborted)throw error;
        if(error.code==='BITRIX_TIMEOUT' && attempt===0){await delay(350,undefined,{signal:context.signal});continue;}
        if(['BITRIX_TIMEOUT','VIBE_UNAVAILABLE'].includes(error.code))return {data:[],unavailable:true,errorCode:error.code};
        throw error;
      }
    }
  }
  async function getRaw(id, context, meta, providedDeal, contactsCache, {includeProducts=true}={}) {
    const deal = providedDeal || (await api(`/deals/${requireId(id, 'сделки')}`, context)).data;
    const categoryId = String(deal.categoryId ?? 0);
    const funnel = meta.funnels.find(f => f.id === categoryId) || {id:categoryId,name:`Воронка №${categoryId}`};
    const contacts = asArray(deal.contactIds).filter(Boolean);
    const contactId = deal.contactId || (contacts.length === 1 ? contacts[0] : null);
    if (!contactId) throw new AppError(409, 'PRIMARY_CONTACT_REQUIRED', 'Укажите основной контакт в карточке сделки. Адрес, квартира и дата установки берутся из него.');
    const contactPath=`/contacts/${requireId(contactId,'контакта')}`;
    let contactRequest=contactsCache?.get(contactPath);
    if(!contactRequest){contactRequest=api(contactPath,context);contactsCache?.set(contactPath,contactRequest);}
    const [contact, products] = await Promise.all([contactRequest, includeProducts?getProducts(id,context):Promise.resolve({data:[]})]);
    return { deal, contact: contact.data, products: asArray(products.data), productsUnavailable:products.unavailable===true,productsErrorCode:products.errorCode || '', funnel };
  }
  function productFields(products,currency){
    return asArray(products).map(p=>({name:scalar(p.productName),price:Number(p.price)||0,quantity:Number(p.quantity)||1,currency:scalar(currency)}));
  }
  // A short-lived, per-session cache only for product rows. Deal and contact
  // access is checked on every calendar read before consulting it.
  const productCache=new Map();
  const productKey=(deal,context)=>createHash('sha256').update(JSON.stringify([context.portal,context.id,context.authorization,deal.id,deal.revision,deal.currency])).digest('hex');
  function rememberProducts(deal,context){
    const key=productKey(deal,context);
    productCache.delete(key);
    if(deal.productsUnavailable)return;
    productCache.set(key,{products:deal.products,expires:Date.now()+60_000});
    if(productCache.size>1000)productCache.delete(productCache.keys().next().value);
  }
  function prepareProducts(deals,context,force){
    for(const deal of deals){
      const cached=productCache.get(productKey(deal,context));
      if(!force && cached?.expires>Date.now())deal.products=cached.products;
      else deal.productsPending=true;
    }
  }
  async function calendarProducts(deals,context){
    return mapConcurrent(deals,4,async deal=>{
      const {id,currency}=deal;
      try{
        const result=await getProducts(id,context);
        const fields={id,products:productFields(result.data,currency),productsUnavailable:Boolean(result.unavailable),productsErrorCode:result.errorCode || ''};
        rememberProducts({...deal,...fields},context);
        return fields;
      }catch(error){
        productCache.delete(productKey(deal,context));
        if(context.signal?.aborted || error.status===401)throw error;
        return {id,products:[],productsUnavailable:true,productsErrorCode:error.code || 'PRODUCTS_UNAVAILABLE'};
      }
    });
  }
  function normalize(raw, meta, context) {
    const { deal, contact, products, funnel } = raw;
    const c = property => contact[meta.contact[property].key], d = property => deal[meta.deal[property].key];
    return {
      id: requireId(deal.id), title: scalar(deal.title), contactId: requireId(contact.id), funnel: funnel.id, funnelName: funnel.name,
      contactUrl:'https://'+context.portal+'/crm/contact/details/'+requireId(contact.id)+'/',
      stageId:scalar(deal.stageId), assignedValue:scalar(deal[meta.masterField?.key]),
      closed:['S','F'].includes(scalar(deal.stageSemanticId)) || ['Y','1','TRUE'].includes(scalar(deal.closed).toUpperCase()),
      type: Number(deal.companyId) > 0 ? 'company' : 'individual',
      client: [contact.lastName, contact.name, contact.secondName].filter(Boolean).join(' ') || scalar(deal.title),
      district:districtName(contact,meta.district),
      phone: scalar(contact.phone), address: scalar(c('address')).split('|')[0].trim() || ['city','street','house'].map(key=>scalar(contact[meta.fallback?.[key]])).filter(Boolean).join(', '), addressValue:scalar(c('address')), apartment: scalar(c('apartment')),
      date: crmDate(d('date')), windowStart: crmTime(d('windowStart')), windowEnd: crmTime(d('windowEnd')),
      comment: scalar(d('comment')), installationDate: crmDate(c('installationDate')),
      products:productFields(products,deal.currency),currency:scalar(deal.currency),
      productsUnavailable:raw.productsUnavailable===true,
      productsErrorCode:raw.productsErrorCode || '',
      revision: snapshotRevision(deal, contact, meta), url: `https://${context.portal}/crm/deal/details/${deal.id}/`,
      completion: scalar(deal.stageSemanticId) === 'S' ? 'Выполнен' : 'В работе',
    };
  }
  async function getDeal(id, context, options) {
    const meta=await metadata(context);
    const deal=normalize(await getRaw(id,context,meta,undefined,undefined,options),meta,context);
    if(options?.includeProducts!==false)rememberProducts(deal,context);
    return deal;
  }
  async function searchDeals(query, context) {
    const q=String(query || '').trim().slice(0,120),result=[];let after='';
    for(let page=0;page<100;page++) {
      const filter={categoryId:{$in:PLANNING_FUNNEL_IDS.map(Number)}};
      if(!q)filter.stageSemanticId='P';
      else if(/^[1-9]\d{0,14}$/.test(q))filter.id=Number(q);
      else filter.title={$contains:q};
      if(after)filter.id={$gt:Number(after)};
      const params=new URLSearchParams({filter:JSON.stringify(filter),limit:q?'50':'10',select:'id,title,categoryId,stageSemanticId','order[id]':'asc',withTotal:'false'});
      const response=await api('/deals?'+params,context,{operationLabel:'search'});
      if(response.meta?.pageErrorSample || response.meta?.warnings?.some(w=>/TRUNCATED|PARTIAL/.test(w.code)))throw new AppError(502,'SEARCH_PARTIAL','Поиск вернул неполные данные. Повторите запрос.');
      const items=asArray(response.data);
      result.push(...items.filter(d=>PLANNING_FUNNEL_IDS.includes(String(d.categoryId)) && (q || d.stageSemanticId==='P')).map(d=>({id:requireId(d.id),title:scalar(d.title),funnel:String(d.categoryId)})));
      if(!q || !response.meta?.hasMore || /^[1-9]\d{0,14}$/.test(q))return result;
      const next=scalar(response.meta.nextAfterId || items.at(-1)?.id);
      if(!/^[1-9]\d*$/.test(next) || Number(next)<=Number(after))throw new AppError(502,'SEARCH_CURSOR_FAILED','Не удалось продолжить поиск сделок.');
      after=next;
    }
    throw new AppError(422,'SEARCH_TOO_WIDE','Слишком много совпадений. Уточните название сделки.');
  }

  async function loadPageContacts(rows,meta,context,cache){
    const ids=[...new Set(rows.filter(row=>Object.hasOwn(row,meta.deal.date.key)).map(row=>String(row.contactId)).filter(id=>/^[1-9]\d{0,14}$/.test(id)))];
    if(ids.length<2)return;
    const select=['id','name','lastName','secondName','phone',...Object.values(meta.contact).map(f=>f.key),...Object.values(meta.fallback).filter(Boolean),...(meta.district?[meta.district.key]:[])];
    const query=new URLSearchParams({filter:JSON.stringify({id:{$in:ids.map(Number)}}),select:[...new Set(select)].join(','),limit:String(ids.length),withTotal:'false'});
    try{
      const page=await api('/contacts?'+query,context);
      if(incompletePage(page.meta))return;
      for(const row of asArray(page.data)){
        if(ids.includes(String(row.id)) && Object.hasOwn(row,meta.contact.address.key))cache.set('/contacts/'+row.id,{data:row});
      }
    }catch(error){
      if(![400,403,404,422].includes(error.status) && error.code!=='UNKNOWN_FILTER_FIELD')throw error;
      // Some portals only expose the per-contact method. It rechecks access.
    }
  }
  async function getDealsByIds(values, context,{includeProducts=true}={}) {
    const ids = [...new Set(values.map(id => requireId(id, 'сделки')))];
    if (!ids.length) return { deals: [], unavailable: 0, routes: [] };
    if (ids.length > DEAL_PAGE_SIZE) throw new AppError(400, 'TOO_MANY_DEALS', 'За один запрос доступны 20 выездов.');
    const meta = await metadata(context), contactsCache = new Map();
    const query = new URLSearchParams({
      filter: JSON.stringify({ id: { $in: ids.map(Number) }, categoryId: { $in: PLANNING_FUNNEL_IDS.map(Number) } }),
      limit: String(DEAL_PAGE_SIZE), 'order[id]': 'asc', withTotal: 'false',
      select: ['id', 'title', 'categoryId', 'contactId', 'companyId', 'currency', 'stageSemanticId', 'stageId', meta.masterField?.key, ...Object.values(meta.deal).map(field => field.key)].filter(Boolean).join(','),
    });
    let rows;
    try{
      const page=await api('/deals?'+query,context,{operationLabel:'calendar'});
      // A full page may advertise a cursor even when every requested ID is present.
      const partial=incompletePage(page.meta);
      const found=new Map(asArray(page.data).map(row=>[String(row.id),row]));
      rows=ids.flatMap(id=>{
        const row=found.get(id);
        if(row && !partial)return PLANNING_FUNNEL_IDS.includes(String(row.categoryId ?? 0))?[row]:[];
        return partial || page.meta?.hasMore ? [{id}] : [];
      });
    }catch(error){
      if(error.code!=='UNKNOWN_FILTER_FIELD')throw error;
      // Some portals reject list filters: still recheck access by exact IDs.
      rows=ids.map(id=>({id}));
    }
    if(!includeProducts)await loadPageContacts(rows,meta,context,contactsCache);
    const loaded = await mapConcurrent(rows, 4, async row => {
      try{
        const raw=await getRaw(row.id,context,meta,Object.hasOwn(row,meta.deal.date.key)?row:undefined,contactsCache,{includeProducts});
        return PLANNING_FUNNEL_IDS.includes(raw.funnel.id)?normalize(raw,meta,context):null;
      }catch(error){if([403,404,409].includes(error.status))return null;throw error;}
    });
    const deals = loaded.filter(Boolean);
    return { deals, unavailable: ids.length - deals.length, routes: meta.routes };
  }
  async function employeeDirectory(context,{refresh=false}={}) { return cached(context,'employees',refresh,async()=>{
    const people=[];
    for(let offset=0;offset<10000;offset+=50) {
      const params=new URLSearchParams({limit:'50',offset:String(offset),sort:'id','filter[active]':'true',select:'id,name,lastName,secondName,active,workPosition'});
      const response=await api('/users?'+params,context),items=asArray(response.data);
      if(response.meta?.pageErrorSample || response.meta?.warnings?.some(w=>/TRUNCATED|PARTIAL/.test(w.code)))throw new AppError(502,'EMPLOYEES_PARTIAL','Список сотрудников получен не полностью. Повторите загрузку.');
      for(const p of items)if(p.active!==false && p.active!=='N')people.push({id:requireId(p.id),name:[p.lastName,p.name,p.secondName].filter(Boolean).join(' ') || 'Сотрудник №'+p.id,position:scalar(p.workPosition)});
      if(!response.meta?.hasMore)return [...new Map(people.map(p=>[p.id,p])).values()];
      if(!items.length)throw new AppError(502,'EMPLOYEES_PARTIAL','Не удалось продолжить загрузку сотрудников.');
    }
    throw new AppError(502,'EMPLOYEES_PARTIAL','Список сотрудников слишком велик для одной загрузки.');
  }); }
  async function employees(query,context) {
    const q=String(query || '').trim().toLocaleLowerCase('ru');
    return (await employeeDirectory(context)).filter(p=>!q || q.split(/\s+/).every(word=>p.name.toLocaleLowerCase('ru').includes(word)));
  }

  function fieldValue(field, value, draft, property) {
    const type = field.type;
    if (value === '' && ['date', 'installationDate', 'windowStart', 'windowEnd'].includes(property)) return field.nullable === true ? null : '';
    if (property === 'date' || property === 'installationDate') return type === 'datetime' ? `${value}T00:00:00+03:00` : value;
    if (['windowStart', 'windowEnd'].includes(property)) return type === 'datetime' ? `${draft.date}T${value}:00+03:00` : value;
    if (['integer', 'double', 'number', 'float'].includes(type)) return value === '' ? null : Number(value);
    if (field.multiple === true) return value === '' ? [] : [String(value)];
    return value;
  }
  function writeFields(draft, meta) {
    return {
      contact: Object.fromEntries(Object.entries(meta.contact).map(([property, field]) => [field.key, fieldValue(field, draft[property], draft, property)])),
      deal: Object.fromEntries(Object.entries(meta.deal).map(([property, field]) => [field.key, fieldValue(field, draft[property], draft, property)])),
    };
  }
  async function write(id, contactId, fields, context) {
    if (Object.keys(fields.contact).length) await api(`/contacts/${requireId(contactId)}`, context, { method: 'PATCH', body: fields.contact });
    if (Object.keys(fields.deal).length) await api(`/deals/${requireId(id)}`, context, { method: 'PATCH', body: fields.deal });
  }
  function masterValue(master,meta){
    const field=meta.masterField;
    if(!field || field.readonly || field.isReadOnly)throw new AppError(409,'MASTER_FIELD_MISSING','Проверьте доступ к полю мастера '+masterCode+'.');
    let value=requireId(master?.bitrixUserId,'сотрудника Битрикс24');
    if(['enumeration','list'].includes(field.type) || asArray(field.items).length){
      const options=asArray(field.items).filter(item=>label(item.VALUE ?? item.value)===label(master.name));
      if(options.length!==1)throw new AppError(409,'MASTER_OPTION_MISSING','В списке мастеров сделки нет однозначного совпадения по ФИО.');
      value=requireId(options[0].ID ?? options[0].id,'варианта поля мастера');
    }
    return value;
  }
  async function clearMaster(deal,master,meta,context){
    if(!deal.assignedValue || deal.assignedValue!==masterValue(master,meta))return;
    const field=meta.masterField;
    const empty=field.multiple===true || field.multiple==='Y' || field.isMultiple===true ? [] : '';
    await write(deal.id,deal.contactId,{contact:{},deal:{[field.key]:empty}},context);
    const actual=await getDeal(deal.id,context,{includeProducts:false});
    if(actual.assignedValue)throw new AppError(409,'MASTER_CLEAR_FAILED','CRM не подтвердила снятие мастера.');
  }
  async function assignment(deal,master,meta,context){
    const field=meta.masterField,value=masterValue(master,meta);
    const fields={[field.key]:(field.multiple===true || field.multiple==='Y' || field.isMultiple===true)?[value]:value};
    if(deal.closed)return {expected:{assignedValue:value},fields};
    const funnel=String(deal.funnel),name=assignmentStages[funnel];
    if(!name)throw new AppError(409,'UNKNOWN_FUNNEL','Для воронки не задан этап назначения.');
    const entity=funnel==='0'?'DEAL_STAGE':'DEAL_STAGE_'+funnel;
    const ids=new Set();
    for(let offset=0;offset<1000;offset+=50){
      const page=await api('/statuses?'+new URLSearchParams({'filter[entityId]':entity,limit:'50',offset:String(offset)}),context);
      if(incompletePage(page.meta))throw new AppError(502,'STAGES_PARTIAL','Справочник этапов получен не полностью.');
      for(const row of asArray(page.data)){
        const id=scalar(row.statusId ?? row.STATUS_ID);
        if((row.entityId ?? row.ENTITY_ID ?? entity)!==entity || label(row.name ?? row.NAME)!==label(name))continue;
        if(id && (funnel==='0'?!/^C\d+:/.test(id):id.startsWith('C'+funnel+':')))ids.add(id);
      }
      if(!page.meta?.hasMore)break;
      if(offset===950)throw new AppError(502,'STAGES_PARTIAL','Не удалось получить все этапы воронки.');
    }
    if(ids.size!==1)throw new AppError(409,'STAGE_NOT_UNIQUE','Проверьте название и уникальность этапа «'+name+'» в воронке №'+funnel+'.');
    const stageId=[...ids][0];
    return {expected:{stageId,assignedValue:value},fields:{stageId,...fields}};
  }
  return { prepareProducts, calendarProducts, assignment, clearMaster, metadata, getDeal, getRaw, normalize, searchDeals, getDealsByIds, employees, employeeDirectory, writeFields, write, api };
}
