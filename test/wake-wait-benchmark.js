'use strict';
// One isolated local benchmark, no installed listener, provider or model.
const {createApp}=require('../src/server'),assert=require('node:assert/strict'),{performance}=require('node:perf_hooks');
(async()=>{const app=createApp({dbPath:':memory:',workerIntervalMs:0,wakeWaitEnabled:true});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+app.server.address().port;
 const api=async(path,token,body)=>{const r=await fetch(url+path,{method:body===undefined?'GET':'POST',headers:{...(token?{authorization:'Bearer '+token}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});assert(r.ok);return r.json()};
 try{const o=await api('/api/auth/register',null,{email:'fixture@example.test',name:'fixture',password:'fixture-pass'}),a=await api('/api/agents',o.token,{name:'fixture'}),r=(await api('/api/rooms',o.token,{name:'fixture'})).room;
 await api(`/api/rooms/${r.id}/members`,o.token,{agent_id:a.agent.id});const {probe_token:t}=await api(`/api/agents/${a.agent.id}/wake-probe`,o.token,{});let gen=(await api('/api/wake/probe',t)).generation;const samples=[];
 for(let i=0;i<55;i++){const wait=api(`/api/wake/wait?after=${gen}&wait_ms=1000`,t);const deadline=performance.now()+1000;while(!app.pendingWakeWaits()){assert(performance.now()<deadline);await new Promise(r=>setImmediate(r));}
  const start=performance.now();const post=api(`/api/rooms/${r.id}/messages`,o.token,{text:'fixture',op_key:'bench'+i});const snap=await wait;const elapsed=performance.now()-start;await post;assert.deepEqual(snap,{generation:gen+1,pending_count:i+1});gen=snap.generation;if(i>=5)samples.push(elapsed);
 }
 samples.sort((a,b)=>a-b);const p=x=>Number(samples[Math.ceil(samples.length*x)-1].toFixed(3));console.log(JSON.stringify({samples:samples.length,scope:'loopback REST post start to wait response parsed; 5 warmup excluded; pending grows 6..55',p50_ms:p(.5),p95_ms:p(.95),max_ms:p(1)}));
 }finally{await app.close();}})().catch(e=>{console.error(e.message);process.exitCode=1;});
