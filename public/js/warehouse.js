import {matchesFilter,selectedValues} from './sheet.js';
import {FUNNELS,addDays,masterIds,normalizeHouse,validDate} from './planner.js';

export function warehouseEligible(b,from,to){
  return b.date>=from && b.date<=to && b.status!=='cancelled' && !b.awaitingExport
    && (!b.syncState || b.syncState==='synced') && masterIds(b).some(Boolean);
}

// Для выездов до сохранения названий в локальном листе используем соответствие по ID.
const initialFunnelNames={'6':FUNNELS[0],'0':FUNNELS[1],'8':FUNNELS[2],'10':FUNNELS[3]};

export function warehouseRows(bookings,masters,deals,from,to){
  const byId=new Map((deals || []).map(d=>[d.id,d]));
  const names=new Map(masters.map(m=>[m.id,m.deletedAt?'Сотрудник удалён':m.name]));
  return bookings.filter(b=>warehouseEligible(b,from,to)).map(b=>{
    const deal=byId.get(b.dealId) || b;
    const services=deal.products ?? b.services;
    const funnel=String(deal.funnel ?? '');
    const assigned=masterIds(b).map(id=>({id:String(id),name:names.get(id) || 'Сотрудник удалён'}));
    return {
      assigned,funnel,funnelName:deal.funnelName || (deals ? FUNNELS[funnel] : initialFunnelNames[funnel]) || (funnel?'Воронка №'+funnel:''),
      comment:b.comment || '',district:deal.district || '',
      date:b.date,time:b.actualStart || b.windowStart || b.position,
      window:b.windowStart && b.windowEnd ? b.windowStart+'–'+b.windowEnd : '',
      master:assigned.map(m=>m.name).join(', '),
      address:normalizeHouse(deal.address || b.address || ''),apartment:deal.apartment ?? b.apartment,
      services:(services || []).map(({name,quantity=1})=>({name,quantity})),
      productsUnavailable:!services || Boolean(deal.productsUnavailable)
    };
  });
}

export function filterWarehouse(rows,masters,funnels){
  return rows.filter(r=>matchesFilter(masters,r.assigned.map(m=>m.id)) && matchesFilter(funnels,r.funnel));
}

export function setupWarehouse({api,live,state,escape,options}){
  const $=selector=>document.querySelector(selector);
  const from=$('#warehouse-from'),to=$('#warehouse-to'),create=$('#shipment-create');
  const status=$('#warehouse-status'),body=$('#warehouse-body'),preview=$('#shipment-preview');
  const master=$('#warehouse-master'),funnel=$('#warehouse-funnel');
  let version=0,displayed=[],allRows=[],loading=false;
  function choices(select,entries,caption){
    const labels=new Map(entries);
    for(const option of select.selectedOptions){
      if(option.value && !labels.has(option.value))labels.set(option.value,option.text);
    }
    const items=[...labels].filter(([value])=>value).map(([value,label])=>({value,label}));
    options(select,items.sort((a,b)=>a.label.localeCompare(b.label,'ru')),caption);
  }
  function applyFilters(){
    displayed=filterWarehouse(allRows,selectedValues(master),selectedValues(funnel));
    body.innerHTML=displayed.map(render).join('');
    status.textContent=displayed.length?'Назначенных выездов — '+displayed.length:'По выбранным условиям нет назначенных выездов.';
    const incomplete=displayed.some(r=>r.productsUnavailable);
    create.disabled=incomplete || !displayed.some(r=>r.services.length);
    if(incomplete)status.textContent+=' В маршрутном листе пока нет данных о части услуг.';
  }
  master.onchange=funnel.onchange=applyFilters;
  function render(row){
    const services=row.services.map(s=>'<div>'+escape(s.name)+' × '+escape(s.quantity)+'</div>').join('');
    return '<tr><td><strong>'+escape(row.date.split('-').reverse().join('.'))+' · '+escape(row.time)+'</strong>'
      +(row.window?'<div class="muted">Окно '+escape(row.window)+'</div>':'')+'</td><td>'
      +(row.productsUnavailable?'Услуги недоступны':services || 'Нет услуг')+'</td><td>'+escape(row.master)
      +'</td><td>'+escape(row.funnelName || '—')+'</td><td>'+escape(row.address)+(row.apartment?'<div class="muted">Кв. / офис '+escape(row.apartment)+'</div>':'')+(row.district?'<div class="muted">'+escape(row.district)+'</div>':'')
      +'</td><td class="warehouse-comment">'+escape(row.comment || '—')+'</td></tr>';
  }
  async function open(quiet=false){
    const request=++version;
    if(!from.value && !to.value)from.value=to.value=$('#sheet-date').value;
    const start=from.value,end=to.value;
    if(!quiet){
      allRows=displayed=[];
      create.disabled=true;
      body.replaceChildren();
    }
    if(!validDate(start) || !validDate(end) || start>end){
      loading=false;
      status.textContent='Выберите корректный период.';
      return;
    }
    loading=true;
    if(!quiet)status.textContent='Загружаем выезды…';
    const rows=[];
    try{
      if(live()){
        const query=new URLSearchParams({from:start,to:end});
        while(true){
          const page=await api('/warehouse?'+query);
          if(request!==version)return;
          rows.push(...page.rows);
          if(!page.next)break;
          if(!(Number(page.next)>Number(query.get('after'))))throw new Error('Не удалось загрузить весь период. Обновите список.');
          query.set('after',page.next);
        }
      }else{
        const {bookings,masters,deals}=state();
        rows.push(...warehouseRows(bookings,masters,deals,start,end));
      }
      rows.sort((a,b)=>a.date.localeCompare(b.date) || String(a.time).localeCompare(String(b.time)));
      if(!quiet || JSON.stringify(allRows)!==JSON.stringify(rows)){
        allRows=rows;
        choices(master,rows.flatMap(r=>r.assigned.map(m=>[m.id,m.name])),'Все мастера');
        choices(funnel,rows.map(r=>[r.funnel,r.funnelName]),'Все воронки');
        applyFilters();
      }
    }catch(error){
      if(request===version){
        status.textContent=error.message;
        create.disabled=true;
        body.replaceChildren();
        allRows=displayed=[];
      }
    }finally{
      if(request===version)loading=false;
    }
  }
  from.onchange=()=>{if(from.value>to.value)to.value=from.value;open();};
  to.onchange=()=>{if(to.value && to.value<from.value)from.value=to.value;open();};
  for(const button of document.querySelectorAll('[data-warehouse-step]')){
    button.onclick=()=>{
      if(!validDate(from.value) || !validDate(to.value))return;
      const step=Number(button.dataset.warehouseStep);
      from.value=addDays(from.value,step);
      to.value=addDays(to.value,step);
      open();
    };
  }
  $('#warehouse-refresh').onclick=()=>open();
  create.onclick=()=>{
    const items=displayed.map(row=>'<h3>'+escape(row.master)+' · '+escape(row.date.split('-').reverse().join('.'))+' · '+escape(row.time)+'</h3>'
      +'<p>'+escape(row.address)+'</p>'
      +(row.services.map(s=>'<div>'+escape(s.name)+' × '+escape(s.quantity)+'</div>').join('') || 'Нет услуг'));
    $('#shipment-items').innerHTML=items.join('');
    preview.showModal();
  };
  return {open,refresh:()=>{if(!loading)return open(true);}};
}
