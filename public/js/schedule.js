import {workingHours,shiftFor,validDate,minutes,addDays} from './planner.js';

export function setupSchedule({state,canManage,saveCalendar,routeOptions,notify,escape,dateLabel}){
 const $=s=>document.querySelector(s);
 let month=$('#sheet-date').value.slice(0,7),selected=new Set(),anchor='',dragging=false,base=new Set();
 const master=()=>state().masters.find(m=>!m.deletedAt && m.id===$('#schedule-master').value) || state().masters.find(m=>!m.deletedAt);
 let toggling=false;
 function makeWorking(){return selected.size>0 && [...selected].every(date=>!shiftFor(master(),date));}
 function selection(){
  document.querySelectorAll('#month-grid [data-date]').forEach(b=>{b.classList.toggle('selected',selected.has(b.dataset.date));b.setAttribute('aria-pressed',String(selected.has(b.dataset.date)));});
  $('#selected-dates').textContent=selected.size?'Выбрано дней: '+selected.size+'. Можно выделять диапазон мышкой, Ctrl — добавить диапазон.':'Выделите дни мышкой. Ctrl — добавить диапазон.';
  const toggle=$('#toggle-day-mode'),work=makeWorking();
  toggle.textContent=work?'🚗 Рабочий':'☕ Выходной';toggle.dataset.working=String(work);
  toggle.title=work?'Сделать выбранные дни рабочими':'Сделать выбранные дни выходными';
  toggle.disabled=toggling || !selected.size || !master()?.active || !canManage();
  for(const id of ['edit-day-hours','edit-day-routes'])$('#'+id).disabled=!selected.size || !master() || !canManage();
 }
 function renderMonth(){
  const m=master();$('#month-title').textContent=new Intl.DateTimeFormat('ru-BY',{month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(month+'-01T12:00:00Z'));
  if(!m){$('#month-grid').innerHTML='<p>Сначала добавьте мастера.</p>';selection();return;}
  const offset=(new Date(month+'-01T12:00:00Z').getUTCDay()+6)%7,days=new Date(Number(month.slice(0,4)),Number(month.slice(5)),0).getDate();
  $('#month-grid').innerHTML='<span></span>'.repeat(offset)+Array.from({length:days},(_,i)=>{
   const date=month+'-'+String(i+1).padStart(2,'0'),shift=shiftFor(m,date),routes=(m.routeOverrides?.[date] || []).map(id=>routeOptions().find(r=>r.id===id)?.label || id);
   return '<button type="button" class="month-day '+(shift?'':'off')+'" data-date="'+date+'" aria-label="'+escape(dateLabel(date)+', '+(shift?shift.start+'–'+shift.end:'выходной'))+'"><strong>'+(i+1)+'</strong><span>'+(shift?'🚗 '+shift.start+'–'+shift.end:'☕ Выходной')+'</span>'+(routes.length?'<span class="day-route-label">'+escape(routes.join(', '))+'</span>':'')+'</button>';
  }).join('');selection();
 }
 function render(){
  const m=master(),form=$('#pattern-form');form.querySelectorAll('input,select,button').forEach(el=>el.disabled=!m || !canManage());
  const rule=m?.scheduleRules?.at(-1);
  form.elements.startDate.value=rule?.startDate || $('#sheet-date').value;
  form.elements.mode.value=rule?.mode || '5/2';form.elements.start.value=rule?.start || '09:00';form.elements.end.value=rule?.end || '18:00';renderMonth();
 }
 $('#schedule-master').addEventListener('change',()=>{selected.clear();render();});
 $('#month-prev').addEventListener('click',()=>move(-1));$('#month-next').addEventListener('click',()=>move(1));
 function move(n){const date=new Date(month+'-15T12:00:00Z');date.setUTCMonth(date.getUTCMonth()+n);month=date.toISOString().slice(0,7);renderMonth();}
 $('#clear-date-selection').addEventListener('click',()=>{selected.clear();selection();});
 $('#month-grid').addEventListener('pointerdown',event=>{
  const day=event.target.closest('[data-date]');if(!day || event.button!==0 || !canManage())return;
  event.preventDefault();anchor=day.dataset.date;dragging=true;base=new Set(event.ctrlKey||event.metaKey?selected:[]);selected=new Set([...base,anchor]);selection();
 });
 $('#month-grid').addEventListener('pointerover',event=>{
  const day=event.target.closest('[data-date]');if(!dragging || !day)return;
  const end=day.dataset.date,[from,to]=[anchor,end].sort();selected=new Set(base);
  for(let date=from;date<=to;date=addDays(date,1))selected.add(date);selection();
 });
 document.addEventListener('pointerup',()=>dragging=false);document.addEventListener('pointercancel',()=>dragging=false);
 $('#month-grid').addEventListener('click',event=>{const day=event.target.closest('[data-date]');if(event.detail===0 && day && canManage()){const date=day.dataset.date;selected.has(date)?selected.delete(date):selected.add(date);selection();}});
 $('#pattern-form').addEventListener('submit',async event=>{
  event.preventDefault();const m=master();if(!m || !canManage())return;
  const data=Object.fromEntries(new FormData(event.currentTarget));
  if(!validDate(data.startDate) || !Number.isFinite(minutes(data.start)) || !(minutes(data.end)>minutes(data.start))){notify('Проверьте дату активации и рабочее время.',true);return;}
  await saveCalendar(m.id,{kind:'pattern',rule:data},next=>{const employee=next.masters.find(row=>row.id===m.id);employee.scheduleRules=[...(employee.scheduleRules || []).filter(r=>r.startDate<data.startDate),data].sort((a,b)=>a.startDate.localeCompare(b.startDate));},'График сохранен. Режим '+data.mode+' установлен с '+dateLabel(data.startDate));
 });
 function open(id){if(!selected.size || !master() || !canManage())return;document.querySelectorAll('#'+id+' .selected-days-label').forEach(el=>el.textContent=[...selected].sort().map(dateLabel).join(', '));$('#'+id).showModal();}
 $('#edit-day-hours').addEventListener('click',()=>{const shift=workingHours(master(),[...selected].sort()[0]);$('#day-hours-form').elements.start.value=shift?.start || '09:00';$('#day-hours-form').elements.end.value=shift?.end || '18:00';open('day-hours-dialog');});
 async function saveHours(shift){
  const id=master()?.id,dates=[...selected];if(!id || !dates.length || !canManage())return;
  if(await saveCalendar(id,{kind:'hours',dates,shift},next=>{const m=next.masters.find(m=>m.id===id);m.exceptions ||= {};for(const date of dates)m.exceptions[date]=shift;},'График сохранен для выбранных дней.'))$('#day-hours-dialog').close();
 }
 $('#toggle-day-mode').addEventListener('click',async()=>{
  if(toggling || !master()?.active || !selected.size || !canManage())return;
  const id=master().id,dates=[...selected],work=makeWorking();
  toggling=true;selection();
  try{
   await saveCalendar(id,work?{kind:'working',dates}:{kind:'hours',dates,shift:null},next=>{
    const m=next.masters.find(row=>row.id===id);m.exceptions ||= {};
    for(const date of dates)m.exceptions[date]=work?workingHours(m,date):null;
   },work?'График сохранён. Выбранные дни рабочие.':'График сохранён. Выбранные дни выходные.');
  }finally{toggling=false;selection();}
 });
 $('#day-hours-form').addEventListener('submit',async event=>{event.preventDefault();const values=Object.fromEntries(new FormData(event.currentTarget)),data={start:values.start,end:values.end};if(!(minutes(data.end)>minutes(data.start))){notify('Окончание работы должно быть позже начала.',true);return;}await saveHours(data);});
 $('#edit-day-routes').addEventListener('click',()=>{
  const m=master();if(!m)return;
  $('#day-routes-options').innerHTML=routeOptions().map(r=>{const count=[...selected].filter(date=>m.routeOverrides?.[date]?.includes(r.id)).length;return '<label class="check"><input type="checkbox" name="routes" value="'+escape(r.id)+'" '+(count===selected.size?'checked':'')+' data-mixed="'+(count>0 && count<selected.size)+'">'+escape(r.label)+'</label>';}).join('');
  document.querySelectorAll('#day-routes-options input').forEach(el=>el.indeterminate=el.dataset.mixed==='true');open('day-routes-dialog');
 });
 $('#day-routes-form').addEventListener('submit',async event=>{
  event.preventDefault();const id=master()?.id,dates=[...selected],routes=new FormData(event.currentTarget).getAll('routes');if(!id || !dates.length || !canManage())return;
  if(await saveCalendar(id,{kind:'routes',dates,routes},next=>{const m=next.masters.find(m=>m.id===id);m.routeOverrides ||= {};for(const date of dates)m.routeOverrides[date]=[...routes];},'Маршруты сохранены для выбранных дней.'))$('#day-routes-dialog').close();
 });
 return {render,setDate(date){month=date.slice(0,7);selected.clear();},refresh:renderMonth};
}
