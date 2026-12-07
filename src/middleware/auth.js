import jwt from 'jsonwebtoken';
import {findRecord} from '../repositories/jsonStore.js';
import {sessionVersion} from '../services/adminAccount.js';
import {cookieToken,sessionValid,trustedOrigin} from '../services/adminSessions.js';
export function tokenFor(user,session) {return jwt.sign({sid:session?.id,sub:user.id,sv:sessionVersion(user),role:user.role,branchIds:user.branchIds},process.env.JWT_SECRET,{expiresIn:'30d'});}
export async function auth(req,res,next) {
  const bearer=req.headers.authorization?.replace(/^Bearer /i,'');
  const kind=bearer?'native':'web';
  if(bearer&&req.headers.origin)return res.status(403).json({error:{message:'Browser sign-in required'}});
  const token=bearer||cookieToken(req.headers.cookie);
  if(kind==='web'&&(!trustedOrigin(req.headers.origin)&&req.headers.origin||(!['GET','HEAD','OPTIONS'].includes(req.method)&&(!trustedOrigin(req.headers.origin)||req.headers['x-dk-admin']!=='1'))))return res.status(403).json({error:{message:'Untrusted origin'}});
  try {
    if(!token)throw Error('Missing token');
    const payload=jwt.verify(token,process.env.JWT_SECRET,{algorithms:['HS256']});
    const user=await findRecord('users',{id:payload.sub,active:true});
    if(!await sessionValid(payload,user,kind,true))throw Error('Account inactive');
    req.user={...payload,role:user.role,branchIds:user.branchIds||[]};
    next();
  }catch {res.status(401).json({error:{code:'UNAUTHORIZED',message:'Valid login required'}})}
}
export function access(req,res,next) {
  if(req.user.role==='super_admin'||req.user.branchIds.includes(req.params.branchId)) return next();
  return res.status(403).json({error:{code:'FORBIDDEN',message:'Branch access denied'}});
}
export function manager(req,res,next) {
  if(['super_admin','owner','manager'].includes(req.user.role)) return next();
  return res.status(403).json({error:{code:'FORBIDDEN',message:'Manager role required'}});
}
