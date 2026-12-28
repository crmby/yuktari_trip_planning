import {addDays,minutes,validDate} from './planner.js';

export function timeGroups(rows){
  const groups=['09:00–12:00','12:00–15:00','15:00–20:00','Другое время'].map(label=>({label,rows:[]}));
  const start=b=>minutes(b.windowStart || b.actualStart);
  for(const row of rows){
    const t=start(row);
    groups[t>=540 && t<720?0:t>=720 && t<900?1:t>=900 && t<1200?2:3].rows.push(row);
  }
  for(const group of groups)group.rows.sort((a,b)=>start(a)-start(b) || minutes(a.actualStart)-minutes(b.actualStart));
  return groups.filter((group,i)=>i<3 || group.rows.length);
}

export const selectedValues=select=>Array.from(select.selectedOptions,o=>o.value).filter(Boolean);
export function matchesFilter(values,value){
  return !values.length || values.some(v=>Array.isArray(value)?value.includes(v):v===String(value));
}

export function setupFilters(){
  const controls=new Map();
  for(const select of document.querySelectorAll('.filters select, .warehouse-period select')){
    const label=select.parentElement;
    const caption=label.firstChild.textContent.trim();
    const wrapper=document.createElement('div');
    const details=document.createElement('details');
    details.className='sheet-picker';
    const summary=document.createElement('summary'),menu=document.createElement('div');
    menu.className='sheet-options';
    details.append(summary,menu);
    label.replaceWith(wrapper);
    wrapper.className='sheet-field';
    select.multiple=true;select.hidden=true;select.selectedIndex=-1;
    wrapper.append(caption,select,details);
    function sync(){
      const chosen=selectedValues(select);
      const labels=Array.from(select.selectedOptions).filter(o=>o.value).map(o=>o.textContent);
      summary.textContent=labels.length>1?'Выбрано · '+labels.length:labels[0] || select.options[0]?.textContent || 'Все';
      summary.title=labels.join(', ') || summary.textContent;
      summary.setAttribute('aria-label',caption+' — '+summary.title);
      for(const input of menu.querySelectorAll('input'))input.checked=input.value?chosen.includes(input.value):!chosen.length;
    }
    function rebuild(){
      menu.replaceChildren();
      for(const option of select.options){
        const row=document.createElement('label'),input=document.createElement('input');
        input.type='checkbox';input.value=option.value;row.className='check';
        row.append(input,option.textContent);menu.append(row);
        input.addEventListener('change',()=>{
          if(!option.value)select.selectedIndex=-1;
          else option.selected=input.checked;
          select.dispatchEvent(new Event('change'));
        });
      }
      sync();
    }
    select.addEventListener('change',sync);
    details.addEventListener('toggle',()=>{
      if(details.open)menu.style.left=details.getBoundingClientRect().left+menu.offsetWidth>window.innerWidth-10?'auto':'0';
    });
    details.addEventListener('keydown',e=>{if(e.key==='Escape'){details.open=false;summary.focus();}});
    controls.set(select,{details,rebuild});
    rebuild();
  }
  document.addEventListener('click',e=>{
    for(const {details} of controls.values())if(!details.contains(e.target))details.open=false;
  });
  const date=document.getElementById('sheet-date');
  for(const button of document.querySelectorAll('[data-step-day]'))button.addEventListener('click',()=>{
    date.value=addDays(validDate(date.value)?date.value:new Date().toISOString().slice(0,10),Number(button.dataset.stepDay));
    date.dispatchEvent(new Event('change'));
  });
  return select=>controls.get(select)?.rebuild();
}
