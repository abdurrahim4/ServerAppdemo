import crypto from 'node:crypto';
import {v2db,storageMode} from '../repositories/jsonStore.js';
import {validateSubscription} from './adminPush.js';
let sender, running=false;
const fail=(status,message)=>Object.assign(new Error(message),{status});
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const subscriptions=async()=>(await v2db()).collection('customer-web-push');
export function customerPushConfig(){return {enabled:!!sender,publicKey:sender?process.env.WEB_PUSH_PUBLIC_KEY:null};}
export async function initCustomerPush(){
 if(storageMode()!=='mongodb-v2'||!process.env.WEB_PUSH_PUBLIC_KEY||!process.env.WEB_PUSH_PRIVATE_KEY||!process.env.WEB_PUSH_SUBJECT)return;
 try{const {default:push}=await import('web-push');push.setVapidDetails(process.env.WEB_PUSH_SUBJECT,process.env.WEB_PUSH_PUBLIC_KEY,process.env.WEB_PUSH_PRIVATE_KEY);const c=await subscriptions();await c.createIndex({endpointHash:1},{unique:true});await (await v2db()).collection('announcements').createIndex({'customerPush.state':1,'customerPush.leaseUntil':1,createdAt:1});sender=push;setInterval(()=>void drainCustomerPush(),15000).unref();void drainCustomerPush();}catch{console.error('Customer push initialization failed');}
}
export async function registerCustomerPush(body){if(!sender)throw fail(503,'Customer push unavailable');const subscription=validateSubscription(body);const token=body?.token;if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw fail(400,'Invalid subscription token');const c=await subscriptions();await c.updateOne({endpointHash:hash(subscription.endpoint)},{$set:{subscription,tokenHash:hash(token),updatedAt:new Date()},$setOnInsert:{createdAt:new Date()}},{upsert:true});return {registered:true};}
export async function unregisterCustomerPush(body){if(typeof body?.endpoint!=='string'||body.endpoint.length>2048||typeof body?.token!=='string'||!/^[a-f0-9]{64}$/.test(body.token))throw fail(400,'Invalid subscription');await (await subscriptions()).deleteOne({endpointHash:hash(body.endpoint),tokenHash:hash(body.token)});return {unregistered:true};}
// Durable cursor, bounded work per tick; a lease prevents overlapping workers.
export async function drainCustomerPush(){if(!sender||running)return;running=true;try{
 const db=await v2db(),jobs=db.collection('announcements'),c=await subscriptions();const now=new Date(),lease=crypto.randomUUID();
 const job=await jobs.findOneAndUpdate({active:true,'customerPush.state':'pending','customerPush.leaseUntil':{$lte:now}},{$set:{'customerPush.leaseUntil':new Date(+now+120000),'customerPush.lease':lease}},{sort:{createdAt:1},returnDocument:'after'});if(!job)return;
 const guard={_id:job._id,'customerPush.lease':lease};
 if(Date.now()-Date.parse(job.createdAt)>86400000){await jobs.updateOne(guard,{$set:{'customerPush.state':'expired'}});return;}
 const filter={createdAt:{$lte:new Date(job.createdAt)}};if(job.customerPush.cursor)filter._id={$gt:job.customerPush.cursor};
 const rows=await c.find(filter).sort({_id:1}).limit(50).toArray();
 const payload=JSON.stringify({id:job.id,title:job.title,body:Array.from(job.message).slice(0,350).join('')});
 for(let i=0;i<rows.length;i+=5){if(!await jobs.findOne({...guard,active:true},{projection:{_id:1}}))return;let accepted=0,failed=0;await Promise.allSettled(rows.slice(i,i+5).map(async row=>{try{await sender.sendNotification(row.subscription,payload,{TTL:3600,urgency:'normal',timeout:5000});accepted++;}catch(e){failed++;if([404,410].includes(e.statusCode))await c.deleteOne({_id:row._id,updatedAt:row.updatedAt});else console.warn('Customer push delivery failed',e.statusCode||'network');}}));await jobs.updateOne(guard,{$set:{'customerPush.cursor':rows[Math.min(i+4,rows.length-1)]._id},$inc:{'customerPush.accepted':accepted,'customerPush.failed':failed}});}
 await jobs.updateOne(guard,{$set:{'customerPush.state':rows.length<50?'done':'pending','customerPush.leaseUntil':new Date(0)}});
 }catch{console.error('Customer push worker failed');}finally{running=false;}}
