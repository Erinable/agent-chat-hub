'use strict';
// Synthetic public SDK surface; no socket, provider process or real credentials.
const assert=require('node:assert/strict'),fs=require('node:fs');
const {OPTIONS}=require('../../src/adapters/paseo-sdk');
const PASSWORD='synthetic-daemon-password',SERVER='fixture-server',MODEL='fixture-model',URL='ws://127.0.0.1:6767/ws',DATE='2026-12-29T01:00:00Z',TURN='fixture-turn';
function fakePaseo({getPhase,getData,saveData,onCreate=()=>{},onClose=()=>{}}){
 return config=>{
  assert.deepEqual(config,{url:URL,password:PASSWORD,connectTimeoutMs:config.connectTimeoutMs,reconnect:{enabled:false}});
  let connected=false,reads=0;
  const phase=()=>getPhase();
  function snapshot(){
   const d=getData(),p=phase();assert(connected&&d);
   return {id:p==='wrong-agent'?'foreign':d.agentId,provider:'codex',model:p==='wrong-model'?'other':MODEL,cwd:p==='wrong-cwd'?'/foreign':d.cwd,labels:{hub_job:p==='wrong-label'?'other':d.idempotencyKey},options:p==='unsafe-options'?{...OPTIONS,sandbox_mode:'danger-full-access'}:OPTIONS,
    createdAt:DATE,updatedAt:p==='changing'&&reads>1?'2026-12-29T01:00:01Z':DATE,lastUserMessageAt:DATE,archivedAt:p==='archived'?DATE:null,status:p==='running'?'running':p==='failed'?'error':'idle',activeTurn:p==='running'?{turnId:TURN}:null,nextTurnPending:p==='queued',waitingOn:p==='background'?1:0,lastSettledTurnId:p==='unsettled'?null:TURN,
    pendingPermissions:p==='waiting'?[{id:'permission'}]:[],attentionReason:p==='waiting'?'permission':null};
  }
  const resultText=()=>JSON.stringify({correlation:phase()==='wrong-nonce'?'other':getData().idempotencyKey,reply:phase()==='echo'?PASSWORD:'paseo fixture final'});
  function ref(id){
   const d=getData();assert.equal(id,d.agentId);
   return {id,address:{agentId:id,serverId:SERVER},
    async refresh(){reads++;return phase()==='not-found'?null:{agent:snapshot(),project:null};},
    async waitForFinish(){return {status:phase()==='permission-result'?'permission':phase()==='timeout'?'timeout':'idle',final:snapshot(),error:null,lastMessage:phase()==='partial'?'partial':resultText()};},
    queue:{async list(){return {held:false,items:phase()==='queue-item'?[{id:'queued'}]:[]};}},
    timeline:{async refetch(opts){assert.equal(opts.projection,'projected');assert.equal(opts.limit,200);assert.equal(opts.wholeTurns,true);
     const entry=(seq,item,turnId=TURN)=>({provider:'codex',item,turnId,timestamp:DATE,seqStart:seq,seqEnd:seq,sourceSeqRanges:[],collapsed:[]});
     const entries=[entry(1,{type:'user_message',text:phase()==='wrong-prompt'?'foreign':d.prompt,clientMessageId:phase()==='wrong-message-id'?'wrong':d.clientMessageId}),entry(2,{type:'reasoning',text:'private thinking'}),entry(3,{type:'assistant_message',text:resultText()},phase()==='wrong-turn'?'other':TURN)];
     if(phase()==='tool')entries.splice(2,0,entry(3,{type:'tool_call',name:'bash'})),entries[3].seqStart=entries[3].seqEnd=4;
     if(phase()==='foreign-user')entries.push(entry(4,{type:'user_message',text:'another'}));
     if(phase()==='duplicate-answer')entries.push(entry(4,{type:'assistant_message',text:resultText()}));
     if(phase()==='side-effect')entries.push(entry(4,{type:'notification',level:'info',message:'unexpected'}));
     return {agentId:id,agent:snapshot(),projection:'projected',epoch:'epoch-fixture',reset:false,staleCursor:false,gap:phase()==='gap',hasOlder:phase()==='paged',hasNewer:false,retirements:phase()==='rewind'?[{seq:5,retireFromSeq:1}]:[],entries};
    }}
   };
  }
  return {async connect(){connected=true;},async close(){connected=false;onClose();},
   hosts:{async list(){assert(connected);return {self:{serverId:phase()==='wrong-host'?'foreign':SERVER},hosts:[]};}},
   providers:{
    async listModels(provider,opts){assert.equal(provider,'codex');assert.equal(fs.statSync(opts.cwd).mode&0o777,0o700);return {provider,models:[{id:phase()==='fuzzy'?'fixture-model-suffix':MODEL}],error:null};},
    async listControls(draft){assert.equal(draft.provider,'codex/'+MODEL);assert.deepEqual(draft.providerOptions,OPTIONS);return {provider:'codex',options:phase()==='unsafe-preflight'?{}:OPTIONS,error:null};}
   },
   agents:{async create(d){assert(connected);assert.equal(d.config.provider,'codex/'+MODEL);assert.deepEqual(d.config.options,OPTIONS);assert.deepEqual(d.config.toolPolicy,{preapproved:[],unmatched:'deny'});assert.deepEqual(d.config.mcpServers,{});assert.equal(d.outputSchema.properties.correlation.const,d.idempotencyKey);assert.equal(d.labels.hub_job,d.idempotencyKey);assert(!d.prompt.includes(PASSWORD));assert.equal(d.autoArchive,false);assert.equal(d.background,false);assert.deepEqual(fs.readdirSync(d.cwd),[]);onCreate(d);saveData(d);if(phase()==='lose')throw Error('synthetic response loss');return ref(d.agentId);},ref}
  };
 };
}
module.exports={fakePaseo,PASSWORD,SERVER,MODEL,URL};
