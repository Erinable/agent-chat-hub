'use strict';
// Synthetic HTTP server for pinned public V2.6.7 API shapes. No OpenCode process.
const http=require('node:http'),assert=require('node:assert/strict'),fs=require('node:fs');
const {DENY,VERSION}=require('../../src/adapters/opencode-v2');
const PASSWORD='synthetic-opencode-password',AGENT='hub-reply-fixture',PROVIDER='fixture-provider',MODEL='fixture-model',PID=424242;
const MODE={id:MODEL,providerID:PROVIDER},AUTH='Basic '+Buffer.from('opencode:'+PASSWORD).toString('base64');
async function fakeOpenCode({onMutation=()=>{}}={}){
 let phase='queued',session=null,queued=null,creates=0,prompts=0,waits=0,historyReads=0,origin;
 const handles=[];
 function reply(res,status,data){res.writeHead(status,status===204?{}:{'content-type':'application/json'});res.end(status===204?undefined:JSON.stringify(data));}
 function sessionInfo(){
  const p=phase,hasPrompt=!!queued,done=hasPrompt&&['ready','wrong-nonce','echo','stale','foreign-user','tool','partial','truncated','rewind','paged','changing','wrong-assistant-model','wrong-agent','wrong-digest','wrong-user-id','missing-idle','wrong-session-policy','wrong-session-location','wrong-session-id','failed','interrupted','snapshot-files','duplicate','wrong-idle','old-idle','new-busy'].includes(p);
  return {...session,time:{created:100,updated:done?104:hasPrompt?101:100,...(done?{idle:p==='old-idle'?103:104,...(p==='new-busy'?{busy:105}:{})}:{})},...(done?{outcome:p==='failed'?'failed':p==='interrupted'?'interrupted':'succeeded'}:{}),...(p==='wrong-session-policy'&&hasPrompt?{permissions:[]}:{}),...(p==='wrong-session-location'&&hasPrompt?{location:{directory:'/foreign'}}:{}),...(p==='wrong-session-id'&&hasPrompt?{id:'ses_foreign'}:{})};
 }
 function rows(){
  if(!queued)return [];
  if(phase==='queued'||phase==='empty-after-wait')return [];
  const user={id:queued.id,type:'user',time:{created:101},text:queued.text,metadata:queued.metadata};
  const result=JSON.stringify({correlation:phase==='wrong-nonce'?'foreign':queued.metadata.hub_job,reply:phase==='echo'?PASSWORD:'opencode fixture final'});
  const assistant={id:'msg_fixture_assistant',type:'assistant',time:{created:102,completed:103},agent:AGENT,model:MODE,content:[{type:'reasoning',text:'private reasoning fixture'},{type:'text',text:result}],finish:'stop'};
  const idle={id:'msg_fixture_idle',type:'idle',time:{created:104},outcome:'succeeded'};
  if(phase==='wait-no-reply'||phase==='running')return [user];
  if(phase==='stale')return [{...assistant,time:{created:100,completed:100}},user];
  if(phase==='foreign-user')return [user,{...user,id:'msg_foreign_user'},assistant,idle];
  if(phase==='wrong-digest')user.text='foreign';
  if(phase==='wrong-user-id')user.id='msg_foreign';
  if(phase==='tool')assistant.content.push({type:'tool'});
  if(phase==='truncated')assistant.finish='length';
  if(phase==='partial')delete assistant.time.completed;
  if(phase==='wrong-assistant-model')assistant.model={id:'other',providerID:PROVIDER};
  if(phase==='wrong-agent')assistant.agent='other';
  if(phase==='snapshot-files')assistant.snapshot={files:['changed.txt']};
  if(phase==='duplicate')return [user,assistant,{...assistant,id:'msg_fixture_duplicate'},idle];
  if(phase==='missing-idle')return [user,assistant];
  if(phase==='wrong-idle')idle.outcome='failed';
  if(phase==='changing'&&historyReads>1)assistant.content[1].text=JSON.stringify({correlation:queued.metadata.hub_job,reply:'changed'});
  return [user,assistant,idle];
 }
 const server=http.createServer(async(req,res)=>{
  try{
   const u=new URL(req.url,origin),p=u.pathname;
   if(req.headers.authorization!==AUTH){if(phase==='unprotected'&&p==='/api/info')return reply(res,200,{version:VERSION,pid:PID,urls:[],paths:{tmp:'/tmp'}});return reply(res,401,{error:'auth'});}
   handles.push(req.method+' '+p);
   let body;const chunks=[];for await(const c of req)chunks.push(c);if(chunks.length)body=JSON.parse(Buffer.concat(chunks));
   if(p==='/api/info')return reply(res,200,{version:phase==='wrong-version'?'1.9.0':VERSION,pid:phase==='wrong-pid'?999:PID,urls:[origin],paths:{tmp:'/tmp/fixture'}});
   if(p==='/api/location'||p==='/api/agent/'+AGENT||p==='/api/model'){
    const directory=u.searchParams.get('location[directory]');assert(directory&&fs.statSync(directory).isDirectory());const location={directory};
    if(p==='/api/location')return reply(res,200,{directory,project:{id:'fixture',directory,canonical:directory}});
    if(p==='/api/model')return reply(res,200,{location,data:[{id:phase==='fuzzy'?'fixture-model-other':MODEL,providerID:PROVIDER,enabled:true,status:'active'}]});
    return reply(res,200,{location,data:{id:AGENT,model:MODE,mode:'primary',steps:1,permissions:phase==='unsafe-agent'?[]:DENY}});
   }
   if(p==='/api/session'&&req.method==='POST'){
    onMutation('create',body);creates++;assert(!session);assert.deepEqual(body.permissions,DENY);assert.deepEqual(body.model,MODE);assert.equal(body.agent,AGENT);assert(!body.parentID);assert.equal(fs.statSync(body.location.directory).mode&0o777,0o700);assert.deepEqual(fs.readdirSync(body.location.directory),[]);
    session={...body,projectID:'fixture-project',cost:0,tokens:{},time:{created:100,updated:100}};
    if(phase==='lose-create'){req.socket.destroy();return;}return reply(res,200,{data:sessionInfo()});
   }
   if(p==='/api/session/active')return reply(res,200,{data:queued&&phase==='running'?{[session.id]:{type:'running'}}:{}});
   assert(session,'unexpected session request');const base='/api/session/'+session.id,wait='/api/experimental/session/'+session.id+'/wait';
   if(p===wait&&req.method==='POST'){waits++;return reply(res,phase==='wait-unavailable'?503:204);}
   assert(p===base||p.startsWith(base+'/'));const suffix=p.slice(base.length);
   if(suffix===''&&req.method==='GET')return reply(res,200,{data:sessionInfo()});
   if(suffix==='/prompt'&&req.method==='POST'){
    onMutation('prompt',body);prompts++;assert(!queued);assert.equal(body.delivery,'queue');assert.equal(body.resume,true);assert.deepEqual(body.files,[]);assert.deepEqual(body.agents,[]);assert.deepEqual(body.skills,[]);assert(!body.text.includes(PASSWORD));assert.equal(body.metadata.hub_job,session.metadata.hub_job);
    queued=body;if(phase==='lose-prompt'){req.socket.destroy();return;}
    return reply(res,200,{data:{id:body.id,sessionID:session.id,type:'user',time:{created:101},payload:{text:body.text,metadata:body.metadata},delivery:'queue'}});
   }
   if(suffix==='/permission'||suffix==='/form')return reply(res,200,{data:queued&&((phase==='permission'&&suffix==='/permission')||(phase==='form'&&suffix==='/form'))?[{id:'fixture-request'}]:[]});
   if(suffix==='/inbox')return reply(res,200,{data:queued&&phase==='queued'?[{id:queued.id,sessionID:session.id,type:'user',time:{created:101},payload:{text:queued.text},delivery:'queue'}]:[]});
   if(suffix==='/message'){
    assert.equal(u.searchParams.get('order'),'asc');assert.equal(u.searchParams.get('limit'),'20');if(queued)historyReads++;
    return reply(res,200,{data:rows(),cursor:{previous:null,next:queued&&phase==='paged'?'opaque-next':null}});
   }
   throw Error('unexpected fixture operation');
  }catch(e){reply(res,500,{error:'fixture assertion'});}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;
 return {origin,setPhase(p){phase=p;historyReads=0;},creates:()=>creates,prompts:()=>prompts,waits:()=>waits,handles,async close(){server.closeAllConnections();await new Promise(r=>server.close(r));}};
}
module.exports={fakeOpenCode,PASSWORD,AGENT,PROVIDER,MODEL,PID};
