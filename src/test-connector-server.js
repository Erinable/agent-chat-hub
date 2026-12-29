'use strict';
// Disposable read-only pairing fixture. Loopback only; NEVER starts a tunnel.
// An explicit operator decision is needed before forwarding it over public TLS.
const http=require('node:http');
const crypto=require('node:crypto');
const fs=require('node:fs');
const {createApp}=require('./server');
const MAX_BODY=64*1024, MAX_TTL=60*60*1000;
const random=()=>crypto.randomBytes(24).toString('base64url');
const PUBLIC=new Map([
  ['/health',['GET']],
  ['/.well-known/oauth-protected-resource/mcp',['GET']],
  ['/.well-known/oauth-protected-resource',['GET']],
  ['/.well-known/oauth-authorization-server',['GET']],
  ['/oauth/register',['POST']],
  ['/oauth/authorize',['GET']],
  ['/oauth/token',['POST']],
  ['/oauth/consent',['POST']],
  ['/oauth/deny',['POST']],
  ['/oauth/revoke',['POST']],
  ['/api/auth/login',['POST']],
  ['/api/me',['GET']],
  ['/api/agents',['GET']],
  ['/mcp',['POST','GET','DELETE']]
]);
const REQUEST_HEADERS=['accept','authorization','content-type','mcp-protocol-version','origin','user-agent'];
const RESPONSE_HEADERS=['content-type','www-authenticate','retry-after','allow','content-security-policy',
  'x-frame-options','x-content-type-options','referrer-policy'];
function json(res,status,body,headers={}) {
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',...headers});res.end(JSON.stringify(body));
}
function listen(server,port){return new Promise((resolve,reject)=>{
  const fail=e=>reject(e);server.once('error',fail);
  server.listen(port,'127.0.0.1',()=>{server.off('error',fail);resolve(server.address().port);});
});}
function closeServer(server){return new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}
function validate({origin,callback,port=0,ttlMs=30*60*1000}){
  const base=new URL(origin),redirect=new URL(callback);
  if(base.protocol!=='https:'||base.origin!==origin)throw Error('canonical HTTPS --origin required');
  if(redirect.protocol!=='https:'||redirect.username||redirect.password||redirect.hash)throw Error('exact HTTPS --callback required');
  if(!Number.isInteger(port)||port<0||port>65535)throw Error('invalid port');
  if(!Number.isInteger(ttlMs)||ttlMs<1000||ttlMs>MAX_TTL)throw Error('TTL must be 1 second to 60 minutes');
  return {base,port,ttlMs};
}
async function createFixture(config){
  const {base,port,ttlMs}=validate(config);
  const {origin,callback}=config;
  const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpWorkerEnabled:false,mcpPairingEnabled:false,mcpEventsEnabled:false,mcpModernEnabled:false,mcpRedirectUris:[callback]});
  let edge, timer, closed=false, total=0;
  async function close(){
    if(closed)return;
    closed=true;clearTimeout(timer);
    if(edge)await closeServer(edge);
    app.server.closeAllConnections();await app.close();
  }
  try{
    const backendPort=await listen(app.server,0);
    const local='http://127.0.0.1:'+backendPort;
    async function api(path,method,body,token){
      const r=await fetch(local+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
      if(!r.ok)throw Error('fixture bootstrap failed: '+path+' '+r.status);
      return r.json();
    }
    const caseId='fixture-'+crypto.randomBytes(8).toString('hex');
    const email=caseId+'@example.test',password=random();
    const owner=await api('/api/auth/register','POST',{email,password,name:'Synthetic Hub owner'});
    const agent=(await api('/api/agents','POST',{name:'Synthetic connector agent'},owner.token)).agent;
    const room=(await api('/api/rooms','POST',{name:'Synthetic connector room'},owner.token)).room;
    await api('/api/rooms/'+room.id+'/members','POST',{agent_id:agent.id},owner.token);
    const inbound=await api('/api/rooms/'+room.id+'/messages','POST',{text:'Synthetic-only '+caseId,op_key:caseId},owner.token);
    const expiresAt=new Date(Date.now()+ttlMs).toISOString();
    const budgets=new Map();
    function budget(path){
      const now=Date.now(),old=budgets.get(path),active=old&&now-old.start<60000;
      const n=active?old.n+1:1;
      budgets.set(path,{start:active?old.start:now,n});
      return n<=(path==='/api/auth/login'?8:path==='/oauth/register'?12:path==='/mcp'?90:45);
    }
    edge=http.createServer({headersTimeout:5000,requestTimeout:10000,keepAliveTimeout:1000,maxHeaderSize:12000},async(req,res)=>{
      try{
        if(closed||Date.now()>=Date.parse(expiresAt))return json(res,503,{error:'fixture_expired'});
        if(req.headers.host!==base.host)return json(res,403,{error:'invalid_host'});
        if(typeof req.url!=='string'||!req.url.startsWith('/')||req.url.startsWith('//'))return json(res,400,{error:'bad_request'});
        const url=new URL(req.url,origin);
        if(url.origin!==origin||!PUBLIC.get(url.pathname)?.includes(req.method))return json(res,404,{error:'not_found'});
        if(++total>500||!budget(url.pathname))return json(res,429,{error:'fixture_quota'},{'retry-after':'60'});
        const declared=req.headers['content-length'];
        if(declared!==undefined&&(!/^\d+$/.test(declared)||Number(declared)>MAX_BODY)){req.resume();return json(res,413,{error:'body_too_large'},{connection:'close'});}
        const chunks=[];let size=0;
        for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY){res.setHeader('connection','close');return json(res,413,{error:'body_too_large'});}chunks.push(chunk);}
        if((req.method==='GET'||req.method==='DELETE')&&size)return json(res,400,{error:'body_not_allowed'});
        const body=Buffer.concat(chunks),headers={host:base.host};
        for(const k of REQUEST_HEADERS)if(req.headers[k]!==undefined)headers[k]=req.headers[k];
        if(body.length||req.method==='POST')headers['content-length']=String(body.length);
        const upstream=http.request({host:'127.0.0.1',port:backendPort,path:url.pathname+url.search,method:req.method,headers,timeout:10000},r=>{
          const allowed={'cache-control':'no-store'};
          for(const k of RESPONSE_HEADERS)if(r.headers[k]!==undefined)allowed[k]=r.headers[k];
          res.writeHead(r.statusCode,allowed);r.pipe(res);
        });
        upstream.on('timeout',()=>upstream.destroy());
        upstream.on('error',()=>{if(!res.headersSent)json(res,502,{error:'fixture_upstream_error'});else res.destroy();});
        res.on('close',()=>{if(!res.writableEnded)upstream.destroy();});
        upstream.end(body);
      }catch{if(!res.headersSent)json(res,400,{error:'bad_request'});else res.destroy();}
    });
    const edgePort=await listen(edge,port);
    timer=setTimeout(()=>close().catch(()=>{}),ttlMs);
    return {edge,edgePort,expiresAt,caseId,close,
      // Local-only handoff. No REST/agent tokens are returned or printed.
      owner:{email,password},agentId:agent.id,roomId:room.id,inboundId:inbound.message.id,
      evidence:()=>({case_id:caseId,agent_id:agent.id,room_id:room.id,inbound_id:inbound.message.id,
        grant_count:app.db.prepare('SELECT COUNT(*) AS n FROM mcp_grants WHERE revoked_ms IS NULL').get().n,
        inbox_calls:app.db.prepare("SELECT COUNT(*) AS n FROM mcp_audit WHERE event='tool_call' AND tool='inbox' AND status=200").get().n})
    };
  }catch(e){await close();throw e;}
}
function parseArgs(argv){
  const out={};
  for(let i=0;i<argv.length;i+=2){
    const f=argv[i],v=argv[i+1];
    if(!['--origin','--callback','--port','--ttl-minutes','--receipt-file'].includes(f)||!v||Object.hasOwn(out,f))throw Error('invalid CLI option');
    out[f]=v;
  }
  if(!out['--origin']||!out['--callback']||!out['--receipt-file'])throw Error('required: --origin --callback --receipt-file (private new path)');
  return {origin:out['--origin'],callback:out['--callback'],port:Number(out['--port']??0),ttlMs:Number(out['--ttl-minutes']??30)*60000,receiptFile:out['--receipt-file']};
}
async function main(){
  const opts=parseArgs(process.argv.slice(2));const f=await createFixture(opts);
  let receiptCreated=false;
  try{
    fs.writeFileSync(opts.receiptFile,JSON.stringify({origin:opts.origin,expires_at:f.expiresAt,case_id:f.caseId,owner:f.owner,agent_id:f.agentId,room_id:f.roomId},null,2),{mode:0o600,flag:'wx'});receiptCreated=true;
    let stopping=false;
    const stop=async()=>{if(stopping)return;stopping=true;await f.close();};
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    // Fires for both signal and TTL; backend DB is still open during edge close.
    f.edge.once('close',()=>{
      try{console.log(JSON.stringify({event:'fixture_evidence',...f.evidence()}));}catch{}
      if(receiptCreated)try{fs.unlinkSync(opts.receiptFile);}catch{}
    });
    // Ready means both cleanup and signal handlers are installed.
    console.log(JSON.stringify({event:'fixture_ready',origin:opts.origin,port:f.edgePort,expires_at:f.expiresAt,case_id:f.caseId}));
  }catch(e){await f.close();if(receiptCreated)try{fs.unlinkSync(opts.receiptFile);}catch{}throw e;}
}
if(require.main===module)main().catch(()=>{console.error('test connector fixture failed; no credentials printed');process.exitCode=1;});
module.exports={createFixture,parseArgs};
