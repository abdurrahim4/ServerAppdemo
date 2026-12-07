import {insights,notificationHealth} from './repositories/insights.js';
import {trustedOrigin,cookieName,cookieOptions,createSession,sessionsFor,revokeSessions} from './services/adminSessions.js';
import {publicAccount,updateAccount,changePassword} from './services/adminAccount.js';
import {marketingSchema, marketingVisible} from './services/marketing.js';
import {validatePromotion} from './services/promotions.js';
import {dailySales} from './repositories/dailySales.js';
import {customerPushConfig,registerCustomerPush,unregisterCustomerPush,drainCustomerPush} from './services/customerPush.js';
import {adminPage,adminSummary,reportRows} from './repositories/adminReports.js';
import {adminPushConfig,registerAdminPush,unregisterAdminPush} from './services/adminPush.js';
import {storageMode} from './repositories/jsonStore.js';
import customerAccounts,{resolveCustomerFromBearer} from './customerAccounts.js';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import {z} from 'zod';
import {list,mutate,createBranchAndEmployee,getOrderPage,getTabletOrderPage,findRecord,getDeliverySettings,saveDeliverySettings,getPromotionsForBranch,getDeliveryPromotionsAdmin,createDeliveryPromotion,patchDeliveryPromotion,deleteDeliveryPromotion,getActiveDeliveryBranches,v2db,setBranchDelivery,setAllBranchDelivery} from './repositories/jsonStore.js';
import {auth,access,manager,tokenFor} from './middleware/auth.js';
import {createOrder,changeStatus,OrderError} from './services/orders.js';
import {registerOrderPush,unregisterOrderPush} from './services/orderPush.js';
import {quoteDelivery,verifyDeliveryQuote,trackingToken,verifyTrackingToken,nearestBranches} from './services/delivery.js';
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const fail=(status,message)=>{throw new OrderError(message,status);};
const page=(rows,req)=>{const limit=Math.min(100,Math.max(1,Number(req.query.limit)||20)),offset=Math.max(0,Number(req.query.offset)||0);return {data:rows.slice(offset,offset+limit),pagination:{total:rows.length,limit,offset}};};
const text=z.string().trim().min(1).max(250);
const productSchema=z.object({name:z.record(z.string()).refine(o=>!!o.pl||!!o.en),description:z.record(z.string()).default({}),categoryId:text,price:z.number().finite().min(0).max(100000),available:z.boolean().default(true),imageUrl:z.string().max(2000).default(''),customizationGroupIds:z.array(z.string()).default([]),sortOrder:z.number().int().default(0)});
const groupSchema=z.object({name:text,min:z.number().int().min(0).max(30),max:z.number().int().min(1).max(30),options:z.array(z.object({id:z.string().min(1).max(100),name:text,price:z.number().finite().min(0).max(100000),available:z.boolean().default(true)})).min(1).max(60)}).refine(x=>x.min<=x.max&&x.max<=x.options.length,{message:'Invalid selection limits'});
const vatRate=z.number().finite().min(0).max(100);
const categorySchema=z.object({id:z.string().trim().min(1).max(70).regex(/^[a-z0-9_-]+$/),name:z.object({pl:text,en:z.string().max(250).optional()}),vatRate:vatRate.default(0),sortOrder:z.number().int().default(0)});
const orderSchema=z.object({scheduledAt:z.string().datetime().optional(),branchId:text,orderType:z.enum(['delivery','pickup']).default('delivery'),customer:z.object({name:text,phone:text,address:z.string().max(500).default(''),email:z.string().trim().email().max(254).optional(),username:z.string().trim().max(100).optional(),mailingAddress:z.string().trim().max(500).optional()}),deliveryInstructions:z.string().trim().max(1000).optional(),items:z.array(z.object({productId:text,size:z.enum(['small','medium','large']).optional(),quantity:z.number().int().min(1).max(30),selections:z.record(z.array(z.string())).optional(),instructions:z.string().max(500).optional()})).min(1).max(40),paymentMethod:z.enum(['cash_on_delivery','card_on_delivery']),idempotencyKey:z.string().min(8).max(120).optional(),giftPromotionId:text.optional(),redeemReward:z.boolean().optional(),redeemRewardCount:z.number().int().min(1).max(100).optional(),deliveryQuoteToken:z.string().min(12).optional()});
const settingsSchema=z.object({available:z.boolean().optional(),hours:z.object({open:z.string().regex(/^\d\d:\d\d$/),close:z.string().regex(/^\d\d:\d\d$/)}).optional(),phone:z.string().max(40).optional()});
async function validateProductGroups(ids,branchId){if(new Set(ids).size!==ids.length)fail(400,'Duplicate customization group');const groups=await list('customization-groups');for(const id of ids){if(!groups.some(g=>g.id===id&&(g.global===true||g.branchId===branchId)))fail(400,'Invalid customization group for branch');}}
export function createApp(io){
 const app=express();
    app.set('trust proxy', 'loopback');

 app.disable('x-powered-by');app.use(helmet());
 app.use(cors((req,cb)=>cb(null,trustedOrigin(req.headers.origin)?{origin:req.headers.origin,credentials:true}:{origin:'*'})));
 app.use('/api/v1/auth',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
 // Parse JSON request bodies for login, checkout and management routes.
 app.use(express.json({ limit: '100kb' }));
 app.use('/api',rateLimit({windowMs:60000,limit:240,standardHeaders:'draft-7',legacyHeaders:false}));
 app.use('/api/v1/customer',customerAccounts);
 app.get('/health',(_q,r)=>r.json({status:'ok',storage:storageMode()}));
 app.post(['/api/v1/auth/login','/api/v1/auth/web-login'],rateLimit({windowMs:60000,limit:10}),wrap(async(req,res)=>{
  const web=req.path.endsWith('/web-login');
  if(web&&process.env.NODE_ENV==='production'&&!req.secure)fail(403,'HTTPS required');
  if(web&&(!trustedOrigin(req.headers.origin)||req.headers['x-dk-admin']!=='1'))fail(403,'Untrusted origin');
  if(!web&&req.headers.origin)fail(403,'Use browser sign-in');
  const {email,password}=z.object({email:z.string().min(1),password:z.string().min(1)}).parse(req.body);
  const users=await list('users');const user=users.find(u=>(u.email?.toLowerCase()===email.toLowerCase()||u.username?.toLowerCase()===email.toLowerCase())&&u.active);
  if(!user||!await bcrypt.compare(password,user.passwordHash))fail(401,'Invalid credentials');
  const session=await createSession(user,req,web?'web':'native');const token=tokenFor(user,session);
  if(web){res.cookie(cookieName,token,{...cookieOptions(req),maxAge:30*86400000});return res.json({data:{user:publicAccount(user)}});}
  res.json({data:{token,user:publicAccount(user)}});
 }));
 app.get('/api/v1/auth/me',auth,wrap(async(req,res)=>{const user=await findRecord('users',{id:req.user.sub,active:true});if(!user)fail(401,'Account disabled');res.json({data:publicAccount(user)});}));
 app.get('/api/v1/restaurants',wrap(async(req,res)=>{let rows=(await list('branches')).filter(b=>!b.deletedAt);if(req.query.city)rows=rows.filter(b=>b.city.toLowerCase().includes(String(req.query.city).toLowerCase()));if(req.query.search)rows=rows.filter(b=>(b.name+' '+b.city).toLowerCase().includes(String(req.query.search).toLowerCase()));if(req.query.available!==undefined)rows=rows.filter(b=>b.available===(req.query.available==='true'));res.json(page(rows,req));}));
 app.get('/api/v1/restaurants/:id',wrap(async(req,res)=>{res.set('Cache-Control','no-store');const b=await findRecord('branches',{id:req.params.id});if(!b||b.deletedAt)fail(404,'Branch not found');res.json({data:b});}));
 app.get('/api/v1/restaurants/:id/products',wrap(async(req,res)=>{res.set('Cache-Control','no-store');const include=req.query.includeUnavailable==='1';const filter={branchId:req.params.id,archived:{$ne:true},...(include?{}:{available:true})};if(req.query.category)filter.categoryId=String(req.query.category);if(storageMode()==='mongodb-v2'&&!req.query.search){const col=(await v2db()).collection('products');const limit=Math.min(100,Math.max(1,Math.floor(Number(req.query.limit)||20))),offset=Math.min(1000000,Math.max(0,Math.floor(Number(req.query.offset)||0)));const [data,total]=await Promise.all([col.find(filter,{projection:{_id:0}}).sort({sortOrder:1,_id:1}).skip(offset).limit(limit).toArray(),col.countDocuments(filter)]);return res.json({data,pagination:{total,limit,offset}});}let rows=(await list('products')).filter(p=>p.branchId===req.params.id&&!p.archived&&(include||p.available));if(req.query.category)rows=rows.filter(p=>p.categoryId===req.query.category);if(req.query.search)rows=rows.filter(p=>Object.values(p.name).join(' ').toLowerCase().includes(String(req.query.search).toLowerCase()));res.json(page(rows.sort((a,b)=>(Number(a.sortOrder)||0)-(Number(b.sortOrder)||0)),req));}));
 app.get('/api/v1/restaurants/:id/products/:productId',wrap(async(req,res)=>{const p=(await list('products')).find(p=>p.id===req.params.productId&&p.branchId===req.params.id&&!p.archived&&p.available);if(!p)fail(404,'Product not found');const groups=(await list('customization-groups')).filter(g=>p.customizationGroupIds.includes(g.id));res.json({data:{...p,customizationGroups:groups}});}));
 app.get('/api/v1/restaurants/:id/categories',wrap(async(req,res)=>{const products=(await list('products')).filter(p=>p.branchId===req.params.id&&!p.archived);const ids=new Set(products.map(p=>p.categoryId));res.json({data:(await list('categories')).filter(c=>ids.has(c.id))});}));
 app.get('/api/v1/restaurants/:id/customizations',wrap(async(req,res)=>res.json({data:(await list('customization-groups')).filter(g=>g.branchId===req.params.id||!g.branchId)})));
 const onlySuper=(req,res,next)=>req.user?.role==='super_admin'?next():res.status(403).json({error:{code:'FORBIDDEN',message:'Super Admin required'}});
 app.get('/api/v1/auth/sessions',auth,onlySuper,wrap(async(req,res)=>res.json({data:(await sessionsFor(req.user,Math.min(100000,Math.max(0,Math.floor(Number(req.query.offset)||0))))).map(r=>({...r,current:r.id===req.user.sid,active:!r.revokedAt&&new Date(r.expiresAt)>new Date()&&r.version===(req.user.sv??0)}))})));
 app.post('/api/v1/auth/sessions/revoke',auth,onlySuper,wrap(async(req,res)=>{const b=z.object({id:z.string().uuid().optional(),others:z.boolean().optional()}).strict().parse(req.body);if(!b.others&&(!b.id||b.id===req.user.sid))fail(400,'Choose another session');await revokeSessions(req.user,b.id,b.others===true);if(b.others)io?.in(`account:${req.user.sub}`).except(`session:${req.user.sid}`).disconnectSockets(true);else io?.in(`session:${b.id}`).disconnectSockets(true);res.json({data:{revoked:true}});}));
 app.post('/api/v1/auth/logout',auth,wrap(async(req,res)=>{if(req.user.sid){await revokeSessions(req.user,req.user.sid);io?.in(`session:${req.user.sid}`).disconnectSockets(true);}res.clearCookie(cookieName,cookieOptions(req));res.json({data:{loggedOut:true}});}));
 app.patch('/api/v1/auth/profile',auth,onlySuper,wrap(async(req,res)=>{
  const patch=z.object({displayName:z.string().trim().min(1).max(80),imageUrl:z.string().trim().max(2000).refine(v=>{if(!v)return true;try{const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}},'Use an HTTPS image URL')}).strict().parse(req.body);
  const user=await findRecord('users',{id:req.user.sub,active:true,role:'super_admin'});if(!user||(user.sessionVersion??0)!==(req.user.sv??0))fail(401,'Please sign in again');const updated=await updateAccount(user,patch);if(!updated)fail(409,'Account changed; please sign in again');res.json({data:publicAccount(updated)});
 }));
 app.post('/api/v1/auth/password',auth,onlySuper,rateLimit({windowMs:15*60000,limit:5,keyGenerator:req=>req.user.sub}),wrap(async(req,res)=>{
  const body=z.object({currentPassword:z.string().min(1).max(1024),newPassword:z.string().min(12).max(72),confirmPassword:z.string().min(12).max(72)}).strict().parse(req.body);
  if(body.newPassword!==body.confirmPassword)fail(400,'Passwords do not match');
  const user=await changePassword(req.user.sub,body.currentPassword,body.newPassword,req.user.sv??0);
  io?.in(`account:${user.id}`).disconnectSockets(true);
  res.clearCookie(cookieName,cookieOptions(req));res.json({data:{changed:true,passwordChangedAt:user.passwordChangedAt}});
 }));

 const pushLimit=rateLimit({windowMs:60000,limit:20,standardHeaders:'draft-7',legacyHeaders:false});
 app.get('/api/v1/customer-push',(_req,res)=>{res.set('Cache-Control','no-store');res.json({data:customerPushConfig()});});
 app.post('/api/v1/customer-push',pushLimit,wrap(async(req,res)=>res.json({data:await registerCustomerPush(req.body)})));
 app.delete('/api/v1/customer-push',pushLimit,wrap(async(req,res)=>res.json({data:await unregisterCustomerPush(req.body)})));
 const announcementSchema=z.object({title:z.string().trim().min(1).max(120),message:z.string().trim().min(1).max(1500),kind:z.enum(['offer','news']).default('news')});
 const announcements=async()=>{if(storageMode()!=='mongodb-v2')fail(503,'Announcements require MongoDB v2');return (await v2db()).collection('announcements');};
 const announcementPage=z.object({offset:z.coerce.number().int().min(0).max(10000).default(0)});
 app.get('/api/v1/announcements',wrap(async(req,res)=>{const {offset}=announcementPage.parse(req.query);const c=await announcements();const rows=await c.find({active:true,kind:{$ne:'marketing'}},{projection:{_id:0,id:1,title:1,message:1,kind:1,createdAt:1}}).sort({createdAt:-1,id:-1}).skip(offset).limit(21).toArray();res.set('Cache-Control','no-store');res.json({data:rows.slice(0,20),hasMore:rows.length>20});}));
 app.get('/api/v1/promotions',wrap(async(req,res)=>{const {branchId,offset}=z.object({branchId:text.optional(),offset:z.coerce.number().int().min(0).max(10000).default(0)}).parse(req.query);const now=new Date().toISOString(),db=await v2db();const filter={version:2,enabled:true,startAt:{$lte:now},endAt:{$gt:now},...(branchId?{$or:[{branchIds:{$size:0}},{branchIds:branchId}]}:{})};const rows=await db.collection('delivery-promotions').find(filter,{projection:{_id:0,id:1,name:1,type:1,amount:1,orderType:1,minimum:1,maxDistanceKm:1,audience:1,branchIds:1,endAt:1,gifts:1}}).sort({endAt:1,id:1}).skip(offset).limit(21).toArray();res.set('Cache-Control','no-store');res.json({data:rows.slice(0,20).map(({gifts,...p})=>({...p,...(branchId&&p.type==='free_product'?{giftProductId:gifts?.find(g=>g.branchId===branchId)?.productId,giftCheckout:true}:{})})),hasMore:rows.length>20});}));
 app.get('/api/v1/marketing',wrap(async(req,res)=>{
  const customer=await resolveCustomerFromBearer(req);const {placement,branchId,offset}=z.object({placement:z.enum(['home','menu','offers']).default('home'),branchId:text.optional(),offset:z.coerce.number().int().min(0).max(10000).default(0)}).parse(req.query);
  const now=new Date().toISOString(),db=await v2db();const rows=await (await announcements()).find({kind:'marketing',active:true,startAt:{$lte:now},endAt:{$gt:now},placement:{$in:({home:['home','both','home_offers','all'],menu:['menu','both','menu_offers','all'],offers:['offers','home_offers','menu_offers','all']})[placement]},audience:{$in:[customer?'member':'guest','both']}},{projection:{_id:0,customerPush:0}}).sort({createdAt:-1,id:-1}).skip(offset).limit(21).toArray();
  const ids=source=>[...new Set(rows.filter(r=>r.source===source).map(r=>r.sourceId))];
  const [promos,rewards]=await Promise.all([db.collection('delivery-promotions').find({id:{$in:ids('promotion')},version:2,enabled:true,startAt:{$lte:now},endAt:{$gt:now}},{projection:{id:1,branchIds:1,type:1,gifts:1}}).toArray(),db.collection('loyalty-rules').find({id:{$in:ids('reward')},enabled:true,archivedAt:{$exists:false}},{projection:{id:1}}).toArray()]);
  res.set('Cache-Control','private, no-store');res.json({data:rows.slice(0,20).filter(r=>marketingVisible(r,promos,rewards,branchId)).map(r=>({id:r.id,...(customer?r.member:r.guest),imageUrl:r.imageUrl,source:r.source,sourceId:r.sourceId,checkoutSupported:r.source!=='promotion'||promos.some(p=>p.id===r.sourceId&&p.type==='free_product'&&p.gifts?.some(g=>g.productId&&(!branchId||g.branchId===branchId))),placement:r.placement,branchIds:promos.find(p=>p.id===r.sourceId)?.branchIds||[],endAt:r.endAt})),hasMore:rows.length>20});
 }));
 app.post('/api/v1/management/marketing',auth,onlySuper,wrap(async(req,res)=>{
  const data=marketingSchema.parse(req.body),db=await v2db();if(data.source!=='custom'){const link=await db.collection(data.source==='promotion'?'delivery-promotions':'loyalty-rules').findOne({id:data.sourceId,...(data.source==='promotion'?{version:2}:{archivedAt:{$exists:false}})});if(!link)fail(400,'Linked offer not found');}
  const row={...data,startAt:new Date(data.startAt).toISOString(),endAt:new Date(data.endAt).toISOString(),kind:'marketing',active:true,id:crypto.randomUUID(),createdAt:new Date().toISOString()};await (await announcements()).insertOne(row);delete row._id;res.status(201).json({data:row});
 }));
 app.get('/api/v1/management/announcements',auth,onlySuper,wrap(async(req,res)=>{const {offset}=announcementPage.parse(req.query);const rows=await (await announcements()).find({},{projection:{_id:0,customerPush:0}}).sort({createdAt:-1,id:-1}).skip(offset).limit(21).toArray();res.json({data:rows.slice(0,20),pagination:{hasMore:rows.length>20}});}));
 app.post('/api/v1/management/announcements',auth,onlySuper,wrap(async(req,res)=>{const data={...announcementSchema.parse(req.body),id:crypto.randomUUID(),active:true,createdAt:new Date().toISOString()};await (await announcements()).insertOne({...data,customerPush:{state:customerPushConfig().enabled?'pending':'disabled',leaseUntil:new Date(0)}});res.status(201).json({data});void drainCustomerPush();}));
 app.patch('/api/v1/management/announcements/:id',auth,onlySuper,wrap(async(req,res)=>{const {active}=z.object({active:z.boolean()}).parse(req.body);const r=await (await announcements()).updateOne({id:req.params.id},{$set:{active}});if(!r.matchedCount)fail(404,'Announcement not found');res.json({data:{active}});}));
 app.delete('/api/v1/management/announcements/:id',auth,onlySuper,wrap(async(req,res)=>{const r=await (await announcements()).deleteOne({id:req.params.id});if(!r.deletedCount)fail(404,'Announcement not found');res.json({data:{deleted:true}});}));
 // Delivery configuration is managed exclusively by the Super Admin.
 const deliveryBandsSchema=z.array(z.object({upToKm:z.number().int().min(1).max(15),fee:z.number().finite().min(0).max(1000)})).length(15).refine(a=>a.every((x,i)=>x.upToKm===i+1));
 const promotionSchema=z.object({name:z.string().trim().min(1).max(120),type:z.enum(['free_delivery','fixed_discount']),amount:z.number().finite().min(0).max(1000).default(0),startAt:z.string().datetime({offset:true}),endAt:z.string().datetime({offset:true}),branchIds:z.array(z.string()).default([]),enabled:z.boolean().default(true)});
 const defaultBands=()=>{const entries=String(process.env.DELIVERY_FEE_BANDS||'3:5,7:8,10:12,15:16').split(',').map(s=>s.split(':').map(Number));return Array.from({length:15},(_,i)=>({upToKm:i+1,fee:entries.find(([km])=>i+1<=km)?.[1]??entries.at(-1)?.[1]??0}));};
 app.patch('/api/v1/management/delivery-availability/all',auth,onlySuper,wrap(async(req,res)=>{const {enabled}=z.object({enabled:z.boolean()}).parse(req.body);const count=await setAllBranchDelivery(enabled);res.json({data:{enabled,count}})}));
 app.patch('/api/v1/management/branches/:branchId/delivery-availability',auth,access,wrap(async(req,res)=>{if(!['super_admin','owner','manager','staff'].includes(req.user.role))fail(403,'Access denied');const {enabled}=z.object({enabled:z.boolean()}).parse(req.body);const b=await setBranchDelivery(req.params.branchId,enabled);if(!b)fail(404,'Branch not found');res.json({data:{id:b.id,deliveryEnabled:b.deliveryEnabled}})}));
 app.get('/api/v1/management/delivery-settings',auth,onlySuper,wrap(async(_req,res)=>{const stored=await getDeliverySettings();res.json({data:{bands:stored?.bands||defaultBands(),promotions:await getDeliveryPromotionsAdmin(100,false)}})}));
 app.put('/api/v1/management/delivery-settings/bands',auth,onlySuper,wrap(async(req,res)=>{const bands=deliveryBandsSchema.parse(req.body.bands);await saveDeliverySettings(bands);res.json({data:{bands}})}));
 app.post('/api/v1/management/delivery-promotions',auth,onlySuper,wrap(async(req,res)=>{const data=promotionSchema.parse(req.body);if(Date.parse(data.endAt)<=Date.parse(data.startAt))fail(400,'End must follow start');const row={...data,id:crypto.randomUUID(),createdAt:new Date().toISOString()};await createDeliveryPromotion(row);res.status(201).json({data:row})}));
 app.patch('/api/v1/management/delivery-promotions/:id',auth,onlySuper,wrap(async(req,res)=>{const existing=await findRecord('delivery-promotions',{id:req.params.id});if(existing?.version===2)fail(404,'Promotion not found');const patch=promotionSchema.partial().parse(req.body);const row=await patchDeliveryPromotion(req.params.id,patch);if(!row)fail(404,'Promotion not found');res.json({data:row})}));
 app.delete('/api/v1/management/delivery-promotions/:id',auth,onlySuper,wrap(async(req,res)=>{if((await findRecord('delivery-promotions',{id:req.params.id}))?.version===2)fail(404,'Promotion not found');if(!await deleteDeliveryPromotion(req.params.id))fail(404,'Promotion not found');res.json({data:{deleted:true}})}));
 app.get('/api/v1/management/promotions',auth,onlySuper,wrap(async(req,res)=>{res.json({data:await getDeliveryPromotionsAdmin(100,true)});}));
 app.post('/api/v1/management/promotions',auth,onlySuper,wrap(async(req,res)=>{const data=await validatePromotion(req.body);const row={...data,version:2,id:crypto.randomUUID(),createdAt:new Date().toISOString()};await createDeliveryPromotion(row);res.status(201).json({data:row});}));
 app.patch('/api/v1/management/promotions/:id',auth,onlySuper,wrap(async(req,res)=>{const old=await findRecord('delivery-promotions',{id:req.params.id});if(old?.version!==2)fail(404,'Promotion not found');const {id,version,createdAt,updatedAt,...fields}=old;const patch=Object.keys(req.body||{}).length===1&&req.body.enabled===false?{enabled:false}:await validatePromotion({...fields,...req.body});const row=await patchDeliveryPromotion(id,patch,old);if(!row)fail(404,'Promotion not found');res.json({data:row});}));
 app.delete('/api/v1/management/promotions/:id',auth,onlySuper,wrap(async(req,res)=>{const old=await findRecord('delivery-promotions',{id:req.params.id});if(old?.version!==2||!await deleteDeliveryPromotion(req.params.id))fail(404,'Promotion not found');res.json({data:{deleted:true}});}));
 const deliveryAddressSchema=z.object({street:text,houseNumber:text,city:text,postalCode:z.string().trim().min(1).max(30),apartment:z.string().max(50).optional(),floor:z.string().max(30).optional()});
 app.post('/api/v1/delivery/nearest',rateLimit({windowMs:60000,limit:8}),wrap(async(req,res)=>{
  const {latitude,longitude}=z.object({latitude:z.number().finite().min(-90).max(90),longitude:z.number().finite().min(-180).max(180)}).parse(req.body);
  const branches=await list('branches');
  const results=await nearestBranches(latitude,longitude,branches,3);
  res.json({data:results});
 }));
 app.post('/api/v1/delivery/quote',rateLimit({windowMs:60000,limit:15}),wrap(async(req,res)=>{const body=z.object({branchId:text,address:deliveryAddressSchema,subtotal:z.number().finite().min(0).max(100000).optional()}).parse(req.body);const branch=await findRecord('branches',{id:body.branchId});if(!branch||branch.deletedAt||!branch.available)fail(404,'Branch unavailable');if(branch.deliveryEnabled===false)fail(409,'Delivery temporarily unavailable; pickup is available');const [settings,promotions,branches]=await Promise.all([getDeliverySettings(),getPromotionsForBranch(branch.id),getActiveDeliveryBranches(branch.id)]);const result=await quoteDelivery(branch,body.address,branches,{settings,promotions});res.json({data:result});}));
 app.post('/api/v1/orders',wrap(async(req,res)=>{const body=orderSchema.parse(req.body);if(body.orderType==='pickup'){
  // Pickup never trusts client-provided delivery fees or addresses.
  const pickupBranch=await findRecord('branches',{id:body.branchId});
  if(!pickupBranch||pickupBranch.deletedAt||!pickupBranch.available)fail(404,'Branch unavailable');
  body.customer.address='';body.delivery={deliveryFee:0,distanceKm:null,promotion:null};
 }else{
  if(!body.deliveryQuoteToken)fail(400,'Verify delivery address first');
  const delivery=verifyDeliveryQuote(body.deliveryQuoteToken,body.branchId);
  body.customer.address=delivery.formattedAddress;body.delivery=delivery;
 }body.customerId=await resolveCustomerFromBearer(req);if(body.redeemReward&&!body.customerId)fail(401,'Sign in to redeem rewards');const {order,created}=await createOrder(body,io);res.status(created?201:200).json({data:{...order,trackingToken:trackingToken(order.id),accessToken:undefined},created});}));
 app.get('/api/v1/orders/:id/track',rateLimit({windowMs:60000,limit:30}),wrap(async(req,res)=>{if(!verifyTrackingToken(req.params.id,req.get('X-Order-Token')))fail(403,'Invalid tracking token');const order=await findRecord('orders',{id:req.params.id});if(!order)fail(404,'Order not found');res.json({data:{id:order.id,orderNumber:order.orderNumber||null,orderType:order.orderType||'delivery',scheduledAt:order.scheduledAt||null,branchId:order.branchId,status:order.status,createdAt:order.createdAt,updatedAt:order.updatedAt,total:order.total,estimatedDeliveryAt:order.estimatedDeliveryAt||null,estimatedMinutes:order.estimatedMinutes??null,preparationStartedAt:order.preparationStartedAt||null,cancellationReason:order.status==='cancelled'&&typeof order.cancellationReason==='string'?order.cancellationReason:null}});}));
 // Guest order lookup requires a secret generated at checkout. Existing orders are intentionally inaccessible to unauthenticated callers.
 app.get('/api/v1/orders/:id',auth,wrap(async(req,res)=>{const o=await findRecord('orders',{id:req.params.id});if(!o)fail(404,'Order not found');if(req.user.role!=='super_admin'&&!req.user.branchIds.includes(o.branchId))fail(403,'Access denied');res.json({data:o});}));


 const hhmm=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
 const schedule=z.record(z.enum(['monday','tuesday','wednesday','thursday','friday','saturday','sunday']),z.object({closed:z.boolean(),open:hhmm.optional(),close:hhmm.optional()}).refine(x=>x.closed||(x.open&&x.close),'Open and close times required')).refine(x=>Object.keys(x).length===7,'All seven days required');
 const branchFields=z.object({name:text,restaurantName:text,address:text,city:text,postalCode:z.string().max(30).default(''),phone:text,email:z.union([z.string().email(),z.literal('')]).default(''),timezone:z.string().min(1).max(100).default('Europe/Warsaw'),houseNumber:z.string().trim().max(30).default(''),latitude:z.number().finite().min(-90).max(90),longitude:z.number().finite().min(-180).max(180),active:z.boolean().default(true),schedule});
 const employeeFields=z.object({fullName:text,username:z.string().trim().min(3).max(60).regex(/^[a-zA-Z0-9._-]+$/),password:z.string().min(10).max(128),role:z.enum(['manager','staff'])});
 const publicEmployee=u=>({id:u.id,fullName:u.fullName,username:u.username,role:u.role,branchIds:u.branchIds,active:u.active});
 app.post('/api/v1/management/branches',auth,onlySuper,wrap(async(req,res)=>{
   const {employee,...rest}=z.object({...branchFields.shape,employee:employeeFields}).parse(req.body);
   try { new Intl.DateTimeFormat('en',{timeZone:rest.timezone}); } catch { fail(400,'Invalid timezone'); }
   const id=crypto.randomUUID();
   const branch={...rest,id,restaurantId:'delta-kebab',available:rest.active,deletedAt:null,createdAt:new Date().toISOString(),hours:{open:rest.schedule.monday.open||'00:00',close:rest.schedule.monday.close||'00:00'}};
   const username=employee.username.toLowerCase();
   const user={id:crypto.randomUUID(),email:username+'@staff.deltakebab.local',username,fullName:employee.fullName,role:employee.role,branchIds:[id],active:true,passwordHash:await bcrypt.hash(employee.password,12)};
   await createBranchAndEmployee(branch,user);
   res.status(201).json({data:{branch,employee:publicEmployee(user)}});
 }));
 app.get('/api/v1/management/branches',auth,onlySuper,wrap(async(req,res)=>{
   let rows=await list('branches');
   if(req.query.search){const q=String(req.query.search).toLowerCase();rows=rows.filter(b=>[b.name,b.restaurantName,b.city,b.address,b.id].some(x=>String(x||'').toLowerCase().includes(q)));}
   if(req.query.status==='active')rows=rows.filter(b=>b.active!==false&&!b.deletedAt);
   if(req.query.status==='inactive')rows=rows.filter(b=>b.active===false&&!b.deletedAt);
   if(req.query.status==='deleted')rows=rows.filter(b=>!!b.deletedAt);
   res.json(page(rows,req));
 }));
 app.patch('/api/v1/management/branches/:branchId',auth,onlySuper,wrap(async(req,res)=>{
   const body=branchFields.partial().parse(req.body);
   if(body.timezone){try{new Intl.DateTimeFormat('en',{timeZone:body.timezone})}catch{fail(400,'Invalid timezone')}}
   const branch=await mutate('branches',rows=>{const b=rows.find(x=>x.id===req.params.branchId);if(!b||b.deletedAt)fail(404,'Branch not found');Object.assign(b,body);if(body.active!==undefined)b.available=body.active;if(body.schedule)b.hours={open:body.schedule.monday?.open||'00:00',close:body.schedule.monday?.close||'00:00'};return structuredClone(b)});
   res.json({data:branch});
 }));
 app.delete('/api/v1/management/branches/:branchId',auth,onlySuper,wrap(async(req,res)=>{
   const hasOrders=!!(await findRecord('orders',{branchId:req.params.branchId}));
   const branch=await mutate('branches',rows=>{const b=rows.find(x=>x.id===req.params.branchId);if(!b||b.deletedAt)fail(404,'Branch not found');b.deletedAt=new Date().toISOString();b.active=false;b.available=false;return structuredClone(b)});
   res.json({data:{...branch,softDeleted:true,hasOrders}});
 }));
 app.post('/api/v1/management/branches/:branchId/restore',auth,onlySuper,wrap(async(req,res)=>{
   const branch=await mutate('branches',rows=>{const b=rows.find(x=>x.id===req.params.branchId);if(!b)fail(404,'Branch not found');b.deletedAt=null;b.active=true;b.available=true;return structuredClone(b)});res.json({data:branch});
 }));
 app.get('/api/v1/management/branches/:branchId/employees',auth,access,manager,wrap(async(req,res)=>{
   res.json({data:(await list('users')).filter(u=>u.branchIds?.includes(req.params.branchId)).map(publicEmployee)});
 }));
 app.post('/api/v1/management/branches/:branchId/employees',auth,onlySuper,wrap(async(req,res)=>{
   const body=employeeFields.parse(req.body);
   if(!(await list('branches')).some(b=>b.id===req.params.branchId&&!b.deletedAt))fail(404,'Branch not found');
   const username=body.username.toLowerCase();
   const user={id:crypto.randomUUID(),email:username+'@staff.deltakebab.local',username,fullName:body.fullName,role:body.role,branchIds:[req.params.branchId],active:true,passwordHash:await bcrypt.hash(body.password,12)};
   await mutate('users',rows=>{if(rows.some(u=>u.username?.toLowerCase()===username||u.email?.toLowerCase()===user.email))fail(409,'Username already exists');rows.push(user)});
   res.status(201).json({data:publicEmployee(user)});
 }));
 app.patch('/api/v1/management/branches/:branchId/employees/:employeeId',auth,onlySuper,wrap(async(req,res)=>{
   const body=z.object({fullName:text.optional(),username:z.string().trim().min(3).max(60).regex(/^[a-zA-Z0-9._-]+$/).optional(),role:z.enum(['manager','staff']).optional(),active:z.boolean().optional()}).strict().parse(req.body);
   if(!Object.keys(body).length)fail(400,'No changes provided');
   const updated=await mutate('users',rows=>{const u=rows.find(x=>x.id===req.params.employeeId&&x.branchIds?.includes(req.params.branchId)&&x.role!=='super_admin');if(!u)fail(404,'Employee not found');if(body.username){const username=body.username.toLowerCase();if(rows.some(x=>x.id!==u.id&&(x.username?.toLowerCase()===username||x.email?.toLowerCase()===username+'@staff.deltakebab.local')))fail(409,'Username already in use');u.username=username;u.email=username+'@staff.deltakebab.local';}if(body.fullName!==undefined)u.fullName=body.fullName;if(body.role!==undefined)u.role=body.role;if(body.active!==undefined)u.active=body.active;return publicEmployee(u)});
   res.json({data:updated});
 }));
 app.delete('/api/v1/management/branches/:branchId/employees/:employeeId',auth,onlySuper,wrap(async(req,res)=>{
   const updated=await mutate('users',rows=>{const u=rows.find(x=>x.id===req.params.employeeId&&x.branchIds?.includes(req.params.branchId)&&x.role!=='super_admin');if(!u)fail(404,'Employee not found');u.active=false;u.deletedAt=new Date().toISOString();return publicEmployee(u)});
   res.json({data:updated});
 }));
 app.patch('/api/v1/management/branches/:branchId/employees/:employeeId/password',auth,onlySuper,wrap(async(req,res)=>{
   const {password}=z.object({password:z.string().min(10).max(128)}).parse(req.body);
   const hash=await bcrypt.hash(password,12);
   await mutate('users',rows=>{const u=rows.find(x=>x.id===req.params.employeeId&&x.branchIds?.includes(req.params.branchId));if(!u)fail(404,'Employee not found');u.passwordHash=hash});
   res.json({data:{updated:true}});
 }));

 const adminPushPath='/api/v1/management/admin-push';
 app.get(adminPushPath,auth,onlySuper,(_req,res)=>res.json({data:adminPushConfig()}));
 app.post(adminPushPath,auth,onlySuper,wrap(async(req,res)=>res.json({data:await registerAdminPush(req.user,req.body)})));
 app.delete(adminPushPath,auth,onlySuper,wrap(async(req,res)=>res.json({data:await unregisterAdminPush(req.user,req.body)})));
 // Register/unregister Expo push tokens for authenticated order-management employees.
 const pushTokenPath='/api/v1/management/push-tokens';
 app.post(pushTokenPath,auth,wrap(async(req,res)=>{
   const body=z.object({
     token:z.string().min(1).max(256),
     branchId:z.string().min(1).max(250)
   }).parse(req.body);
   res.json({data:await registerOrderPush(req.user,body)});
 }));
 app.delete(pushTokenPath,auth,wrap(async(req,res)=>{
   const body=z.object({branchId:z.string().min(1).max(250)}).parse(req.body);
   if(req.user.role!=='super_admin'&&!req.user.branchIds.includes(body.branchId))fail(403,'Branch access denied');
   res.json({data:await unregisterOrderPush(req.user,body)});
 }));

 // Separate admin reporting API; existing order-management clients are unchanged.
 const reportIds=async req=>{const branches=(await list('branches')).filter(b=>!b.deletedAt&&(req.user.role==='super_admin'||req.user.branchIds.includes(b.id)));req.query.searchBranchIds=req.query.search?branches.filter(b=>String(b.name||'').toLowerCase().includes(String(req.query.search).toLowerCase())).map(b=>b.id):[];const allowed=branches.map(b=>b.id);if(req.query.branch&&req.query.branch!=='all'){if(!allowed.includes(req.query.branch))fail(403,'Branch access denied');return [req.query.branch];}return allowed;};
 app.get('/api/v1/management/insights',auth,onlySuper,wrap(async(req,res)=>res.json({data:await insights(await reportIds(req),req.query)})));
 app.get('/api/v1/management/notification-health',auth,onlySuper,wrap(async(req,res)=>res.json({data:await notificationHealth()})));
 app.get('/api/v1/management/admin-orders',auth,wrap(async(req,res)=>res.json(await adminPage(await reportIds(req),req.query))));
 app.get('/api/v1/management/admin-summary',auth,wrap(async(req,res)=>res.json({data:await adminSummary(await reportIds(req),req.query)})));
 app.get('/api/v1/management/admin-export',auth,wrap(async(req,res)=>{const rows=await reportRows(await reportIds(req),req.query);const cell=v=>'"'+String(v??'').replace(/^[=+@\-\t\r]/,"'$&").replaceAll('"','""')+'"';res.set({'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="deltakebab-orders.csv"'});res.write('\ufefforderNumber,id,orderType,branchId,status,createdAt,total,paymentMethod,customer\r\n');try{for await(const o of rows){if(res.destroyed)break;const line=[o.orderNumber||o.id,o.id,o.orderType||'delivery',o.branchId,o.status,o.createdAt,o.total,o.paymentMethod,o.customer?.name].map(cell).join(',')+'\r\n';if(!res.write(line))await new Promise(resolve=>{const done=()=>{res.off('drain',done);res.off('close',done);resolve()};res.once('drain',done);res.once('close',done);if(res.destroyed)done();});}res.end();}finally{await rows.close?.();}}));
 app.get('/api/v1/management/orders',auth,onlySuper,wrap(async(req,res)=>{if(req.query.tablet==='1')return res.json(await getTabletOrderPage(null,req.query));res.json(await getOrderPage(null,{status:req.query.status,recent:req.query.recent==='1',limit:Math.min(100,Math.max(1,Number(req.query.limit)||30)),offset:Math.max(0,Number(req.query.offset)||0)}));}));
 const branch='/api/v1/management/branches/:branchId';app.use(branch,auth,access);
 app.get(branch+'/orders',wrap(async(req,res)=>{if(req.query.tablet==='1')return res.json(await getTabletOrderPage(req.params.branchId,req.query));res.json(await getOrderPage(req.params.branchId,{status:req.query.status,recent:req.query.recent==='1',limit:Math.min(100,Math.max(1,Number(req.query.limit)||20)),offset:Math.max(0,Number(req.query.offset)||0)}));}));
 // Super Admin only: permanent removal. Target one indexed record, never scan all orders.
 app.delete(branch+'/orders/:orderId/permanent',onlySuper,wrap(async(req,res)=>{
   const {branchId,orderId}=req.params;
   if(storageMode()==='mongodb-v2'){
     const db=await v2db();
     const reward=await db.collection('customer-rewards').findOne({$or:[{orderId},{redeemedOrderId:orderId}]},{projection:{_id:1,status:1}});
     if(reward)fail(409,'This order has a linked loyalty reward. Reconcile the reward before permanently deleting the order.');
     const result=await db.collection('orders').deleteOne({id:orderId,branchId});
     if(!result.deletedCount)fail(404,'Order not found');
   }else{
     const removed=await mutate('orders',rows=>{const i=rows.findIndex(o=>o.id===orderId&&o.branchId===branchId);if(i<0)return false;rows.splice(i,1);return true});
     if(!removed)fail(404,'Order not found');
   }
   io.to(`branch:${branchId}`).emit('order:updated',{eventId:crypto.randomUUID(),orderId,deleted:true});
   res.json({data:{deleted:true}});
 }));
 // Accept a new order and persist its preparation estimate in one atomic transition.
 app.patch(branch+'/orders/:orderId/estimate',wrap(async(req,res)=>{
   const {minutes}=z.object({minutes:z.number().int().min(1).max(240)}).parse(req.body);
   const {branchId,orderId}=req.params;
   const at=new Date().toISOString();
   let updated;
   if(storageMode()==='mongodb-v2'){
     const db=await v2db();
     updated=await db.collection('orders').findOneAndUpdate(
       {id:orderId,branchId,status:'new'},
       {$set:{status:'preparing',estimatedMinutes:minutes,preparationStartedAt:at,updatedAt:at},$push:{history:{status:'preparing',at,estimatedMinutes:minutes}}},
       {returnDocument:'after',projection:{_id:0}}
     );
   }else{
     updated=await mutate('orders',rows=>{
       const order=rows.find(o=>o.id===orderId&&o.branchId===branchId&&o.status==='new');
       if(!order)return null;
       order.status='preparing';order.estimatedMinutes=minutes;order.preparationStartedAt=at;order.updatedAt=at;
       (order.history??=[]).push({status:'preparing',at,estimatedMinutes:minutes});
       return structuredClone(order);
     });
   }
   if(!updated){
     const existing=await findRecord('orders',{id:orderId,branchId});
     fail(existing?409:404,existing?'Order is no longer new':'Order not found');
   }
   io.to(`branch:${branchId}`).emit('order:updated',{eventId:crypto.randomUUID(),order:updated});
   res.json({data:updated});
 }));
 app.patch(branch+'/orders/:orderId/status',wrap(async(req,res)=>{const {status,reason}=z.object({status:z.enum(['preparing','delivering','delivered','cancelled']),reason:z.string().max(500).optional()}).parse(req.body);res.json({data:await changeStatus(req.params.branchId,req.params.orderId,status,reason,io)});}));
 const branchMenuManager=(req,res,next)=>['owner','manager','super_admin'].includes(req.user.role)?next():res.status(403).json({error:{code:'FORBIDDEN',message:'Manager role required'}});
 app.get('/api/v1/management/daily-sales',auth,onlySuper,wrap(async(req,res)=>{const {day}=z.object({day:z.enum(['today','yesterday']).default('today')}).parse(req.query);res.set('Cache-Control','no-store');res.json({data:await dailySales(null,day)});}));
 app.get(branch+'/daily-sales',branchMenuManager,wrap(async(req,res)=>{const {day}=z.object({day:z.enum(['today','yesterday']).default('today')}).parse(req.query);const b=await findRecord('branches',{id:req.params.branchId});if(!b||b.deletedAt)fail(404,'Branch not found');res.set('Cache-Control','no-store');res.json({data:await dailySales(req.params.branchId,day)});}));
 app.get(branch+'/menu-availability',branchMenuManager,wrap(async(req,res)=>{res.set('Cache-Control','no-store');const limit=50,offset=Math.min(1000000,Math.max(0,Math.floor(Number(req.query.offset)||0)));const filter={branchId:req.params.branchId,archived:{$ne:true}};if(req.query.category)filter.categoryId=String(req.query.category);const search=String(req.query.search||'').trim().slice(0,100);if(search){const pattern=search.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');filter.$or=['name.pl','name.en','name.uk'].map(key=>({[key]:{$regex:pattern,$options:'i'}}));}const fields={_id:0,id:1,name:1,categoryId:1,available:1};let data,total;if(storageMode()==='mongodb-v2'){const col=(await v2db()).collection('products');[data,total]=await Promise.all([col.find(filter,{projection:fields}).sort({sortOrder:1,_id:1}).skip(offset).limit(limit).toArray(),col.countDocuments(filter)]);}else{const rows=(await list('products')).filter(p=>p.branchId===req.params.branchId&&!p.archived&&(!req.query.category||p.categoryId===req.query.category)&&(!search||Object.values(p.name||{}).join(' ').toLowerCase().includes(search.toLowerCase()))).sort((a,b)=>a.sortOrder-b.sortOrder||String(a.id).localeCompare(String(b.id)));total=rows.length;data=rows.slice(offset,offset+limit).map(({id,name,categoryId,available})=>({id,name,categoryId,available}));}res.json({data,pagination:{total,limit,offset}});}));
 app.get(branch+'/products',wrap(async(req,res)=>{if(storageMode()!=='mongodb-v2'){let rows=(await list('products')).filter(p=>p.branchId===req.params.branchId&&(!req.query.category||p.categoryId===req.query.category));if(req.query.search)rows=rows.filter(p=>Object.values(p.name).join(' ').toLowerCase().includes(String(req.query.search).toLowerCase()));if(req.query.archived!==undefined)rows=rows.filter(p=>p.archived===(req.query.archived==='true'));return res.json(page(rows.sort((a,b)=>a.sortOrder-b.sortOrder),req));}const f={branchId:req.params.branchId};if(req.query.category)f.categoryId=String(req.query.category);if(req.query.archived!==undefined)f.archived=req.query.archived==='true'?true:{$ne:true};const search=String(req.query.search||'').slice(0,100);if(search){const escaped=search.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');f.$or=['name.pl','name.en','name.uk'].map(k=>({[k]:{$regex:escaped,$options:'i'}}));}const limit=Math.min(100,Math.max(1,Math.floor(Number(req.query.limit)||25))),offset=Math.min(1000000,Math.max(0,Math.floor(Number(req.query.offset)||0))),col=(await v2db()).collection('products');const [data,total]=await Promise.all([col.find(f,{projection:{_id:0}}).sort({sortOrder:1,_id:1}).skip(offset).limit(limit).toArray(),col.countDocuments(f)]);res.json({data,pagination:{total,limit,offset}});}));
 app.get('/api/v1/management/category-counts',auth,onlySuper,wrap(async(req,res)=>{const ids=await reportIds(req);const data=await (await v2db()).collection('products').aggregate([{$match:{branchId:{$in:ids},archived:{$ne:true}}},{$group:{_id:'$categoryId',count:{$sum:1}}}],{maxTimeMS:10000}).toArray();res.json({data});}));
 app.patch(branch+'/products/:productId/position',manager,wrap(async(req,res)=>{const {sortOrder}=z.object({sortOrder:z.number().int().min(-1000000).max(1000000)}).strict().parse(req.body);const r=await (await v2db()).collection('products').updateOne({id:req.params.productId,branchId:req.params.branchId},{$set:{sortOrder}});if(!r.matchedCount)fail(404,'Product not found');res.json({data:{updated:true}});}));
 app.post(branch+'/products',manager,wrap(async(req,res)=>{const body=productSchema.parse(req.body);if(!(await list('categories')).some(c=>c.id===body.categoryId))fail(400,'Create the category first');await validateProductGroups(body.customizationGroupIds,req.params.branchId);const p={...body,id:crypto.randomUUID(),branchId:req.params.branchId,currency:'PLN',archived:false};await mutate('products',rows=>rows.push(p));res.status(201).json({data:p});}));
 app.patch(branch+'/products/:productId',manager,wrap(async(req,res)=>{const body=productSchema.partial().parse(req.body);if(body.categoryId&&!(await list('categories')).some(c=>c.id===body.categoryId))fail(400,'Unknown category');if(body.customizationGroupIds)await validateProductGroups(body.customizationGroupIds,req.params.branchId);const p=await mutate('products',rows=>{const x=rows.find(p=>p.id===req.params.productId&&p.branchId===req.params.branchId);if(!x)fail(404,'Product not found');Object.assign(x,body);return structuredClone(x);});res.json({data:p});}));
 app.delete(branch+'/products/:productId',manager,wrap(async(req,res)=>{const p=await mutate('products',rows=>{const x=rows.find(p=>p.id===req.params.productId&&p.branchId===req.params.branchId);if(!x)fail(404,'Product not found');x.archived=true;return structuredClone(x);});res.json({data:p});}));
 // Separate permanent delete from existing archive behavior. Super Admin only.
 app.delete(branch+'/products/:productId/permanent',onlySuper,wrap(async(req,res)=>{
   const {branchId,productId}=req.params;
   if(storageMode()==='mongodb-v2'){
     const db=await v2db();
     const result=await db.collection('products').deleteOne({id:productId,branchId});
     if(!result.deletedCount)fail(404,'Product not found');
   }else{
     const removed=await mutate('products',rows=>{const i=rows.findIndex(p=>p.id===productId&&p.branchId===branchId);if(i<0)return false;rows.splice(i,1);return true});
     if(!removed)fail(404,'Product not found');
   }
   res.json({data:{deleted:true}});
 }));
 app.post(branch+'/products/:productId/restore',manager,wrap(async(req,res)=>{const p=await mutate('products',rows=>{const x=rows.find(p=>p.id===req.params.productId&&p.branchId===req.params.branchId);if(!x)fail(404,'Product not found');x.archived=false;return structuredClone(x);});res.json({data:p});}));
 app.patch(branch+'/products/:productId/availability',manager,wrap(async(req,res)=>{const {available}=z.object({available:z.boolean()}).strict().parse(req.body);const filter={id:req.params.productId,branchId:req.params.branchId,archived:{$ne:true}};let p;if(storageMode()==='mongodb-v2'){p=await (await v2db()).collection('products').findOneAndUpdate(filter,{$set:{available}},{returnDocument:'after',projection:{_id:0}});}else{p=await mutate('products',rows=>{const x=rows.find(p=>p.id===req.params.productId&&p.branchId===req.params.branchId&&!p.archived);if(!x)return null;x.available=available;return structuredClone(x);});}if(!p)fail(404,'Product not found');res.json({data:p});}));
 app.post(branch+'/products/:productId/duplicate',manager,wrap(async(req,res)=>{const p=await mutate('products',rows=>{const x=rows.find(p=>p.id===req.params.productId&&p.branchId===req.params.branchId);if(!x)fail(404,'Product not found');const copy={...structuredClone(x),id:crypto.randomUUID(),archived:false};rows.push(copy);return copy;});res.status(201).json({data:p});}));
 app.post(branch+'/products/:productId/copy',manager,wrap(async(req,res)=>{const {targetBranchId}=z.object({targetBranchId:text}).parse(req.body);if(req.user.role!=='super_admin'&&!req.user.branchIds.includes(targetBranchId))fail(403,'Target branch denied');const p=await mutate('products',rows=>{const x=rows.find(p=>p.id===req.params.productId&&p.branchId===req.params.branchId);if(!x)fail(404,'Product not found');const copy={...structuredClone(x),id:crypto.randomUUID(),branchId:targetBranchId,archived:false};rows.push(copy);return copy;});res.status(201).json({data:p});}));
 app.patch(branch+'/bulk/products',manager,wrap(async(req,res)=>{const {ids,available,price}=z.object({ids:z.array(text).min(1).max(100),available:z.boolean().optional(),price:z.number().min(0).max(100000).optional()}).parse(req.body);const changed=await mutate('products',rows=>{const affected=rows.filter(p=>p.branchId===req.params.branchId&&ids.includes(p.id));for(const p of affected){if(available!==undefined)p.available=available;if(price!==undefined)p.price=price;}return affected.length;});res.json({data:{updated:changed}});}));
 app.get(branch+'/settings',wrap(async(req,res)=>{const b=(await list('branches')).find(x=>x.id===req.params.branchId);res.json({data:b});}));
 app.patch(branch+'/settings',manager,wrap(async(req,res)=>{const body=settingsSchema.parse(req.body);const b=await mutate('branches',rows=>{const x=rows.find(x=>x.id===req.params.branchId);if(!x)fail(404,'Branch not found');Object.assign(x,body);return structuredClone(x);});res.json({data:b});}));
 app.get(branch+'/categories',wrap(async(req,res)=>res.json({data:await list('categories')})));
 app.get(branch+'/customizations',wrap(async(req,res)=>{const products=await list('products');const groups=await list('customization-groups');res.json({data:groups.filter(g=>g.branchId===req.params.branchId||(!g.branchId&&products.some(p=>p.branchId===req.params.branchId&&p.customizationGroupIds?.includes(g.id))))})}));
 app.post(branch+'/customizations',manager,wrap(async(req,res)=>{const body=groupSchema.parse(req.body);const group={...body,id:crypto.randomUUID(),branchId:req.params.branchId};await mutate('customization-groups',rows=>rows.push(group));res.status(201).json({data:group})}));
 app.patch(branch+'/customizations/:groupId',manager,wrap(async(req,res)=>{const body=groupSchema.parse(req.body);const updated=await mutate('customization-groups',rows=>{const g=rows.find(x=>x.id===req.params.groupId&&x.branchId===req.params.branchId);if(!g)fail(404,'Customization group not found');Object.assign(g,body);return structuredClone(g)});res.json({data:updated})}));
 app.delete(branch+'/customizations/:groupId',manager,wrap(async(req,res)=>{const used=(await list('products')).some(p=>p.branchId===req.params.branchId&&p.customizationGroupIds?.includes(req.params.groupId)&&!p.archived);if(used)fail(409,'Remove this group from active products before deleting it');await mutate('customization-groups',rows=>{const i=rows.findIndex(g=>g.id===req.params.groupId&&g.branchId===req.params.branchId);if(i<0)fail(404,'Group not found');rows.splice(i,1)});res.json({data:{deleted:true}})}));
 // Global product categories; VAT is an additional charge, not tax-inclusive pricing.
 app.get('/api/v1/management/categories',auth,onlySuper,wrap(async(_req,res)=>res.json({data:await list('categories')})));
 app.post('/api/v1/management/categories',auth,onlySuper,wrap(async(req,res)=>{const body=categorySchema.parse(req.body);const row=await mutate('categories',rows=>{if(rows.some(x=>x.id===body.id))fail(409,'Category ID already exists');const c={...body};rows.push(c);return c});res.status(201).json({data:row});}));
 app.patch('/api/v1/management/categories/:id',auth,onlySuper,wrap(async(req,res)=>{const body=categorySchema.omit({id:true}).partial().parse(req.body);const row=await mutate('categories',rows=>{const c=rows.find(x=>x.id===req.params.id);if(!c)fail(404,'Category not found');Object.assign(c,body);return structuredClone(c)});res.json({data:row});}));
 app.delete('/api/v1/management/categories/:id',auth,onlySuper,wrap(async(req,res)=>{if((await list('products')).some(p=>p.categoryId===req.params.id&&!p.archived))fail(409,'Category is used by active products');await mutate('categories',rows=>{const i=rows.findIndex(c=>c.id===req.params.id);if(i<0)fail(404,'Category not found');rows.splice(i,1)});res.json({data:{deleted:true}});}));
 // Shared options are global; products and their size groups remain branch-specific.
 const globalOptionSchema=z.intersection(groupSchema,z.object({type:z.enum(['sauce','meat','extra']),vatRate:vatRate.default(0)}));
 app.get('/api/v1/management/global-options',auth,onlySuper,wrap(async(_req,res)=>res.json({data:(await list('customization-groups')).filter(g=>g.global===true)})));
 app.post('/api/v1/management/global-options',auth,onlySuper,wrap(async(req,res)=>{const body=globalOptionSchema.parse(req.body);const group={...body,id:crypto.randomUUID(),global:true,branchId:null};await mutate('customization-groups',rows=>rows.push(group));res.status(201).json({data:group});}));
 app.patch('/api/v1/management/global-options/:id',auth,onlySuper,wrap(async(req,res)=>{const body=globalOptionSchema.parse(req.body);const group=await mutate('customization-groups',rows=>{const g=rows.find(x=>x.id===req.params.id&&x.global===true);if(!g)fail(404,'Global option group not found');Object.assign(g,body);return structuredClone(g)});res.json({data:group});}));
 app.delete('/api/v1/management/global-options/:id',auth,onlySuper,wrap(async(req,res)=>{if((await list('products')).some(p=>!p.archived&&p.customizationGroupIds?.includes(req.params.id)))fail(409,'This group is assigned to active products; remove it from those products first');await mutate('customization-groups',rows=>{const index=rows.findIndex(g=>g.id===req.params.id&&g.global===true);if(index<0)fail(404,'Global group not found');rows.splice(index,1)});res.json({data:{deleted:true}});}));
 app.use((_req,res)=>res.status(404).json({error:{code:'NOT_FOUND',message:'Route not found'}}));
 app.use((err,_req,res,next)=>{if(res.headersSent)return next(err);if(err instanceof z.ZodError)return res.status(400).json({error:{code:'VALIDATION',details:err.flatten()}});const status=err.status||500;if(status>=500)console.error(err);res.status(status).json({error:{code:status===500?'INTERNAL_ERROR':err.code==='PRODUCT_UNAVAILABLE'?'PRODUCT_UNAVAILABLE':'REQUEST_ERROR',message:status===500?'Internal server error':err.message}});});
 return app;
}
