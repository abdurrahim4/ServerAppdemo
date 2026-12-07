import {v2db} from './jsonStore.js';
import {reportFilter} from './adminReports.js';
import {customerPushConfig} from '../services/customerPush.js';
export async function insights(ids,q){
 const db=await v2db(), f=reportFilter(ids,{from:q.from,to:q.to,status:'delivered'});if(f.createdAt){f.updatedAt=f.createdAt;delete f.createdAt;}
 const orders=db.collection('orders'), opts={maxTimeMS:15000,allowDiskUse:true};
 const [products,promotions,rewards,customers]=await Promise.all([
 orders.aggregate([{$match:f},{$unwind:'$items'},{$group:{_id:'$items.productId',name:{$first:'$items.name'},quantity:{$sum:'$items.quantity'}}},{$sort:{quantity:-1,_id:1}},{$limit:20}],opts).toArray(),
 orders.aggregate([{$match:{...f,'deliveryPromotion.id':{$exists:true}}},{$group:{_id:'$deliveryPromotion.id',name:{$first:'$deliveryPromotion.name'},count:{$sum:1},revenue:{$sum:'$total'}}},{$sort:{count:-1}},{$limit:100}],opts).toArray(),
 orders.aggregate([{$match:{...f,rewardDiscount:{$gt:0}}},{$group:{_id:null,count:{$sum:1},value:{$sum:'$rewardDiscount'}}}],opts).toArray(),
 orders.aggregate([{$match:{...f,customerId:{$type:'string'}}},{$group:{_id:'$customerId',count:{$sum:1},revenue:{$sum:'$total'}}},{$group:{_id:null,customers:{$sum:1},returning:{$sum:{$cond:[{$gt:['$count',1]},1,0]}},orders:{$sum:'$count'},revenue:{$sum:'$revenue'}}}],opts).toArray()]);
 const cf={};if(q.from||q.to){cf.createdAt={};if(q.from)cf.createdAt.$gte=q.from;if(q.to)cf.createdAt.$lt=q.to;}if(q.branch&&q.branch!=='all')cf.registrationBranchId={$in:ids};
 const [registered,newCustomers]=await Promise.all([db.collection('customers').countDocuments(q.branch&&q.branch!=='all'?{registrationBranchId:{$in:ids}}:{}),db.collection('customers').countDocuments(cf)]);
 return {products,promotions,rewards:rewards[0]||{},customers:customers[0]||{},registered,newCustomers};
}
export async function notificationHealth(){const db=await v2db();await db.command({ping:1});const [subscriptions,jobs]=await Promise.all([db.collection('customer-web-push').estimatedDocumentCount(),db.collection('announcements').aggregate([{$match:{'customerPush.state':{$exists:true}}},{$group:{_id:'$customerPush.state',count:{$sum:1},accepted:{$sum:{$ifNull:['$customerPush.accepted',0]}},failed:{$sum:{$ifNull:['$customerPush.failed',0]}}}}],{maxTimeMS:10000}).toArray()]);return {database:true,customerPushEnabled:customerPushConfig().enabled,subscriptions,jobs};}
