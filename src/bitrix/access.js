import { AppError } from './errors.js';

export const SECTIONS=['sheet','booking','masters','schedule','warehouse'];
const DEFAULT_MASTER_SECTIONS=['sheet','booking','schedule','masters'];
export const MASTER_SECTIONS=[...DEFAULT_MASTER_SECTIONS,'warehouse'];
const linkedMasters=state=>(state.masters || []).filter(master=>!master.deletedAt && master.source!=='manual' && master.bitrixUserId);
export function accessRows(state){
  const rows=new Map(linkedMasters(state).map(master=>[master.bitrixUserId,{userId:master.bitrixUserId,name:master.name,role:'master',sections:[...DEFAULT_MASTER_SECTIONS]}]));
  for(const entry of state.access || []){
    if(entry.role==='none'){rows.delete(entry.userId);continue;}
    const sections=entry.role==='admin'?[...MASTER_SECTIONS]:MASTER_SECTIONS.filter(id=>entry.sections?.includes(id));
    rows.set(entry.userId,{...entry,name:rows.get(entry.userId)?.name || entry.name,sections});
  }
  return [...rows.values()].sort((a,b)=>(a.name || a.userId).localeCompare(b.name || b.userId,'ru'));
}
// The access form replaces the full list. Omitted linked employees must not
// regain the implicit master role when the list is opened again.
export function replaceAccess(state,entries){
  const granted=new Set(entries.map(row=>row.userId));
  const revoked=new Set(linkedMasters(state).map(master=>master.bitrixUserId).filter(id=>!granted.has(id)));
  state.access=[...entries,...[...revoked].map(userId=>({userId,role:'none',sections:[]}))];
}
export function accessFor(context,state){
  if(context.isAdmin)return {role:'admin',sections:[...SECTIONS],portalAdmin:true};
  const entry=(state.access || []).find(row=>row.userId===context.id);
  if(entry?.role==='admin')return {role:'admin',sections:[...SECTIONS],portalAdmin:false};
  if(['master','storekeeper'].includes(entry?.role))return {role:entry.role,sections:MASTER_SECTIONS.filter(section=>entry.sections?.includes(section)),portalAdmin:false};
  if(!entry && linkedMasters(state).some(master=>master.bitrixUserId===context.id))return {role:'master',sections:[...DEFAULT_MASTER_SECTIONS],portalAdmin:false};
  return {role:'none',sections:[],portalAdmin:false};
}
export function requireSection(access,...sections){
  if(!sections.some(section=>access.sections.includes(section)))throw new AppError(403,'SECTION_FORBIDDEN','У вас нет доступа к этому разделу приложения.');
}
export function requireAdmin(access){
  if(access.role!=='admin')throw new AppError(403,'APP_ADMIN_REQUIRED','Настройка доступна администратору приложения.');
}
