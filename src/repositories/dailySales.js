import {storageMode,v2db,list,warsawYesterdayStart} from './jsonStore.js';
export function salesWindow(day,now=new Date()){
 if(!['today','yesterday'].includes(day))throw Object.assign(new Error('Invalid day'),{status:400});
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Warsaw',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(x=>[x.type,x.value]));
 const midnight=offset=>warsawYesterdayStart(new Date(Date.UTC(+p.year,+p.month-1,+p.day+offset+1,12)));
 const offset=day==='today'?0:-1;return {from:midnight(offset),to:midnight(offset+1)};
}
export function summarizeGroups(groups){
 const out={cash:0,card:0,pickup:0,delivery:0,total:0,orders:0,otherPayment:0,otherType:0};
 for(const g of groups){const n=g.cents;out.total+=n;out.orders+=g.count;const p=g._id.payment,t=g._id.type;out[p==='cash_on_delivery'||p==='cod'?'cash':p==='card_on_delivery'?'card':'otherPayment']+=n;out[t==='pickup'?'pickup':t==='delivery'||t==null?'delivery':'otherType']+=n;}
 for(const k of Object.keys(out))if(k!=='orders')out[k]/=100;return out;
}
export async function dailySales(branchId,day,now=new Date()){
 const {from,to}=salesWindow(day,now);const filter={...(branchId===null?{}:{branchId}),status:'delivered',updatedAt:{$gte:from,$lt:to}};
 let groups;
 if(storageMode()==='mongodb-v2')groups=await (await v2db()).collection('orders').aggregate([{$match:filter},{$group:{_id:{payment:'$paymentMethod',type:'$orderType'},cents:{$sum:{$round:[{$multiply:['$total',100]},0]}},count:{$sum:1}}}],{maxTimeMS:10000}).toArray();
 else groups=(await list('orders')).filter(o=>(branchId===null||o.branchId===branchId)&&o.status==='delivered'&&o.updatedAt>=from&&o.updatedAt<to).map(o=>({_id:{payment:o.paymentMethod,type:o.orderType},cents:Math.round(o.total*100),count:1}));
 return {...summarizeGroups(groups),day,from,to,timeZone:'Europe/Warsaw',currency:'PLN'};
}
