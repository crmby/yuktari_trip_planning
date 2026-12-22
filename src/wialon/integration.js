import { randomInt } from 'node:crypto';
import { createWialonClient, WialonError } from './client.js';
import { bookingLabel, digest, orderPayload, orderDifferences, differenceLabels, candidates, mappedUnits, mergeCompatibility, COMPATIBILITY_FIELD, remoteAssignment, remoteReservations, candidateFields, unixTime, scheduledOrder } from './model.js';

const hasRoute=order=>Number(order?.p?.r?.id)>0;
const inPlanning=order=>!hasRoute(order) && [0,'0'].includes(order.s) && [0,'0'].includes(order.u);
const routeMatches=(order,unit,booking)=>hasRoute(order) && Number(order.s)===1 &&
  Number(order.u)===Number(unit) && Number(order.p.r.vt)===unixTime(booking.date,booking.actualStart);
const contentMatches=(order,payload)=>orderDifferences(order,payload).every(field=>field==='x' || field==='y');
const now=()=>new Date().toISOString();
const safeError=error=>error instanceof WialonError ? {code:error.code,message:error.message} : {code:'WIALON_UNAVAILABLE',message:'Не удалось проверить Wialon. Подбор остановлен до восстановления соединения.'};
export function createWialonIntegration({config={},store,portal,client=createWialonClient(config),autoStart=true}) {
  const enabled=config.enabled===true;
  let pulling, exporting, timer, stopped=false, lastRead=0, health={ok:!enabled,message:enabled?'Подключение Wialon ещё не проверено.':'Wialon отключён.'};
  function configured(){if(!config.token || !config.resourceId)throw new WialonError('WIALON_CONFIG_REQUIRED','Заполните WIALON_TOKEN и WIALON_RESOURCE_ID на сервере.');}
  const savedBooking=(state,id)=>state.bookings.find(b=>b.id===id) || state.retiredBookings?.find(b=>b.id===id);
  function show(booking,job){
    if(job.status==='sent' && job.orderId && job.orderUid && job.exportedSignature===job.signature)delete booking.awaitingExport;
    booking.wialon={status:job.status,code:job.code || '',orderId:job.orderId || '',message:job.message || '',warning:''};
  }
  function retire(state,booking){
    const job=state.wialonJobs?.find(job=>job.id===booking.id);
    if(job && job.status!=='cancelled')Object.assign(job,{version:job.version+1,cancel:true,payload:null,status:'queued',code:'',message:'Проверяем отмену предыдущего выезда в Wialon.'});
  }
  function capture(state,booking,deal){
    if(!enabled)return;
    booking.funnel=String(deal.funnel ?? booking.funnel ?? '');
    state.wialonJobs ||= [];
    let job=state.wialonJobs.find(j=>j.id===booking.id);
    if(booking.status==='cancelled' && !job)return;
    const label=job?.label || bookingLabel(portal,booking.id);
    let payload,error;
    try { configured();if(booking.status!=='cancelled')payload=orderPayload(booking,deal,label,config.resourceId); }
    catch(cause){error=safeError(cause);}
    const signature=digest([payload || null,booking.status==='cancelled',error?.code,booking.masterId || '',booking.actualStart]);
    if(job?.signature===signature){
      const retryEdit=job.code==='WIALON_ORDER_CHANGED' && job.orderId && job.orderUid && !job.hadRoute;
      if(booking.awaitingExport && !error && (job.status==='blocked' || retryEdit) && !job.createUncertain && !job.routeUncertain){
        job.status='queued';job.version++;job.code='';job.message='';
      }
      show(booking,job);return;
    }
    if(!job){job={id:booking.id,label,resourceId:config.resourceId,version:0,touchedUnitIds:[]};state.wialonJobs.push(job);}
    Object.assign(job,{version:job.version+1,signature,payload:payload || null,cancel:booking.status==='cancelled',status:error?'blocked':'queued',message:error?.message || '',code:error?.code || '',updatedAt:now()});
    show(booking,job);
  }
  async function change(id,version,changeJob){
    return store.transaction(async(state,persist)=>{
      const job=state.wialonJobs?.find(j=>j.id===id),booking=savedBooking(state,id);
      if(!job || job.version!==version || !booking || booking.syncState!=='synced')return false;
      if(await changeJob(job,booking,state)===false)return false;
      show(booking,job);await persist(state);return true;
    });
  }
  let readStamp=0,appliedStamp=0;
  async function snapshot(){
    configured();
    const stamp=readStamp=Math.max(Date.now(),readStamp+1);
    const orders=await client.orders(config.resourceId);
    if(!Array.isArray(orders) || orders.some(o=>!o?.id || !o.uid))throw new WialonError('WIALON_ORDERS_UNAVAILABLE','Неполный список заявок Wialon.');
    return {stamp,orders};
  }
  function applySnapshot(state,{orders,stamp}){
    // A read started before the final admission check may finish afterwards.
    if(stamp<Math.max(appliedStamp,state.wialonSnapshotAt || 0))return false;
    appliedStamp=stamp;
    const jobs=state.wialonJobs || [],reservations=remoteReservations(orders,state,jobs);
    const reservationsChanged=digest(state.reservations || [])!==digest(reservations);
    let changed=reservationsChanged;
    state.reservations=reservations;
    // Release confirmed removals before matching other orders, even if the
    // customer window or other fields changed when the route was deleted.
    const byLabel=new Map();
    for(const order of orders){
      const label=order.p?.cid;
      if(!label)continue;
      if(!byLabel.has(label))byLabel.set(label,[]);
      byLabel.get(label).push(order);
    }
    let released=false;
    for(const job of jobs){
      const matches=byLabel.get(job.label);
      if(matches?.length!==1 || job.cancel || job.resourceId!==config.resourceId)continue;
      const order=matches[0],booking=savedBooking(state,job.id);
      const returned=job.hadRoute && inPlanning(order);
      if(!returned && Number(order.s)!==4)continue;
      if(!booking || booking.status==='cancelled' || booking.syncState!=='synced' ||
         !booking.masterId ||
         String(order.id)!==job.orderId || !job.orderUid || String(order.uid)!==job.orderUid)continue;
      if(booking.manualAssignment){
        if(!returned || job.exportedSignature!==job.signature || job.routeUncertain)continue;
      }else if(booking.assignmentSource!=='wialon')continue;
      (booking.removedMasters ||= []).push(booking.masterId);
      booking.masterId='';booking.masterIds=[];booking.crmAssignmentPending=false;
      booking.manualAssignment=false;
      booking.assignmentSource='wialon';
      Object.assign(booking,candidateFields(booking,state));
      if(returned)Object.assign(job,{status:'sent',code:'',hadRoute:false,inPlanning:true,
        remoteFingerprint:digest([order.uid,order.u,order.p?.r || null]),
        message:'Маршрут удалён. Заявка возвращена в планирование, мастер освобождён.'});
      else Object.assign(job,{status:'blocked',code:'WIALON_REJECTED',remoteFingerprint:'',
        message:'Заявка отклонена в Logistics. Назначение мастера снято.'});
      show(booking,job);
      state.audit.push({at:now(),userId:'system:wialon',action:returned?'booking.wialon-route-removed':'booking.wialon-rejected',dealId:booking.dealId,orderId:job.orderId});
      released=true;changed=true;
    }
    for(const job of jobs){
      const booking=savedBooking(state,job.id);
      if(!booking || booking.syncState!=='synced' || job.resourceId!==config.resourceId)continue;
      const matches=byLabel.get(job.label) || [];
      if(matches.length && job.missingSince){delete job.missingSince;changed=true;}
      if(matches.length>1){
        if(job.code!=='WIALON_DUPLICATE'){job.status='conflict';job.code='WIALON_DUPLICATE';job.message='В Wialon несколько заявок с одним ID приложения. Назначение остановлено.';show(booking,job);changed=true;}
        continue;
      }
      const order=matches[0];
      if(!order){
        if(job.orderId && !job.cancel && booking.status!=='cancelled'){
          const identityChanged=orders.some(o=>String(o.id)===job.orderId || String(o.uid)===job.orderUid),code=identityChanged?'WIALON_IDENTITY_CHANGED':'WIALON_ORDER_MISSING';
          if(identityChanged){delete job.missingSince;}
          else if(job.inPlanning && job.orderUid && booking.status!=='done' && !job.routeUncertain && !job.createUncertain){
            if(job.missingSince && stamp>job.missingSince){
              if(booking.masterId)(booking.removedMasters ||= []).push(booking.masterId);
              Object.assign(booking,{status:'cancelled',masterId:'',masterIds:[],manualAssignment:false,crmAssignmentPending:false});
              Object.assign(job,{version:job.version+1,cancel:true,remoteDeleted:true,status:'queued',code:'',message:'Заявка удалена из планирования Wialon. Выезд отменён.'});
              show(booking,job);
              state.audit.push({at:now(),action:'booking.wialon-deleted',userId:'system:wialon',dealId:booking.dealId,orderId:job.orderId});
              changed=true;released=true;continue;
            }
            job.missingSince=stamp;changed=true;
          }
          if(job.code!==code){
            job.code=code;job.status='blocked';
            job.message=identityChanged?'Идентификаторы заявки Wialon изменились. Проверьте связь вручную.':
              job.missingSince?'Проверяем удаление заявки из планирования Wialon.':'Связанная заявка отсутствует в Wialon. Проверьте Logistics.';
            show(booking,job);changed=true;
          }
        }
        continue;
      }
      if(job.orderId && (String(order.id)!==job.orderId || job.orderUid && String(order.uid)!==job.orderUid)){
        if(job.code!=='WIALON_IDENTITY_CHANGED'){job.code='WIALON_IDENTITY_CHANGED';job.status='conflict';job.message='Идентификаторы заявки Wialon изменились. Проверьте связь вручную.';show(booking,job);changed=true;}
        continue;
      }
      if(!job.orderId){job.orderId=String(order.id);job.orderUid=String(order.uid);changed=true;}
      if(booking.status==='cancelled')continue;
      const planning=inPlanning(order);
      if(job.inPlanning!==planning){job.inPlanning=planning;changed=true;}
      const scheduled=scheduledOrder(order);
      if(scheduled && !job.hadRoute){job.hadRoute=true;changed=true;}
      if(planning && job.hadRoute){
        job.hadRoute=false;changed=true;
      }
      if(Number(order.s)===4 && job.code==='WIALON_REJECTED')continue;
      if(job.code==='WIALON_REJECTED' && Number(order.s)<=1){
        Object.assign(job,{status:'sent',code:'',message:'Заявка возвращена в планирование.'});
        show(booking,job);changed=true;
      }
      const differences=orderDifferences(order,job.payload);
      if(booking.wialon?.warning){show(booking,job);changed=true;}
      const blockingDifferences=differences.filter(field=>field!=='x' && field!=='y');
      // Assignment and its busy reservation do not depend on geocoder rounding
      // or a point edited in Logistics. Use the same rule after an import.
      if(!scheduled && blockingDifferences.length){
        if(['queued','sending'].includes(job.status))continue; // An explicit edit is waiting to be exported.
        const message='В Wialon отличаются поля: '+differenceLabels(blockingDifferences)+'. Проверьте заявку в Logistics.';
        if(job.code!=='WIALON_ORDER_CHANGED' || job.message!==message){job.status='conflict';job.code='WIALON_ORDER_CHANGED';job.message=message;show(booking,job);changed=true;}
        continue;
      }
      if(job.routeUncertain && scheduled){job.routeUncertain=false;changed=true;}
      if(job.routeUncertain){
        const master=state.masters.find(m=>m.id===booking.masterId);
        if(!routeMatches(order,master?.wialon,booking)){
          if(job.code!=='WIALON_ROUTE_UNCERTAIN'){
            Object.assign(job,{status:'blocked',code:'WIALON_ROUTE_UNCERTAIN',message:'Назначение маршрута пока не подтверждено. Проверьте Logistics.'});
            show(booking,job);changed=true;
          }
          continue;
        }
        job.routeUncertain=false;job.status='sending';changed=true;
      }
      const recovered=job.code==='WIALON_IMPORT_UNCERTAIN' && !blockingDifferences.length && (planning || scheduled);
      if((recovered || ['sending','uncertain','sent'].includes(job.status)) && booking.manualAssignment && booking.masterId && !hasRoute(order) && Number(order.s)<=1 && (!Number(order.u) || String(order.u)===String(state.masters.find(m=>m.id===booking.masterId)?.wialon))){
        job.status='queued';job.createUncertain=false;job.message='Назначаем маршрут в Wialon.';show(booking,job);changed=true;
        continue;
      }
      if(recovered || ['sending','uncertain'].includes(job.status) || job.code==='WIALON_ORDER_MISSING'){
        job.exportedSignature=job.signature;job.createUncertain=false;job.status='sent';job.code='';job.message='Сохранение Wialon подтверждено чтением.';show(booking,job);changed=true;
      }
      if(job.status==='queued' && booking.manualAssignment && !hasRoute(order))continue;
      if(Number(order.s)>1 && !scheduled)continue;
      if(!Number(order.u) && !planning)continue; // Incomplete snapshot is not a confirmed removal.
      const fingerprint=digest([order.uid,order.u,order.p?.r || null]);
      if(job.remoteFingerprint===fingerprint && job.status!=='conflict' &&
         (!scheduled || state.masters.some(m=>!m.deletedAt && m.id===booking.masterId && String(m.wialon)===String(order.u))))continue;
      try {
        const result=remoteAssignment(order,booking,state);
        if(!scheduled && booking.manualAssignment && result.masterId && result.masterId!==booking.masterId)throw new WialonError('WIALON_LOCAL_ASSIGNMENT','В приложении мастер назначен вручную. Снимите назначение или согласуйте выбор в Logistics.');
        // Only a Wialon assignment may be automatically removed by Wialon.
        if(result.masterId || booking.assignmentSource==='wialon'){
          if(booking.masterId && !result.masterId)(booking.removedMasters ||= []).push(booking.masterId);
          if(booking.masterId!==result.masterId || (scheduled && booking.assignmentSource!=='wialon'))booking.crmAssignmentPending=Boolean(result.masterId);
          booking.masterId=result.masterId;booking.masterIds=result.masterId?[result.masterId]:[];
          booking.actualStart=result.actualStart;booking.assignmentSource='wialon';booking.manualAssignment=false;
          Object.assign(booking,candidateFields(booking,state));
          state.audit.push({at:now(),userId:'system:wialon',action:'booking.wialon-assigned',dealId:booking.dealId,masterIds:booking.masterIds,orderId:String(order.id)});
        }
        job.remoteFingerprint=fingerprint;
        if(scheduled && ['queued','sending'].includes(job.status))job.version++;
        if(scheduled || job.status==='conflict'){job.status='sent';job.code='';job.message='Назначение Wialon проверено.';}
        show(booking,job);changed=true;
      }catch(error){const failure=safeError(error);if(job.code!==failure.code || job.message!==failure.message){Object.assign(job,failure,{status:'conflict'});show(booking,job);changed=true;}}
    }
    if(reservationsChanged || released)invalidate(state);
    if(changed)state.wialonSnapshotAt=stamp;
    return changed;
  }
  function healthy(){lastRead=Date.now();health={ok:true,message:'Назначения Wialon проверены.',checkedAt:now()};}
  async function refreshState(state,persist){
    if(!enabled)return;
    try{const current=await snapshot();if(applySnapshot(state,current))await persist(state);healthy();}
    catch(error){health={ok:false,...safeError(error)};throw error;}
  }
  async function pull(){
    if(!enabled)return;
    if(pulling)return pulling;
    pulling=(async()=>{
      const current=await snapshot();
      await store.transaction(async(state,persist)=>{if(applySnapshot(state,current))await persist(state);});
      healthy();
    })().catch(error=>{health={ok:false,...safeError(error)};throw error;}).finally(()=>{pulling=null;});
    return pulling;
  }
  async function profiles(job,unitIds,units){
    for(const unitId of [...new Set([...(job.touchedUnitIds || []),...unitIds])]){
      const unit=units.find(u=>String(u.id)===unitId);
      if(!unit)throw new WialonError('WIALON_UNIT_UNAVAILABLE','Один из сопоставленных объектов Wialon недоступен. Проверьте ID и права токена.');
      if(!unit.pflds || typeof unit.pflds!=='object')throw new WialonError('WIALON_PROFILE_UNAVAILABLE','Wialon не вернул поля характеристик объекта. Существующие требования не изменены.');
      const fields=Object.values(unit.pflds),matching=fields.filter(f=>f.n===COMPATIBILITY_FIELD);
      if(matching.length>1)throw new WialonError('WIALON_PROFILE_INVALID','У объекта несколько полей требований. Исправьте их перед синхронизацией.');
      const field=matching[0],raw=field?.v || '';
      const value=mergeCompatibility(raw,job.label,unitIds.includes(unitId));
      if(value===raw || !raw && !unitIds.includes(unitId))continue;
      await client.call('item/update_profile_field',{itemId:Number(unitId),n:COMPATIBILITY_FIELD,v:value});
      // Subsequent jobs in this batch must merge the newly written value.
      if(field)field.v=value;
      else unit.pflds[COMPATIBILITY_FIELD]={n:COMPATIBILITY_FIELD,v:value};
    }
  }
  async function createAssignedRoute(snapshot,booking,existing,unit) {
    const {id,version,payload}=snapshot;
    const routeId=randomInt(1,0x80000000);
    const visit={id:routeId,i:0,m:0,t:0,ndt:0,vt:unixTime(booking.date,booking.actualStart)};
    const order={...payload,id:existing?.id || 0,u:unit,p:{...existing?.p,...payload.p,r:visit},
      callMode:existing?'update':'create'};
    if(existing)order.uid=existing.uid;
    else delete order.uid;
    const ready=await change(id,version,job=>{
      if(job.routeUncertain)return false;
      job.routeId=routeId;job.routeUncertain=true;
      if(existing){job.orderId=String(existing.id);job.orderUid=String(existing.uid);}
      job.message='Создаём маршрут мастера в Logistics.';
    });
    if(!ready)return;
    try {
      await client.call('order/route_update',{itemId:Number(config.resourceId),routeId,
        callMode:'create',n:payload.n,fu:[unit],orders:[order]});
    } catch(error) {
      // Only a definitive API rejection permits a subsequent manual retry.
      if(error instanceof WialonError && /^WIALON_(1|4|7)$/.test(error.code)){
        await change(id,version,job=>{
          job.routeUncertain=false;job.createUncertain=false;job.status='blocked';
          job.code=error.code;job.message='Wialon отклонил создание маршрута. '+error.message;
        });
        return;
      }
      throw error;
    }
    const rows=(await client.orders(config.resourceId)).filter(o=>o.p?.cid===snapshot.label);
    const confirmed=rows[0];
    if(rows.length!==1 || !confirmed.id || !confirmed.uid || existing && String(confirmed.uid)!==String(existing.uid)
      || !routeMatches(confirmed,unit,booking) || !contentMatches(confirmed,payload)){
      throw new WialonError('WIALON_ROUTE_UNCERTAIN','Wialon не подтвердил маршрут, объект и время визита. Повтор остановлен до проверки Logistics.');
    }
    await change(id,version,job=>{
      Object.assign(job,{status:'sent',routeUncertain:false,createUncertain:false,orderId:String(confirmed.id),
        orderUid:String(confirmed.uid),exportedSignature:job.signature,message:'Назначенный маршрут Wialon подтверждён.',code:''});
    });
    await pull();
  }
  async function deleteLinkedOrder(job,existing,orders){
    if(!existing || job.remoteDeleted)return;
    if(!job.orderId || !job.orderUid || String(existing.id)!==job.orderId || String(existing.uid)!==job.orderUid)
      throw new WialonError('WIALON_IDENTITY_CHANGED','Удаление остановлено. Не подтверждена связь с заявкой.');
    const itemId=Number(config.resourceId),id=Number(existing.id),uid=existing.uid;
    if(hasRoute(existing)){
      const routeId=Number(existing.p.r.id);
      const shared=orders.some(o=>o!==existing && Number(o.p?.r?.id)===routeId);
      await client.call('order/route_update',{itemId,routeId,callMode:shared?'update':'delete',
        orders:[{id,uid,callMode:'delete'}]});
    }else{
      await client.call('order/update',{itemId,id,uid,callMode:'delete'});
    }
    const remaining=await client.orders(config.resourceId);
    if(remaining.some(o=>String(o.uid)===job.orderUid || o.p?.cid===job.label))
      throw new WialonError('WIALON_DELETE_UNCONFIRMED','Wialon пока не подтвердил удаление заявки. Проверьте Logistics.');
  }
  async function exportOne(snapshot,units){
    const {id,version}=snapshot;
    try {
      if(snapshot.resourceId!==config.resourceId)throw new WialonError('WIALON_RESOURCE_CHANGED','Ресурс изменён. Существующая связь Wialon требует ручной проверки.');
      let state=await store.read(),booking=savedBooking(state,id);
      if(!booking || booking.syncState!=='synced')return;
      const orders=await client.orders(config.resourceId),matches=orders.filter(o=>o.p?.cid===snapshot.label);
      if(matches.length>1)throw new WialonError('WIALON_DUPLICATE','Несколько заявок Wialon с одним ID. Проверьте их вручную.');
      const existing=matches[0];
      if(snapshot.orderId && (existing && (String(existing.id)!==snapshot.orderId || snapshot.orderUid && String(existing.uid)!==snapshot.orderUid) || !existing && orders.some(o=>String(o.id)===snapshot.orderId)))throw new WialonError('WIALON_IDENTITY_CHANGED','Идентификаторы заявки Wialon изменились. Автоматическое создание остановлено.');
      if(!snapshot.cancel && snapshot.orderId && !existing)throw new WialonError('WIALON_ORDER_MISSING','Связанная заявка отсутствует в Wialon. Сохраните выезд повторно для отправки новой заявки.');
      if(snapshot.routeUncertain && !existing && !snapshot.cancel)throw new WialonError('WIALON_ROUTE_UNCERTAIN','Результат создания маршрута неизвестен. Проверьте Logistics. Повтор остановлен.');
      if(snapshot.createUncertain && !existing && !snapshot.orderId){await change(id,version,job=>{job.status='uncertain';job.message='Результат предыдущего импорта неизвестен. Автоматический повтор остановлен; проверьте Logistics.';});return;}
      if(snapshot.cancel){
        await deleteLinkedOrder(snapshot,existing,orders);
        await profiles(snapshot,[],units);
        await change(id,version,job=>{job.status='cancelled';job.message='Отмена передана в Wialon.';job.code='';});return;
      }
      if(!snapshot.payload)return;
      // Busy data comes from a fresh read, including orders created outside this app.
      await pull();state=await store.read();booking=state.bookings.find(b=>b.id===id);
      const suitable=candidates(booking,state),selected=booking.masterId?suitable.filter(m=>m.id===booking.masterId):suitable;
      const unitIds=mappedUnits(selected,state);
      if(!await change(id,version,job=>{job.touchedUnitIds=[...new Set([...(job.touchedUnitIds || []),...unitIds])];}))return;
      await profiles({...snapshot,touchedUnitIds:[...(snapshot.touchedUnitIds || []),...unitIds]},unitIds,units);
      if(existing && contentMatches(existing,snapshot.payload)){
        const assigned=booking.masterId && routeMatches(existing,unitIds[0],booking);
        if(assigned || (!booking.masterId && snapshot.exportedSignature===snapshot.signature && !hasRoute(existing))){
          await change(id,version,job=>{
            job.status='sent';job.routeUncertain=false;job.createUncertain=false;job.code='';job.exportedSignature=job.signature;
            job.message=assigned?'Назначенный маршрут Wialon подтверждён.':'Заявка передана в Wialon.';
          });return;
        }
      }
      if(hasRoute(existing) || Number(existing?.s)>1 || (Number(existing?.u)>0 && (!booking.masterId || Number(existing.u)!==Number(unitIds[0]))))throw new WialonError('WIALON_ORDER_IN_ROUTE','Заявка уже в маршруте Logistics. Измените маршрут вручную; принудительная перезапись отключена.');
      if(snapshot.routeUncertain)throw new WialonError('WIALON_ROUTE_UNCERTAIN','Проверьте назначение в Logistics. Повтор остановлен.');
      const claimed=await change(id,version,job=>{if(!existing && job.createUncertain)return false;job.status='sending';job.message='Отправка в Wialon…';if(!existing)job.createUncertain=true;});
      if(!claimed)return;
      if(booking.masterId){await createAssignedRoute(snapshot,booking,existing,Number(unitIds[0]));return;}
      if(existing)await client.call('order/update',{...snapshot.payload,id:Number(existing.id),uid:existing.uid,p:{...existing.p,...snapshot.payload.p},callMode:'update'});
      else await client.importOrder(config.resourceId,snapshot.payload);
      let readback;
      for(const delay of [0,350,900]){
        if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
        readback=(await client.orders(config.resourceId)).filter(o=>o.p?.cid===snapshot.label);
        if(readback.length>1)throw new WialonError('WIALON_DUPLICATE','Несколько заявок с одной меткой. Проверьте Logistics.');
        const order=readback[0];
        if(!order?.id || !order.uid)continue;
        if(existing && (String(order.id)!==String(existing.id) || String(order.uid)!==String(existing.uid)))
          throw new WialonError('WIALON_IDENTITY_CHANGED','Идентификаторы заявки Wialon изменились. Проверьте связь вручную.');
        if(contentMatches(order,snapshot.payload))break;
      }
      const confirmed=readback[0];
      if(!confirmed?.id || !confirmed.uid)throw new WialonError('WIALON_IMPORT_UNCERTAIN','Wialon пока не вернул подтверждение заявки. Проверка продолжится автоматически.');
      if(!contentMatches(confirmed,snapshot.payload)){
        const fields=orderDifferences(confirmed,snapshot.payload).filter(key=>key!=='x' && key!=='y');
        throw new WialonError('WIALON_IMPORT_UNCERTAIN','Заявка №'+Number(confirmed.id)+' найдена. Отличаются поля: '+differenceLabels(fields)+'.');
      }
      await change(id,version,job=>{job.status='sent';job.createUncertain=false;job.orderId=String(readback[0].id);job.orderUid=String(readback[0].uid);job.exportedSignature=job.signature;job.message='Заявка передана в Wialon. Выберите объекты и сохраните маршрут в Logistics.';job.code='';});
      await pull();
    }catch(error){
      const failure=safeError(error);
      if(['WIALON_NO_CANDIDATES','WIALON_MAPPING_REQUIRED','WIALON_MAPPING_AMBIGUOUS'].includes(failure.code))await profiles(snapshot,[],units).catch(()=>{});
      await change(id,version,job=>{Object.assign(job,failure);job.status=job.status==='sending'?'uncertain':'blocked';}).catch(()=>{});
    }
  }
  async function flush(onlyId){
    if(!enabled || stopped)return;
    if(exporting)return exporting;
    exporting=(async()=>{
      configured();
      let saved=await store.read();
      if(saved.wialonSelectionPolicy!=='funnels-v1'){
        await store.transaction(async(state,persist)=>{
          if(state.wialonSelectionPolicy==='funnels-v1')return;
          state.wialonSelectionPolicy='funnels-v1';invalidate(state);await persist(state);
        });
        saved=await store.read();
      }
      const jobs=saved.wialonJobs || [];
      const pending=jobs.filter(j=>(!onlyId || j.id===onlyId) && ['queued','sending','uncertain'].includes(j.status));
      if(!pending.length)return;
      const units=await client.units();
      for(const job of pending)await exportOne(job,units);
    })().catch(error=>{health={ok:false,...safeError(error)};}).finally(()=>{exporting=null;});
    return exporting;
  }
  function kick(){if(enabled && !stopped)void flush();}
  function invalidate(state){
    if(!enabled)return;
    for(const job of state.wialonJobs || [])if((job.status==='sent' || job.status==='blocked' && job.code==='WIALON_NO_CANDIDATES') && !job.cancel && !job.hadRoute){
      job.version++;job.status='queued';job.message='Обновляем доступных мастеров Wialon.';
      const booking=state.bookings.find(b=>b.id===job.id);if(booking)show(booking,job);
    }
  }
  async function tick(){
    if(stopped)return;
    try{configured();const changed=await client.events(config.resourceId);if(changed || Date.now()-lastRead>10_000)await pull();}
    catch(error){try{await pull();}catch{health={ok:false,...safeError(error)};}}
    kick();
    if(!stopped){timer=setTimeout(tick,2000);timer.unref?.();}
  }
  async function availability(){
    await pull();const state=await store.read();
    return {enabled,health,revision:state.revision,assignments:enabled?state.bookings.map(b=>({id:b.id,awaitingExport:Boolean(b.awaitingExport),removalPending:Boolean(b.removedMasters?.length && b.syncState!=='pending'),removalWarning:b.removalWarning,crmAssignmentPending:Boolean(b.crmAssignmentPending),masterId:b.masterId,masterIds:b.masterIds,actualStart:b.actualStart,manualAssignment:b.manualAssignment,assignmentSource:b.assignmentSource,status:b.status,wialon:b.wialon})):[],reservations:enabled?[...(state.reservations || []),...state.bookings.filter(b=>b.status!=='cancelled' && b.masterIds?.length).map(b=>({id:'app-'+b.id,bookingId:b.id,masterIds:b.masterIds,date:b.date,actualStart:b.actualStart,duration:b.duration,status:'planned'}))]:[]};
  }
  async function listUnits(){configured();return (await client.units()).map(u=>({id:String(u.id),name:String(u.nm || '')}));}
  async function retry(id){
    await store.transaction(async(state,persist)=>{
      const job=state.wialonJobs?.find(j=>j.id===id),booking=state.bookings.find(b=>b.id===id);
      if(!job || !booking)throw new WialonError('WIALON_JOB_NOT_FOUND','Отправка Wialon не найдена.');
      if(!['blocked','conflict'].includes(job.status))throw new WialonError('WIALON_RETRY_DENIED','Повтор недоступен. Неопределённый импорт сначала проверяется чтением Wialon.');
      if(!job.payload && !job.cancel)throw new WialonError('WIALON_PAYLOAD_REQUIRED','Загрузите сделку и сохраните выезд повторно после исправления данных.');
      job.status='queued';job.code='';job.message='Повторная проверка поставлена в очередь.';show(booking,job);await persist(state);
    });kick();return {queued:true};
  }
  if(enabled && autoStart){timer=setTimeout(tick,0);timer.unref?.();}
  return {enabled,capture,retire,invalidate,kick,pull,refreshState,flush,availability,listUnits,retry,status:()=>({enabled,...health,logisticsUrl:config.importUrl?new URL(config.importUrl).origin:''}),stop(){stopped=true;clearTimeout(timer);}};
}
