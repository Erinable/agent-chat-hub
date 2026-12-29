'use strict';
// One-shot count-only long wait. Notifications are hints after synchronous
// SQLite transactions; only a fresh authorized durable snapshot is returned.
const {readProbeState}=require('./wake-probe');
const MAX_WAITERS=128,MAX_MS=25000,DEFAULT_MS=20000;
const decimal=s=>typeof s==='string'&&/^(0|[1-9][0-9]*)$/.test(s)&&Number.isSafeInteger(Number(s));
function createWakeWait({db,send}){
 const waiters=new Map(),queued=new Set();let closing=false;
 function remove(w){if(waiters.get(w.agentId)!==w)return false;waiters.delete(w.agentId);clearTimeout(w.timer);w.res.off('close',w.onClose);return true;}
 function finish(w,status,body){if(remove(w)&&!w.res.destroyed&&!w.res.writableEnded)send(w.res,status,body);}
 function check(w,timeout){
  if(waiters.get(w.agentId)!==w)return;
  try{const current=readProbeState(db,w.authorization);if(!current||current.agentId!==w.agentId)return finish(w,401,{error:'unauthorized'});
   if(current.snapshot.generation<w.after)return finish(w,409,{error:'generation ahead'});
   if(timeout||current.snapshot.generation>w.after)return finish(w,200,current.snapshot);
  }catch{return finish(w,500,{error:'wake wait unavailable'});}
 }
 function notify(agentId){if(closing||!waiters.has(agentId)||queued.has(agentId))return;queued.add(agentId);
  queueMicrotask(()=>{queued.delete(agentId);const w=waiters.get(agentId);if(w&&!closing)check(w,false);});
 }
 function handle(req,res,url){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='GET')return send(res,405,{error:'method not allowed'});
  if(closing)return send(res,503,{error:'wake wait unavailable'});
  const q=url.searchParams,after=q.get('after'),ms=q.get('wait_ms');
  if([...q.keys()].some(k=>!['after','wait_ms'].includes(k))||q.getAll('after').length!==1||q.getAll('wait_ms').length>1||!decimal(after)||(ms!==null&&(!decimal(ms)||Number(ms)<1||Number(ms)>MAX_MS)))return send(res,400,{error:'invalid wait parameters'});
  const current=readProbeState(db,req.headers.authorization);if(!current)return send(res,401,{error:'unauthorized'});
  const n=Number(after);if(current.snapshot.generation<n)return send(res,409,{error:'generation ahead'});
  if(current.snapshot.generation>n)return send(res,200,current.snapshot);
  if(waiters.has(current.agentId))return send(res,409,{error:'wake wait already active'});
  if(waiters.size>=MAX_WAITERS)return send(res,429,{error:'wake wait capacity'});
  const w={agentId:current.agentId,authorization:req.headers.authorization,after:n,res};
  w.onClose=()=>remove(w);waiters.set(w.agentId,w);res.once('close',w.onClose);
  w.timer=setTimeout(()=>check(w,true),ms===null?DEFAULT_MS:Number(ms));w.timer.unref();
  if(res.destroyed)remove(w);
  // No await between first snapshot and registration. Recheck anyway: a
  // separate process might have committed between those two SQLite reads.
  else check(w,false);
 }
 function close(){closing=true;queued.clear();for(const w of [...waiters.values()])finish(w,503,{error:'wake wait unavailable'});}
 return {handle,notify,close,count:()=>waiters.size};
}
module.exports={createWakeWait};
