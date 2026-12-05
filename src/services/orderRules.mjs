const zone='Europe/Warsaw';
const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:zone,weekday:'long',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export const warsawLabel=value=>new Intl.DateTimeFormat('pl-PL',{timeZone:zone,dateStyle:'medium',timeStyle:'short'}).format(new Date(value));
const parts=value=>Object.fromEntries(fmt.formatToParts(new Date(value)).map(p=>[p.type,p.value]));
const sameWarsawDay=(a,b)=>{const x=parts(a),y=parts(b);return x.year===y.year&&x.month===y.month&&x.day===y.day};
const days=['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const mins=v=>{const m=/^(\d{1,2}):(\d{2})$/.exec(String(v||''));return m&&+m[1]<24&&+m[2]<60?+m[1]*60 + +m[2]:null};
function eligible(branch,orderType){return branch&&branch.available!==false&&branch.active!==false&&(orderType==='pickup'||branch.deliveryEnabled!==false)}
function withinHours(branch,p){const day=days.indexOf(p.weekday.toLowerCase()),minute=+p.hour*60 + +p.minute;
 const schedule=branch.schedule||branch.openingHours;const legacy=branch.hours;
 if(!schedule&&!legacy)return false;
 for(const offset of [-1,0]){const i=(day+offset+7)%7;const raw=schedule?(Array.isArray(schedule)?schedule[i]:schedule[days[i]]||schedule[days[i].slice(0,3)]):legacy;if(!raw||raw.closed||raw.isClosed||raw.enabled===false||raw.open===false)continue;const a=mins(raw.openTime||raw.open||raw.from||raw.start),b=mins(raw.closeTime||raw.close||raw.to||raw.end);if(a===null||b===null||a===b)continue;if(minute>=a+offset*1440&&minute<b+offset*1440+(b<a?1440:0))return true;}
 return false;
}
export function validSlot(branch,value,now=Date.now(),orderType='delivery'){const at=Date.parse(value);return !!(eligible(branch,orderType)&&Number.isFinite(at)&&at>=now+3600000&&at%60000===0&&sameWarsawDay(at,now)&&withinHours(branch,parts(at)));}
export function slots(branch,now=Date.now(),orderType='delivery'){const result=[];if(!eligible(branch,orderType))return result;const today=parts(now);for(let at=Math.ceil((now+3600000)/60000)*60000;at<=now+26*3600000;at+=60000){const p=parts(at);if(p.year!==today.year||p.month!==today.month||p.day!==today.day)break;if(withinHours(branch,p))result.push(new Date(at).toISOString())}return result;}
export const minimumMet=(type,total)=>type==='pickup'||Math.round(Number(total)*100)>=3000;

export const manualGroup=g=>['meat','sauce'].includes(g.type)||/mięs|mies|meat|protein|fleisch|sos|sauce|dip/i.test([g.id,typeof g.name==='string'?g.name:Object.values(g.name||{}).join(' ')].join(' '));
export const requiredMin=g=>manualGroup(g)&&Number(g.max)>0?Math.max(1,Number(g.min)||0):Number(g.min)||0;
