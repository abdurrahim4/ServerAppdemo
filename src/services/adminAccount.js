import bcrypt from 'bcryptjs';
import {findRecord,mutate,storageMode,v2db} from '../repositories/jsonStore.js';
const fail=(status,message)=>Object.assign(new Error(message),{status});
export const sessionVersion=u=>u.sessionVersion??0;
export const validSession=(payload,user)=>!!user?.active&&payload.role!=='customer'&&(payload.sv??0)===sessionVersion(user);
export const publicAccount=u=>({id:u.id,email:u.email,role:u.role,branchIds:u.branchIds,displayName:u.displayName||'',imageUrl:u.imageUrl||'',passwordChangedAt:u.passwordChangedAt||null});
export async function updateAccount(user,patch){
 if(storageMode()==='mongodb-v2'){
  return (await v2db()).collection('users').findOneAndUpdate({id:user.id,active:true,role:'super_admin',passwordHash:user.passwordHash},{$set:patch},{returnDocument:'after',projection:{_id:0}});
 }
 return mutate('users',rows=>{const u=rows.find(x=>x.id===user.id&&x.active&&x.role==='super_admin'&&x.passwordHash===user.passwordHash);if(!u)return null;Object.assign(u,patch);return structuredClone(u);});
}
export async function changePassword(id,current,next,version){
 const user=await findRecord('users',{id,active:true,role:'super_admin'});
 if(!user||sessionVersion(user)!==version||!await bcrypt.compare(current,user.passwordHash))throw fail(400,'Current password is incorrect');
 if(Buffer.byteLength(next,'utf8')>72||next.length<12)throw fail(400,'Use at least 12 characters and at most 72 UTF-8 bytes');
 if(await bcrypt.compare(next,user.passwordHash))throw fail(400,'Choose a different password');
 const patch={passwordHash:await bcrypt.hash(next,12),sessionVersion:sessionVersion(user)+1,passwordChangedAt:new Date().toISOString()};
 const updated=await updateAccount(user,patch);if(!updated)throw fail(409,'Account changed; please sign in again');return updated;
}
