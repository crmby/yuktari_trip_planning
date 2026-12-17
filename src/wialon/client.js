const READ_METHODS = new Set(['core/search_items', 'core/search_item', 'core/update_data_flags']);
const WRITE_METHODS = new Set(['item/update_profile_field', 'order/update', 'order/route_update']);

export class WialonError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function accessDenied(service,params,reason){
  if(service==='token/login'){
    const hint=reason==='USER_DISABLED'?'Пользователь Wialon отключён. Обратитесь к администратору Wialon.'
      :'Проверьте активность пользователя, дату начала действия токена и ограничения входа по серверу или IP.';
    return 'Wialon отклонил вход по токену (код 7, token/login). '+hint;
  }
  if(service==='core/search_item'){
    const target=params.flags===524289?'заявок ресурса':'ресурса';
    return 'Wialon запретил чтение '+target+' (код 7, core/search_item). Проверьте WIALON_RESOURCE_ID и права пользователя токена на ресурс и заявки Logistics.';
  }
  return 'Wialon запретил операцию '+service+' (код 7). Проверьте права пользователя и токена.';
}

export function createWialonClient({ apiUrl, importUrl, token, fetchImpl = fetch, readOnly = false, clock = Date.now }) {
  let session = '', loggingIn, subscribedSession = '';
  let deniedLogin;
  async function send(service, params, sid) {
    const body = new URLSearchParams({ svc: service, params: JSON.stringify(params), ...(sid ? { sid } : {}) });
    let response;
    try { response = await fetchImpl(apiUrl, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(15_000) }); }
    catch (error) {
      const cause = String(error.cause?.code || error.code || error.name || '');
      const reason = /ENOTFOUND|EAI_AGAIN/.test(cause) ? 'DNS' : /CERT|TLS|SSL/.test(cause) ? 'TLS' : /TIMEOUT|Timeout|Abort/.test(cause) ? 'TIMEOUT' : 'NETWORK';
      throw new WialonError('WIALON_UNAVAILABLE', 'Wialon не ответил. Причина: '+reason+'. Ключ не проверен; результат записи нельзя считать подтверждённым.');
    }
    if (!response.ok) throw new WialonError('WIALON_HTTP_'+response.status, 'Wialon вернул ошибку HTTP.');
    let value;
    try { value = await response.json(); } catch { throw new WialonError('WIALON_INVALID_RESPONSE', 'Не удалось прочитать ответ Wialon.'); }
    if(value?.error===7)throw new WialonError('WIALON_7',accessDenied(service,params,value.reason));
    if (Number.isInteger(value?.error) && value.error !== 0) throw new WialonError('WIALON_'+value.error, 'Wialon отклонил запрос. Код: '+value.error+'.');
    return value;
  }
  async function login() {
    if (session) return session;
    if (deniedLogin && clock()<deniedLogin.retryAt)throw deniedLogin.error;
    if (!token) throw new WialonError('WIALON_TOKEN_REQUIRED', 'Добавьте WIALON_TOKEN в окружение сервера.');
    loggingIn ||= send('token/login', { token, fl: 1 }).then(value => {
      if (!/^[a-zA-Z0-9_-]+$/.test(value?.eid || '')) throw new WialonError('WIALON_LOGIN_FAILED', 'Wialon не подтвердил сессию.');
      deniedLogin=null; session = value.eid; return session;
    }).catch(error=>{
      // All clients and the background worker share this login attempt.
      if(error.code==='WIALON_7')deniedLogin={error,retryAt:clock()+60_000};
      throw error;
    }).finally(() => { loggingIn = null; });
    return loggingIn;
  }
  async function call(service, params) {
    const read = READ_METHODS.has(service);
    if (!read && (!WRITE_METHODS.has(service) || readOnly)) throw new WialonError('WIALON_METHOD_DENIED', 'Этот метод Wialon недоступен в текущем режиме.');
    try { return await send(service, params, await login()); }
    catch(error) {
      // Session expiry is safe to retry for reads only. Never replay a write.
      if (!read || error.code !== 'WIALON_1') throw error;
      session = ''; return send(service, params, await login());
    }
  }
  async function units() {
    const items = [];
    for (let from = 0; from < 5000; from += 100) {
      const result = await call('core/search_items', {spec:{itemsType:'avl_unit',propName:'sys_name',propValueMask:'*',sortType:'sys_name'},force:1,flags:8388609,from,to:from+99});
      if (!Array.isArray(result?.items)) throw new WialonError('WIALON_INVALID_RESPONSE','Wialon не вернул объекты.');
      items.push(...result.items);
      if (items.length >= result.totalItemsCount || result.items.length < 100) return items;
    }
    throw new WialonError('WIALON_LIMIT','Слишком много объектов Wialon.');
  }
  async function orders(resourceId) {
    const result = await call('core/search_item',{id:Number(resourceId),flags:524289});
    if (!result?.item || String(result.item.id)!==String(resourceId) || !result.item.orders || typeof result.item.orders!=='object') throw new WialonError('WIALON_ORDERS_UNAVAILABLE','Wialon не вернул заявки ресурса. Проверьте права токена.');
    return Object.values(result.item.orders);
  }
  async function events(resourceId) {
    const sid=await login();
    if(subscribedSession!==sid){
      await call('core/update_data_flags',{spec:[{type:'id',data:Number(resourceId),flags:524289,mode:0}]});
      subscribedSession=sid;
      return true; // Full read after (re)subscription, including missed events.
    }
    let response,value;
    try { const url=new URL('/avl_evts',apiUrl);url.searchParams.set('sid',sid);response=await fetchImpl(url,{redirect:'error',signal:AbortSignal.timeout(10_000)});value=await response.json(); }
    catch { throw new WialonError('WIALON_EVENTS_UNAVAILABLE','Нет ответа канала событий Wialon.'); }
    if(value?.error===1){session='';subscribedSession='';return true;}
    if(!response.ok || value?.error || !Array.isArray(value?.events))throw new WialonError('WIALON_EVENTS_UNAVAILABLE','Канал событий Wialon недоступен.');
    return value.events.some(event=>String(event.i)===String(resourceId));
  }
  async function importOrder(resourceId, order) {
    if (readOnly) throw new WialonError('WIALON_METHOD_DENIED','Импорт отключён в режиме проверки.');
    let response, value;
    try {
      response=await fetchImpl(importUrl,{method:'POST',redirect:'error',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token,resourceId:String(resourceId),repeated:'0',data:JSON.stringify([order])}).toString(),signal:AbortSignal.timeout(20_000)});
      value=await response.json();
    } catch { throw new WialonError('WIALON_IMPORT_UNCERTAIN','Ответ импорта не получен. Повторный импорт остановлен до проверки Wialon.'); }
    if (!response.ok || value?.save?.ok!==1 || value?.save?.error!==0 || value?.parse?.error!==0 || value?.detail?.errors_count>0) throw new WialonError('WIALON_IMPORT_UNCERTAIN','Wialon не подтвердил импорт. Проверьте заявку в Logistics; автоматический повтор остановлен.');
  }
  async function resources() {
    const items = [];
    for (let from = 0; from < 5000; from += 100) {
      const result = await call('core/search_items', { spec: { itemsType: 'avl_resource', propName: 'sys_name', propValueMask: '*', sortType: 'sys_name' }, force: 1, flags: 1, from, to: from + 99 });
      if (!Array.isArray(result?.items)) throw new WialonError('WIALON_INVALID_RESPONSE', 'Wialon не вернул список ресурсов.');
      items.push(...result.items.map(item => ({ id: String(item.id), name: String(item.nm || '') })));
      if (items.length >= result.totalItemsCount || result.items.length < 100) return items;
    }
    throw new WialonError('WIALON_TOO_MANY_RESOURCES', 'Уточните ресурс: список превышает лимит проверки.');
  }
  async function logout() {
    const sid = session; session = '';
    if (sid) await send('core/logout', {}, sid);
  }
  return { call, resources, units, orders, events, importOrder, logout };
}
