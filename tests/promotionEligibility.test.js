import test from 'node:test';
import assert from 'node:assert/strict';
import {eligiblePromotion as eligible} from '../src/services/promotionEligibility.js';
const p={enabled:true,startAt:'2026-12-01T00:00:00Z',endAt:'2026-12-31T00:00:00Z',branchIds:['a'],orderType:'both',minimum:50,maxDistanceKm:5,audience:'everyone',type:'free_product',gifts:[{branchId:'a',productId:'p'}]};
const c={branchId:'a',orderType:'delivery',subtotal:50,distanceKm:5,now:Date.parse('2026-12-10')};
for(const [name,patch,ctx,expected] of [['boundary',{}, {},true],['minimum',{}, {subtotal:49.99},false],['distance',{}, {distanceKm:5.01},false],['missing distance',{}, {distanceKm:null},false],['pickup ignores distance',{}, {orderType:'pickup',distanceKm:null},true],['branch isolation',{}, {branchId:'b'},false],['registered',{audience:'registered'}, {},false],['registered eligible',{audience:'registered'}, {customerId:'u'},true],['expired',{}, {now:Date.parse(p.endAt)},false],['disabled',{enabled:false},{},false],['missing gift',{gifts:[]},{},false],['pickup only',{orderType:'pickup'},{},false]])test(name,()=>assert.equal(eligible({...p,...patch},{...c,...ctx}),expected));
