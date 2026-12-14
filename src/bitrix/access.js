import { AppError } from './errors.js';

export const SECTIONS=['sheet','booking','masters','schedule'];
export const MASTER_SECTIONS=['sheet','booking','schedule','masters'];
const linkedMasters=state=>(state.masters || []).filter(master=>!master.deletedAt && master.source!=='manual' && master.bitrixUserId);
export function accessRows(state){
  const rows=new Map(linkedMasters(state).map(master=>[master.bitrixUserId,{userId:master.bitrixUserId,name:master.name,role:'master',sections:[...MASTER_SECTIONS]}]));
  for(const entry of state.access || [])rows.set(entry.userId,{...entry,name:rows.get(entry.userId)?.name || entry.name,sections:[...(entry.sections || [])]});
  return [...rows.values()].sort((a,b)=>(a.name || a.userId).localeCompare(b.name || b.userId,'ru'));
}
export function accessFor(context,state){
  if(context.isAdmin)return {role:'admin',sections:[...SECTIONS],portalAdmin:true};
  const entry=(state.access || []).find(row=>row.userId===context.id);
  if(entry?.role==='admin')return {role:'admin',sections:[...SECTIONS],portalAdmin:false};
  if(entry?.role==='master')return {role:'master',sections:MASTER_SECTIONS.filter(section=>entry.sections?.includes(section)),portalAdmin:false};
  if(!entry && linkedMasters(state).some(master=>master.bitrixUserId===context.id))return {role:'master',sections:[...MASTER_SECTIONS],portalAdmin:false};
  return {role:'none',sections:[],portalAdmin:false};
}
export function requireSection(access,...sections){
  if(!sections.some(section=>access.sections.includes(section)))throw new AppError(403,'SECTION_FORBIDDEN','У вас нет доступа к этому разделу приложения.');
}
export function requireAdmin(access){
  if(access.role!=='admin')throw new AppError(403,'APP_ADMIN_REQUIRED','Настройка доступна администратору приложения.');
}
