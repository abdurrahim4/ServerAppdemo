import {initCustomerPush} from './services/customerPush.js';
import {initAdminPush} from './services/adminPush.js';
import {initCustomerAccounts} from './customerAccounts.js';
import {initOrderPush} from './services/orderPush.js';
import 'dotenv/config';
import http from 'node:http';
import {Server} from 'socket.io';
import jwt from 'jsonwebtoken';
import {createApp} from './app.js';
import {initAdminSessions,sessionValid,cookieToken,trustedOrigin} from './services/adminSessions.js';
import {findRecord,list, getOrderPage, initStorage, closeStorage, storageMode} from './repositories/jsonStore.js';
if(!process.env.JWT_SECRET||process.env.JWT_SECRET.length<32)throw Error('Set JWT_SECRET (at least 32 characters) in .env');

const server=http.createServer(createAppProxy);
// Attach Express exactly once; Socket.IO installs its own Engine.IO request routing.
let appHandler;
function createAppProxy(req,res){return appHandler(req,res);}
const io=new Server(server,{cors:{origin:(origin,cb)=>cb(null,!!origin&&trustedOrigin(origin)),credentials:true},allowRequest:(req,cb)=>cb(null,!req.headers.origin||trustedOrigin(req.headers.origin))});
appHandler=createApp(io);
io.use(async(socket,next)=>{
 try {const kind=socket.handshake.auth?.token?'native':'web';if(kind==='native'&&socket.handshake.headers.origin)throw Error('Origin');if(kind==='web'&&!trustedOrigin(socket.handshake.headers.origin))throw Error('Origin');const user=jwt.verify(socket.handshake.auth?.token||cookieToken(socket.handshake.headers.cookie),process.env.JWT_SECRET,{algorithms:['HS256']});const dbUser=await findRecord('users',{id:user.sub,active:true});if(!await sessionValid(user,dbUser,kind))throw Error('Unauthorized');socket.data.user=dbUser;socket.data.session=user;socket.data.kind=kind;next();}
 catch {next(new Error('Unauthorized'));}
});
io.on('connection',async socket=>{
 const user=socket.data.user;
 socket.join(`account:${user.id}`);
 if(socket.data.session.sid)socket.join(`session:${socket.data.session.sid}`);
 const expiry=setTimeout(()=>socket.disconnect(true),Math.min(2147483647,Math.max(0,socket.data.session.exp*1000-Date.now())));expiry.unref();socket.on('disconnect',()=>clearTimeout(expiry));
 try{if(!await sessionValid(socket.data.session,await findRecord('users',{id:user.id,active:true}),socket.data.kind)){socket.disconnect(true);return;}}catch{socket.disconnect(true);return;}
 if(!socket.connected)return;
 const check=setInterval(async()=>{try{if(!await sessionValid(socket.data.session,await findRecord('users',{id:user.id,active:true}),socket.data.kind,true))socket.disconnect(true);}catch{socket.disconnect(true);}},60000);check.unref();socket.on('disconnect',()=>clearInterval(check));
 for(const branchId of user.branchIds)socket.join(`branch:${branchId}`);
 if(user.role==='super_admin')list('branches').then(branches=>branches.forEach(b=>socket.join(`branch:${b.id}`))).catch(console.error);
 socket.on('orders:sync',async ({branchId}={},reply)=>{
  if(typeof reply!=='function')return;
  try{if(!await sessionValid(socket.data.session,await findRecord('users',{id:user.id,active:true}),socket.data.kind)){socket.disconnect(true);return;}}catch{socket.disconnect(true);return;}
  if(user.role!=='super_admin'&&!user.branchIds.includes(branchId))return reply({error:'Forbidden'});
  const result=await getOrderPage(branchId,{limit:100});reply({data:result.data});
 });
});

await initStorage();
await initAdminSessions();
await initCustomerAccounts();
await initOrderPush();
await initAdminPush();
await initCustomerPush();
const port=Number(process.env.PORT||5000);server.listen(port,()=>console.log(`Delta Kebab (${storageMode()}) API: http://localhost:${port}`));
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{io.close();server.close(async()=>{await closeStorage();process.exit(0);});setTimeout(()=>process.exit(1),5000).unref();});
