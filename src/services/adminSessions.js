import crypto from 'node:crypto';
import {v2db} from '../repositories/jsonStore.js';
const col=async()=> (await v2db()).collection('admin_sessions');
export const allowedOrigins=()=>new Set((process.env.ADMIN_ORIGINS||'https://admin.deltakebab.com,https://deltakebab.com,https://www.deltakebab.com').split(',').map(x=>x.trim()).filter(Boolean));
export const trustedOrigin=o=>allowedOrigins().has(o);
export const cookieName='dk_admin_session';
export const cookieOptions=req=>({httpOnly:true,secure:process.env.NODE_ENV==='production'||req.secure,sameSite:'strict',path:'/'});
export function cookieToken(header=''){return header.split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1);}
export async function initAdminSessions(){const c=await col();await c.createIndex({id:1},{unique:true});await c.createIndex({userId:1,createdAt:-1});await c.createIndex({purgeAt:1},{expireAfterSeconds:0});}
export async function createSession(user,req,kind){const now=new Date(),expiresAt=new Date(+now+30*86400000);const row={id:crypto.randomUUID(),userId:user.id,kind,version:user.sessionVersion??0,createdAt:now,lastActiveAt:now,expiresAt,purgeAt:new Date(+expiresAt+30*86400000),revokedAt:null,agent:String(req.headers['user-agent']||'Unknown').slice(0,300),ip:String(req.ip||'').slice(0,80)};await (await col()).insertOne(row);return row;}
export async function sessionValid(payload,user,kind,touch=false){if(!user?.active||payload.role==='customer'||(payload.sv??0)!==(user.sessionVersion??0))return false;if(!payload.sid)return user.role!=='super_admin'&&kind==='native';const c=await col();const q={id:payload.sid,userId:user.id,kind,version:user.sessionVersion??0,revokedAt:null,expiresAt:{$gt:new Date()}};const row=await c.findOne(q,{projection:{lastActiveAt:1}});if(!row)return false;if(touch&&Date.now()-new Date(row.lastActiveAt)>300000)await c.updateOne({...q,lastActiveAt:{$lt:new Date(Date.now()-300000)}},{$set:{lastActiveAt:new Date()}});return true;}
export async function sessionsFor(user,offset=0){return (await col()).find({userId:user.sub},{projection:{_id:0,userId:0,purgeAt:0}}).sort({createdAt:-1,id:-1}).skip(offset).limit(101).toArray();}
export async function revokeSessions(user,id,others=false){const q={userId:user.sub,revokedAt:null,...(others?{id:{$ne:user.sid}}:{id})};return (await col()).updateMany(q,{$set:{revokedAt:new Date()}});}
export async function activePushSessions(rows){const ids=rows.map(r=>r.sessionId).filter(Boolean);if(!ids.length)return new Set();const found=await (await col()).find({id:{$in:ids},revokedAt:null,expiresAt:{$gt:new Date()}},{projection:{id:1}}).toArray();return new Set(found.map(x=>x.id));}
