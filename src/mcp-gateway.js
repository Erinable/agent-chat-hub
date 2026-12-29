'use strict';
// D5/D6 opt-in connector and scoped worker tools, stateless 2025 MCP subset, OAuth authorization
// code with PKCE and public-client DCR. Runtime remains Node built-ins only.
// Explicit origin required. No provider deployment or newer-era claim.
const crypto = require('node:crypto');
const { tx } = require('./db');
const { createConnectorKeys } = require('./connector-keys');
const modern = require('./mcp-modern');
const { createMcpEvents,EVENT_SCOPE,EventRpcError,capable:eventCapable }=require('./mcp-events');

const SCOPE = 'messages:read'; // D5 metadata-only; never expand an existing grant
const WORKER_SCOPES = [SCOPE,'messages:body','messages:send','messages:ack'];
const SCOPE_LABELS={
  [SCOPE]:'View room names, counts and read/ACK cursors (not message contents)',
  'messages:body':'Read message contents in joined rooms; mark them read',
  'messages:send':'Send replies as the selected agent',
  'messages:ack':'Acknowledge handled messages and clear pending work',
  [EVENT_SCOPE]:'Subscribe to metadata-only pending inbox work notifications'
};
const DAY=86400e3, GRANT_MS=90*DAY, RETENTION_MS=30*DAY, CLIENT_IDLE_MS=7*DAY, MAX_CODE_FAILURES=5;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const ACCESS_SEC = 900, REFRESH_MS = 30 * 86400e3, CODE_MS = 300000, REQUEST_MS = 600000;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const token = prefix => prefix + crypto.randomBytes(32).toString('base64url');
const base64sha = value => crypto.createHash('sha256').update(value).digest('base64url');
const escapeHtml = v => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isRecord = o => !!o && typeof o === 'object' && !Array.isArray(o);
const isLoopback = h => ['127.0.0.1','localhost','[::1]'].includes(h);
const scopeSet = s => typeof s==='string'?new Set(s.split(' ')):new Set();
const isVerifier = s => typeof s === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(s);
const isChallenge = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);
const secretString = s => typeof s === 'string' && s.length > 0 && s.length <= 256;
const rawBearer = req => /^Bearer ([A-Za-z0-9_-]{1,256})$/i.exec(req.headers.authorization || '')?.[1];
const int = (v,min,max=Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v)&&v>=min&&v<=max;
const schemaInt = (minimum,maximum=Number.MAX_SAFE_INTEGER)=>({type:'integer',minimum,maximum});
const schemaString = maxLength=>({type:'string',minLength:1,maxLength});
const objectSchema=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const TOOL_DEFS = [
  {scope:SCOPE,name:'inbox',description:'List the bound agent’s rooms and pending/unread counts. Does not acknowledge or advance read cursors.',
   inputSchema:objectSchema({}),annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
   validate:a=>Object.keys(a).length===0},
  {scope:'messages:body',name:'read_messages',description:'Read a contiguous page of messages in a joined room. Advances read cursor, not ACK. Start at last acknowledged or earlier sequence; never skip unread messages.',
   inputSchema:objectSchema({room_id:schemaInt(1),after:schemaInt(0),limit:schemaInt(1,50)},['room_id']),
   annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
   validate:a=>int(a.room_id,1)&&(a.after===undefined||int(a.after,0))&&(a.limit===undefined||int(a.limit,1,50))},
  {scope:'messages:send',name:'reply',description:'Reply to a read message in a joined room. Reuse the same op_key for a retry; returns the committed message.',
   inputSchema:objectSchema({room_id:schemaInt(1),reply_to_seq:schemaInt(1),text:schemaString(16000),op_key:schemaString(128)},['room_id','reply_to_seq','text','op_key']),
   annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true},
   validate:a=>int(a.room_id,1)&&int(a.reply_to_seq,1)&&typeof a.text==='string'&&a.text.trim().length>0&&a.text.length<=16000&&typeof a.op_key==='string'&&a.op_key.trim().length>0&&a.op_key.length<=128},
  {scope:'messages:ack',name:'ack',description:'Acknowledge only the successfully handled contiguous prefix of a room. Cannot exceed the read cursor or room end; monotonic.',
   inputSchema:objectSchema({room_id:schemaInt(1),seq:schemaInt(0)},['room_id','seq']),
   annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
   validate:a=>int(a.room_id,1)&&int(a.seq,0)}
];
function publicTool({scope,validate,...tool}){return tool;}
function checkedArgs(tool,args){
  if(args===undefined)args={};
  return isRecord(args)&&Object.keys(args).every(k=>Object.hasOwn(tool.inputSchema.properties,k))&&tool.validate(args)?args:null;
}


function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_clients (
      client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL,
      redirects TEXT NOT NULL, created_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_requests (
      request_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES mcp_clients(client_id),
      redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, state TEXT,
      expiry_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_grants (
      id INTEGER PRIMARY KEY, client_id TEXT NOT NULL REFERENCES mcp_clients(client_id),
      agent_id INTEGER NOT NULL REFERENCES agents(id), resource TEXT NOT NULL,
      scope TEXT NOT NULL, created_ms INTEGER NOT NULL, revoked_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS mcp_codes (
      code_hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES mcp_grants(id),
      redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, expiry_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_access (
      token_hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES mcp_grants(id), expiry_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_refresh (
      token_hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES mcp_grants(id),
      expiry_ms INTEGER NOT NULL, used_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS mcp_grant_agent ON mcp_grants(agent_id);
    CREATE TABLE IF NOT EXISTS mcp_audit (id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, event TEXT NOT NULL,
      grant_id INTEGER, tool TEXT, status INTEGER);
    CREATE INDEX IF NOT EXISTS mcp_audit_time ON mcp_audit(at_ms);
    CREATE TABLE IF NOT EXISTS mcp_ids (name TEXT PRIMARY KEY, last_id INTEGER NOT NULL);
  `);
  tx(db,()=>{
    for(const [table,column,ddl] of [
      ['mcp_clients','scope',"scope TEXT NOT NULL DEFAULT 'messages:read'"],
      ['mcp_requests','scope',"scope TEXT NOT NULL DEFAULT 'messages:read'"],
      ['mcp_codes','failed_attempts','failed_attempts INTEGER NOT NULL DEFAULT 0'],
      ['mcp_audit','room_id','room_id INTEGER'],
      ['mcp_audit','seq','seq INTEGER'],
      ['mcp_audit','message_id','message_id INTEGER'],
      ['mcp_audit','principal_type',"principal_type TEXT NOT NULL DEFAULT 'oauth'"],
      ['mcp_audit','principal_id','principal_id INTEGER']
    ]) if(!db.prepare('PRAGMA table_info('+table+')').all().some(c=>c.name===column))
      db.exec('ALTER TABLE '+table+' ADD COLUMN '+ddl);
    db.exec("INSERT OR IGNORE INTO mcp_ids SELECT 'grant',COALESCE(MAX(id),0) FROM mcp_grants");
  });
}

async function body(req, kind) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== kind) throw Error('wrong content type');
  const chunks=[]; let n=0;
  for await (const c of req) {n+=c.length;if(n>64*1024) throw Error('body too large');chunks.push(c);}
  const raw=Buffer.concat(chunks).toString('utf8');
  if(kind==='application/json') {const o=JSON.parse(raw);if(!isRecord(o)) throw Error('object required');return o;}
  const params=new URLSearchParams(raw), out=Object.create(null);
  for(const [key,value] of params){ if(Object.hasOwn(out,key)) throw Error('duplicate parameter');out[key]=value; }
  return out;
}
function json(res,status,value,headers={}) {
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff',...headers});
  res.end(JSON.stringify(value));
}
function oauthError(res,error,status=400){json(res,status,{error});}
function rpc(res,id,result,error,status=200) {
  json(res,status,{jsonrpc:'2.0',id,...(error?{error}:{result})});
}
function safeRedirect(uri,allowHttpLoopback) {
  if(typeof uri!=='string'||uri.length>2048) return false;
  try {const u=new URL(uri);return !u.username&&!u.password&&!u.hash&&
    !['code','state','error','error_description','iss'].some(k=>u.searchParams.has(k))&&
    (u.protocol==='https:'||(allowHttpLoopback&&u.protocol==='http:'&&isLoopback(u.hostname)));}
  catch{return false;}
}

// RFC 8252 loopback port exception. Match the raw, canonical literal host and
// allowlisted path; never use URL host/path normalization to expand the policy.
// This profile intentionally supports no callback query or percent-escapes.
function nativeLoopbackKey(uri) {
  if(typeof uri!=='string'||uri.length>2048)return null;
  const m=/^http:\/\/(127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?(\/[A-Za-z0-9._~/-]*)$/.exec(uri);
  if(!m||m[0]!==uri||Number(m[2]??80)>65535||m[3].includes('//')||m[3].split('/').some(x=>x==='.'||x==='..'))return null;
  return 'http://'+m[1]+m[3];
}
function createMcpGateway({db,origin,allowHttpLoopback=false,authenticateOwner,getInbox,callWorkerTool,workerEnabled=false,pairingEnabled=false,eventEnabled=false,eventKey,eventTransport,modernEnabled=false,redirectUris=[],nativeLoopbackRedirectUris=[]}) {
  const base=new URL(origin);
  if(base.origin!==origin||base.username||base.password||!safeRedirect(origin,allowHttpLoopback))
    throw Error('MCP_ORIGIN must be an HTTPS origin (loopback HTTP only with explicit test option)');
  const resource=origin+'/mcp', metadataUrl=origin+'/.well-known/oauth-protected-resource/mcp';
  const allowedScopes=[...(workerEnabled?WORKER_SCOPES:[SCOPE]),...(eventEnabled?[EVENT_SCOPE]:[])];
  if(!Array.isArray(redirectUris)||redirectUris.some(uri=>!safeRedirect(uri,allowHttpLoopback))) throw Error('invalid MCP_REDIRECT_URIS');
  if(!Array.isArray(nativeLoopbackRedirectUris)||nativeLoopbackRedirectUris.some(uri=>typeof uri!=='string'||nativeLoopbackKey(uri)!==uri)||new Set(nativeLoopbackRedirectUris).size!==nativeLoopbackRedirectUris.length)throw Error('invalid MCP_NATIVE_LOOPBACK_REDIRECT_URIS');
  if(!allowHttpLoopback&&!redirectUris.length&&!nativeLoopbackRedirectUris.length)throw Error('MCP_REDIRECT_URIS or native loopback callback allowlist required');
  const nativeAllowed=uri=>nativeLoopbackRedirectUris.includes(nativeLoopbackKey(uri));
  const redirectAllowed=uri=>nativeAllowed(uri)||(safeRedirect(uri,allowHttpLoopback)&&((!redirectUris.length&&!nativeLoopbackRedirectUris.length&&allowHttpLoopback)||redirectUris.includes(uri)));
  const registeredRedirect=(registered,uri)=>registered.includes(uri)||(nativeAllowed(uri)&&registered.some(r=>nativeLoopbackKey(r)===nativeLoopbackKey(uri)));
  function parseScope(value,fallback=SCOPE,permitted=allowedScopes){
    if(value==null||value==='')value=fallback;
    if(typeof value!=='string'||value.length>128)return null;
    const parts=value.split(/ +/);
    if(new Set(parts).size!==parts.length||parts.some(x=>!permitted.includes(x)))return null;
    if(parts.includes(EVENT_SCOPE)&&!parts.includes(SCOPE))return null;
    return [...WORKER_SCOPES,EVENT_SCOPE].filter(x=>parts.includes(x)).join(' ');
  }
  function scopeMatches(value,granted){return parseScope(value,granted,granted.split(' '))===granted;}

  migrate(db);
  const q=(sql,...p)=>db.prepare(sql).get(...p), qa=(sql,...p)=>db.prepare(sql).all(...p), run=(sql,...p)=>db.prepare(sql).run(...p);
  const client=id=>secretString(id)?q('SELECT * FROM mcp_clients WHERE client_id=?',id):null;
  const grant=id=>q(`SELECT g.*,a.name,a.owner_id,a.revoked_at AS agent_revoked FROM mcp_grants g
    JOIN agents a ON a.id=g.agent_id WHERE g.id=?`,id);
  const validGrant=g=>g&&g.revoked_ms===null&&!g.agent_revoked&&g.resource===resource&&parseScope(g.scope)===g.scope&&
    g.created_ms+GRANT_MS-Date.now()>=1000;
  const audit=(event,grantId=null,tool=null,status=null,meta={})=>run('INSERT INTO mcp_audit(at_ms,event,grant_id,tool,status,room_id,seq,message_id,principal_type,principal_id) VALUES(?,?,?,?,?,?,?,?,?,?)',Date.now(),event,grantId,tool,status,meta.room_id??null,meta.seq??null,meta.message_id??null,meta.principal_type??'oauth',meta.principal_id??grantId);
  const paired=pairingEnabled?createConnectorKeys({db,origin,parseScope,audit}):null;
  function oauthPrincipal(g){
    return {type:'agent',human:false,id:g.agent_id,name:g.name,owner_id:g.owner_id,grantId:g.id,credential_kind:'oauth',credential_id:g.id,scope:g.scope,expires_ms:g.created_ms+GRANT_MS};
  }
  const principalFor=(kind,id)=>{
    if(kind==='paired')return paired?.principalById(id)??null;
    if(kind==='oauth'){const g=grant(id);return validGrant(g)?oauthPrincipal(g):null;}
    return null;
  };
  const events=eventEnabled?createMcpEvents({db,key:eventKey,principalFor,transport:eventTransport}):null;
  // Cleanup is bounded by time and does not discard an active grant's used
  // refresh hashes (required for replay-family revocation).
  let lastPrune=0;
  function prune(t){
    if(t-lastPrune<60000)return;
    tx(db,()=>{
      run('DELETE FROM mcp_requests WHERE expiry_ms<=?',t);
      run('DELETE FROM mcp_codes WHERE expiry_ms<=? OR grant_id IN (SELECT id FROM mcp_grants WHERE revoked_ms IS NOT NULL OR created_ms<=?)',t,t-GRANT_MS);
      run('DELETE FROM mcp_access WHERE expiry_ms<=? OR grant_id IN (SELECT id FROM mcp_grants WHERE revoked_ms IS NOT NULL OR created_ms<=?)',t,t-GRANT_MS);
      run('DELETE FROM mcp_refresh WHERE (expiry_ms<=? AND used_ms IS NULL) OR grant_id IN (SELECT id FROM mcp_grants WHERE revoked_ms IS NOT NULL OR created_ms<=?)',t,t-GRANT_MS);
      run('DELETE FROM mcp_grants WHERE COALESCE(revoked_ms,created_ms+?)<=?',GRANT_MS,t-RETENTION_MS);
      run('DELETE FROM mcp_clients WHERE created_ms<=? AND NOT EXISTS (SELECT 1 FROM mcp_grants g WHERE g.client_id=mcp_clients.client_id) AND NOT EXISTS (SELECT 1 FROM mcp_requests r WHERE r.client_id=mcp_clients.client_id)',t-CLIENT_IDLE_MS);
      run('DELETE FROM mcp_audit WHERE at_ms<=?',t-RETENTION_MS);
    });
    lastPrune=t;
  }

  const makeTokens=(g,t)=>{
    const access=token('mca_'), refresh=token('mcr_');
    const absolute=g.created_ms+GRANT_MS, expiresIn=Math.min(ACCESS_SEC,Math.floor((absolute-t)/1000));
    run('INSERT INTO mcp_access VALUES(?,?,?)',hash(access),g.id,t+expiresIn*1000);
    run('INSERT INTO mcp_refresh VALUES(?,?,?,NULL)',hash(refresh),g.id,Math.min(t+REFRESH_MS,absolute));
    return {access_token:access,token_type:'Bearer',expires_in:expiresIn,refresh_token:refresh,scope:g.scope};
  };
  function getPrincipal(req){
    const raw=rawBearer(req);if(!raw)return null;
    if(raw.startsWith('hbk_'))return paired?.principal(raw)??null;
    if(!raw.startsWith('mca_'))return null;
    const a=q('SELECT * FROM mcp_access WHERE token_hash=?',hash(raw));
    if(!a||a.expiry_ms<=Date.now())return null;
    const g=grant(a.grant_id);if(!validGrant(g))return null;
    return oauthPrincipal(g);
  }
  // Bounded, conservative per socket-IP process-local throttle. Reverse proxy
  // must add its own per-IP quotas; never trust X-Forwarded-For here.
  const limits=new Map();
  function limitKey(key,t,max){
    const minute=Math.floor(t/60000);
    if(limits.size>2048) for(const [k,v] of limits) if(v.minute!==minute)limits.delete(k);
    if(!limits.has(key)&&limits.size>2048)return true;
    const old=limits.get(key);const count=old?.minute===minute?old.count+1:1;
    limits.set(key,{minute,count});return count>max;
  }
  function limited(req,path,t){return limitKey('ip:'+String(req.socket.remoteAddress)+'|'+path,t,path==='/oauth/register'?30:path==='/connector/pair'?20:path==='/mcp'?120:60);}
  function principalLimited(p,t){return limitKey(p.credential_kind+':'+p.credential_id+'|connector',t,90)||limitKey('agent:'+p.id+'|connector',t,120);}
  function visibleTools(p){return TOOL_DEFS.filter(t=>scopeSet(p.scope).has(t.scope)).map(publicTool);}
  function scopedCall(p,name,args){
    const tool=TOOL_DEFS.find(t=>t.name===name&&scopeSet(p.scope).has(t.scope));
    const checked=tool&&checkedArgs(tool,args);if(!tool||!checked)return null;
    const result=tool.name==='inbox'?{status:200,json:getInbox(p)}:callWorkerTool(p,tool.name,checked);
    try{
      const meta={principal_type:p.credential_kind,principal_id:p.credential_id};
      if(result.status<400&&tool.name!=='inbox'){
        meta.room_id=checked.room_id;
        if(tool.name==='read_messages')meta.seq=result.json.messages.at(-1)?.seq??null;
        if(tool.name==='reply'){meta.seq=result.json.message.seq;meta.message_id=result.json.message.id;}
        if(tool.name==='ack')meta.seq=result.json.last_acked_seq;
      }
      audit('tool_call',p.grantId,tool.name,result.status,meta);
    }catch{}
    return result;
  }
  function authenticateHuman(req){const p=authenticateOwner(req);return p?.type==='human'?p:null;}
  function authorizePage(res,requestId,c,requestedScope){
    const nonce=crypto.randomBytes(18).toString('base64');
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
      'x-frame-options':'DENY','x-content-type-options':'nosniff',
      'content-security-policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"});
    res.end(`<!doctype html><meta charset="utf-8"><title>Authorize Agent Chat Hub</title>
      <h1>Authorize Agent Chat Hub</h1><p>Client (self-declared): <strong>${escapeHtml(c.client_name)}</strong></p>
      <p>Redirect: ${escapeHtml(JSON.parse(c.redirects)[0])}</p><p>Requested permissions: ${escapeHtml(requestedScope)}. ${escapeHtml(requestedScope===SCOPE?'Read inbox metadata only.':'Grant only if you intend to permit the listed message operations on the selected agent’s joined rooms.')}</p>
      <ul>${requestedScope.split(' ').map(s=>'<li>'+escapeHtml(SCOPE_LABELS[s])+'</li>').join('')}</ul>
      <section id="login"><label>Email <input id="email" type="email"></label><label>Password <input id="password" type="password"></label><button id="signin">Sign in</button></section>
      <section id="consent" hidden><p id="signedIn"></p><label>Agent <select id="agents"></select></label><button id="approve">Allow requested access</button></section>
      <button id="deny">Cancel authorization</button><p id="status" role="status"></p>
      <script nonce="${nonce}">
      const id=${JSON.stringify(requestId)}, el=n=>document.getElementById(n);
      let session=localStorage.getItem('token')||'';
      async function call(url,method,data){const r=await fetch(url,{method,headers:{'content-type':'application/json',...(session?{authorization:'Bearer '+session}:{})},...(data===undefined?{}:{body:JSON.stringify(data)})});if(!r.ok)throw Error('Request failed: '+r.status);return r.json();}
      async function load(){if(!session)return;try{const me=await call('/api/me','GET');const a=await call('/api/agents','GET');el('signedIn').textContent='Signed in as '+me.principal.name;el('agents').replaceChildren();for(const agent of a.agents.filter(x=>!x.revoked_at)){const o=document.createElement('option');o.value=agent.id;o.textContent=agent.name+' (#'+agent.id+')';el('agents').append(o);}el('login').hidden=true;el('consent').hidden=false;el('approve').disabled=!el('agents').options.length;if(!el('agents').options.length)el('status').textContent='Create an agent in Hub first.';}catch{session='';el('login').hidden=false;}}
      el('signin').onclick=async()=>{try{const j=await call('/api/auth/login','POST',{email:el('email').value,password:el('password').value});el('password').value='';session=j.token;await load();}catch{el('status').textContent='Sign-in failed.';}};
      el('approve').onclick=async()=>{el('approve').disabled=true;try{const j=await call('/oauth/consent','POST',{request_id:id,agent_id:Number(el('agents').value)});location.assign(j.redirect);}catch{el('status').textContent='Authorization failed. Restart the connector sign-in.';el('approve').disabled=false;}};
      el('deny').onclick=async()=>{el('deny').disabled=true;try{const j=await call('/oauth/deny','POST',{request_id:id});location.assign(j.redirect);}catch{el('status').textContent='Authorization request expired.';}};
      load();
      </script>`);
  }
  async function handle(req,res,url){
    const p=url.pathname;
    const managed=p==='/mcp'||p.startsWith('/oauth/')||p.startsWith('/.well-known/oauth-')||p==='/api/mcp/grants'||p.startsWith('/api/connector/')||p.startsWith('/connector/');
    if(!managed)return false;
    const done=fn=>{fn();return true;};
    const fail=(error,status)=>done(()=>oauthError(res,error,status));
    // Host must match explicitly configured origin. No host-header-derived issuer.
    if(req.headers.host!==base.host|| (req.headers.origin&&req.headers.origin!==origin))return fail('invalid_request',403);
    let t=Date.now();
    if(limited(req,p,t))return done(()=>json(res,429,{error:'rate_limited'},{'retry-after':'60'}));
    try{
      prune(t);paired?.prune(t);
      if(p.startsWith('/api/connector/')||p.startsWith('/connector/')){
        if(!paired)return fail('not_found',404);
        const deliver=out=>done(()=>json(res,out.status,out.json));
        if(p==='/api/connector/pairings'&&req.method==='POST'){
          const b=await body(req,'application/json'),owner=authenticateHuman(req);
          if(!owner)return fail('owner_session_required',401);
          if(limitKey('owner:'+owner.id+'|pairing',Date.now(),10))return done(()=>json(res,429,{error:'rate_limited'},{'retry-after':'60'}));
          if(Object.keys(b).some(k=>!['agent_id','profile','scope'].includes(k)))return fail('invalid_pairing_request');
          return deliver(paired.issue(owner,b));
        }
        if(p==='/api/connector/keys'&&['GET','DELETE'].includes(req.method)){
          const owner=authenticateHuman(req);if(!owner)return fail('owner_session_required',401);
          return deliver(req.method==='GET'?paired.list(owner):paired.revoke(owner,Number(url.searchParams.get('id'))));
        }
        if(p==='/connector/pair'&&req.method==='POST'){
          const b=await body(req,'application/json');
          if(Object.keys(b).some(k=>!['code','profile'].includes(k)))return fail('invalid_or_expired_pairing');
          return deliver(paired.exchange(b));
        }
        if(['/connector/whoami','/connector/tools','/connector/call'].includes(p)){
          let actor=paired.principal(rawBearer(req));if(!actor)return fail('invalid_token',401);
          if(principalLimited(actor,t))return done(()=>json(res,429,{error:'rate_limited'},{'retry-after':'60'}));
          if(p==='/connector/whoami'&&req.method==='GET')return done(()=>json(res,200,{agent_id:actor.id,name:actor.name,profile:actor.profile,scope:actor.scope,key_id:actor.credential_id,expires_at:new Date(actor.expires_ms).toISOString()}));
          if(p==='/connector/tools'&&req.method==='GET')return done(()=>json(res,200,{tools:visibleTools(actor)}));
          if(p==='/connector/call'&&req.method==='POST'){
            const b=await body(req,'application/json');actor=paired.principal(rawBearer(req));
            if(!actor)return fail('invalid_token',401);
            if(Object.keys(b).some(k=>!['name','arguments'].includes(k)))return fail('invalid_tool_or_arguments');
            const out=scopedCall(actor,b.name,b.arguments);return out?deliver(out):fail('invalid_tool_or_arguments',403);
          }
        }
        return fail('not_found',404);
      }
      if(req.method==='GET'&&(p==='/.well-known/oauth-protected-resource/mcp'||p==='/.well-known/oauth-protected-resource'))
        return done(()=>json(res,200,{resource,authorization_servers:[origin],scopes_supported:allowedScopes,bearer_methods_supported:['header']}));
      if(req.method==='GET'&&p==='/.well-known/oauth-authorization-server')
        return done(()=>json(res,200,{issuer:origin,authorization_endpoint:origin+'/oauth/authorize',token_endpoint:origin+'/oauth/token',
          registration_endpoint:origin+'/oauth/register',revocation_endpoint:origin+'/oauth/revoke',
          response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
          token_endpoint_auth_methods_supported:['none'],revocation_endpoint_auth_methods_supported:['none'],
          code_challenge_methods_supported:['S256'],scopes_supported:allowedScopes,authorization_response_iss_parameter_supported:true}));
      if(p==='/oauth/register'&&req.method==='POST'){
        const b=await body(req,'application/json');
        const redirects=b.redirect_uris;
        if(!Array.isArray(redirects)||redirects.length<1||redirects.length>5||new Set(redirects).size!==redirects.length||
          !redirects.every(redirectAllowed))return fail('invalid_redirect_uri');
        const registeredScope=parseScope(b.scope,allowedScopes.join(' '));
        if((b.token_endpoint_auth_method??'none')!=='none'||!registeredScope||
          (b.grant_types!==undefined&&(!Array.isArray(b.grant_types)||!b.grant_types.includes('authorization_code')||!b.grant_types.every(v=>['authorization_code','refresh_token'].includes(v))))||
          (b.response_types!==undefined&&(!Array.isArray(b.response_types)||b.response_types.length!==1||b.response_types[0]!=='code')))
          return fail('invalid_client_metadata');
        const id=token('mcc_'), name=typeof b.client_name==='string'?b.client_name.slice(0,120):'Unnamed client';
        // Do not allow unbounded persistent registration storage.
        if(q('SELECT COUNT(*) AS n FROM mcp_clients').n>=10000)return fail('temporarily_unavailable',503);
        run('INSERT INTO mcp_clients(client_id,client_name,redirects,created_ms,scope) VALUES(?,?,?,?,?)',id,name,JSON.stringify(redirects),t,registeredScope);
        return done(()=>json(res,201,{client_id:id,client_name:name,client_id_issued_at:Math.floor(t/1000),redirect_uris:redirects,
          token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:registeredScope}));
      }
      if(p==='/oauth/authorize'&&req.method==='GET'){
        const a=Object.create(null);for(const [k,v] of url.searchParams){if(Object.hasOwn(a,k))return fail('invalid_request');a[k]=v;}
        const c=client(a.client_id);
        const requestedScope=c&&parseScope(a.scope,SCOPE,c.scope.split(' ').filter(x=>allowedScopes.includes(x)));
        if(!c||!requestedScope||!redirectAllowed(a.redirect_uri)||!registeredRedirect(JSON.parse(c.redirects),a.redirect_uri)||a.response_type!=='code'||
          a.code_challenge_method!=='S256'||!isChallenge(a.code_challenge)||a.resource!==resource||
          (a.state!==undefined&&a.state.length>1024)) return fail('invalid_request');
        const requestId=token('mcq_');
        run('DELETE FROM mcp_requests WHERE expiry_ms<=?',t);
        if(q('SELECT COUNT(*) AS n FROM mcp_requests').n>=10000)return fail('temporarily_unavailable',503);
        run('INSERT INTO mcp_requests(request_hash,client_id,redirect_uri,challenge,state,expiry_ms,scope) VALUES(?,?,?,?,?,?,?)',hash(requestId),c.client_id,a.redirect_uri,a.code_challenge,a.state??null,t+REQUEST_MS,requestedScope);
        // Show the exact selected callback, not the client's first registered callback.
        return done(()=>authorizePage(res,requestId,{...c,redirects:JSON.stringify([a.redirect_uri])},requestedScope));
      }
      if(p==='/oauth/deny'&&req.method==='POST'){
        const b=await body(req,'application/json');if(!secretString(b.request_id))return fail('invalid_request');
        const result=tx(db,()=>{
          const r=q('SELECT * FROM mcp_requests WHERE request_hash=?',hash(b.request_id));
          if(!r||r.expiry_ms<=Date.now()||!redirectAllowed(r.redirect_uri))return null;
          run('DELETE FROM mcp_requests WHERE request_hash=?',r.request_hash);
          const redirect=new URL(r.redirect_uri);redirect.searchParams.set('error','access_denied');redirect.searchParams.set('iss',origin);
          if(r.state!==null)redirect.searchParams.set('state',r.state);
          return {redirect:String(redirect)};
        });
        return result?done(()=>json(res,200,result)):fail('invalid_request');
      }
      if(p==='/oauth/consent'&&req.method==='POST'){
        const b=await body(req,'application/json');
        const owner=authenticateHuman(req);if(!owner)return fail('access_denied',401);
        if(!secretString(b.request_id)||!Number.isSafeInteger(b.agent_id))return fail('invalid_request');
        t=Date.now();
        const result=tx(db,()=>{
          const r=q('SELECT * FROM mcp_requests WHERE request_hash=?',hash(b.request_id));
          if(!r||r.expiry_ms<=Date.now()||!redirectAllowed(r.redirect_uri)||parseScope(r.scope)!==r.scope)return {error:'invalid_request',status:400};
          const a=q('SELECT id FROM agents WHERE id=? AND owner_id=? AND revoked_at IS NULL',b.agent_id,owner.id);
          if(!a)return {error:'access_denied',status:403};
          run('DELETE FROM mcp_requests WHERE request_hash=?',r.request_hash);
          // Re-consent replaces the prior grant for this exact client, agent and resource.
          run('UPDATE mcp_grants SET revoked_ms=? WHERE client_id=? AND agent_id=? AND resource=? AND revoked_ms IS NULL',t,r.client_id,a.id,resource);
          const id=q("UPDATE mcp_ids SET last_id=last_id+1 WHERE name='grant' RETURNING last_id").last_id;
          run('INSERT INTO mcp_grants(id,client_id,agent_id,resource,scope,created_ms) VALUES(?,?,?,?,?,?)',id,r.client_id,a.id,resource,r.scope,t);
          audit('grant_created',id,null,201);
          const code=token('mck_');run('INSERT INTO mcp_codes(code_hash,grant_id,redirect_uri,challenge,expiry_ms) VALUES(?,?,?,?,?)',hash(code),id,r.redirect_uri,r.challenge,t+CODE_MS);
          const redirect=new URL(r.redirect_uri);redirect.searchParams.set('code',code);redirect.searchParams.set('iss',origin);if(r.state!==null)redirect.searchParams.set('state',r.state);
          return {redirect:String(redirect)};
        });
        return result.error?fail(result.error,result.status):done(()=>json(res,200,result));
      }
      if(p==='/oauth/token'&&req.method==='POST'){
        const b=await body(req,'application/x-www-form-urlencoded');
        t=Date.now();
        if(!client(b.client_id)||req.headers.authorization||b.client_secret!==undefined)return fail('invalid_client',401);
        if(b.resource!==resource)return fail('invalid_target');
        if(limitKey('client:'+b.client_id+'|token',t,30))return done(()=>json(res,429,{error:'rate_limited'},{'retry-after':'60'}));
        const result=tx(db,()=>{
          if(b.grant_type==='authorization_code'){
            if(!secretString(b.code))return {error:'invalid_grant'};
            const c=q('SELECT * FROM mcp_codes WHERE code_hash=?',hash(b.code));
            if(!c)return {error:'invalid_grant'};
            const g=grant(c.grant_id);
            if(!validGrant(g)||g.client_id!==b.client_id||c.expiry_ms<=t||c.redirect_uri!==b.redirect_uri||!redirectAllowed(c.redirect_uri)||
              !scopeMatches(b.scope,g.scope))return {error:'invalid_grant'};
            if(!isVerifier(b.code_verifier)||c.challenge!==base64sha(b.code_verifier)){
              if(c.failed_attempts+1>=MAX_CODE_FAILURES)run('DELETE FROM mcp_codes WHERE code_hash=?',c.code_hash);
              else run('UPDATE mcp_codes SET failed_attempts=failed_attempts+1 WHERE code_hash=?',c.code_hash);
              audit('code_failed',g.id,null,400);return {error:'invalid_grant'};
            }
            run('DELETE FROM mcp_codes WHERE code_hash=?',c.code_hash);
            audit('code_exchanged',g.id,null,200);return makeTokens(g,t);
          }
          if(b.grant_type==='refresh_token'){
            if(!secretString(b.refresh_token))return {error:'invalid_grant'};
            const r=q('SELECT * FROM mcp_refresh WHERE token_hash=?',hash(b.refresh_token));
            if(!r)return {error:'invalid_grant'};
            const g=grant(r.grant_id);
            if(!validGrant(g)||g.client_id!==b.client_id||!scopeMatches(b.scope,g.scope))return {error:'invalid_grant'};
            if(r.used_ms!==null){run('UPDATE mcp_grants SET revoked_ms=? WHERE id=?',t,g.id);audit('refresh_reuse',g.id,null,400);return {error:'invalid_grant'};}
            if(r.expiry_ms<=t)return {error:'invalid_grant'};
            run('UPDATE mcp_refresh SET used_ms=? WHERE token_hash=?',t,r.token_hash);
            audit('refresh_rotated',g.id,null,200);return makeTokens(g,t);
          }
          return {error:'unsupported_grant_type'};
        });
        return result.error?fail(result.error):done(()=>json(res,200,result));
      }
      if(p==='/oauth/revoke'&&req.method==='POST'){
        const b=await body(req,'application/x-www-form-urlencoded');
        t=Date.now();
        if(!client(b.client_id)||req.headers.authorization||b.client_secret!==undefined)return fail('invalid_client',401);
        if(secretString(b.token)){
          const r=q('SELECT grant_id FROM mcp_access WHERE token_hash=? UNION SELECT grant_id FROM mcp_refresh WHERE token_hash=?',hash(b.token),hash(b.token));
          if(r&&run('UPDATE mcp_grants SET revoked_ms=? WHERE id=? AND client_id=? AND revoked_ms IS NULL',t,r.grant_id,b.client_id).changes)audit('client_revoked',r.grant_id,null,200);
        }
        return done(()=>json(res,200,{}));
      }
      if(p==='/api/mcp/grants'&&['GET','DELETE'].includes(req.method)){
        const owner=authenticateHuman(req);if(!owner)return fail('access_denied',401);
        if(req.method==='GET')return done(()=>json(res,200,{grants:qa(`SELECT g.id,g.agent_id,g.scope,g.created_ms,g.revoked_ms,c.client_name
          FROM mcp_grants g JOIN agents a ON a.id=g.agent_id JOIN mcp_clients c ON c.client_id=g.client_id WHERE a.owner_id=? ORDER BY g.id`,owner.id)}));
        const id=Number(url.searchParams.get('id'));if(!Number.isSafeInteger(id)||id<=0)return fail('invalid_request');
        const changed=run(`UPDATE mcp_grants SET revoked_ms=COALESCE(revoked_ms,?) WHERE id=? AND agent_id IN (SELECT id FROM agents WHERE owner_id=?)`,t,id,owner.id).changes;
        if(changed)audit('owner_revoked',id,null,200);
        return changed?done(()=>json(res,200,{revoked:true})):fail('not_found',404);
      }
      if(p==='/mcp'){
        let principal=getPrincipal(req);
        if(!principal)return done(()=>json(res,401,{error:'invalid_token'},{'www-authenticate':`Bearer resource_metadata="${metadataUrl}", scope="${allowedScopes.join(' ')}"`}));
        if(principalLimited(principal,t))return done(()=>json(res,429,{error:'rate_limited'},{'retry-after':'60'}));
        if(req.method!=='POST')return done(()=>json(res,405,{error:'method_not_allowed'},{allow:'POST'}));
        const accept=String(req.headers.accept||'').toLowerCase();
        if(!accept.includes('application/json')||!accept.includes('text/event-stream'))return fail('not_acceptable',406);
        const version=req.headers['mcp-protocol-version'];
        if(!modernEnabled&&version!==undefined&&!PROTOCOLS.includes(version))return fail('unsupported_protocol_version');
        const b=await body(req,'application/json');
        principal=getPrincipal(req);
        if(!principal)return done(()=>json(res,401,{error:'invalid_token'},{'www-authenticate':`Bearer resource_metadata="${metadataUrl}", scope="${allowedScopes.join(' ')}"`}));
        if(b.jsonrpc!=='2.0'||typeof b.method!=='string')return done(()=>rpc(res,null,null,{code:-32600,message:'Invalid Request'},400));
        const modernRequest=modernEnabled&&modern.isModernRequest(req.headers,b,PROTOCOLS);
        if(!Object.hasOwn(b,'id'))return modernRequest?done(()=>rpc(res,null,null,{code:-32600,message:'Notifications unsupported'},400)):done(()=>{res.writeHead(202,{'cache-control':'no-store'});res.end();});
        if(typeof b.id!=='string'&&!Number.isSafeInteger(b.id))return done(()=>rpc(res,null,null,{code:-32600,message:'Invalid Request'},400));
        const id=b.id;
        const versions=[modern.MODERN,...PROTOCOLS];
        let params=b.params;
        if(modernRequest){
          const checked=modern.validateModern(req.headers,b,versions);
          if(checked.error)return done(()=>rpc(res,id,null,checked.error,400));
          params=checked.args;
        }
        const success=(value,cache=false)=>done(()=>rpc(res,id,modernRequest?modern.result(value,cache):value));
        const methodNotFound=()=>done(()=>rpc(res,id,null,{code:-32601,message:'Method not found'},modernRequest?404:200));
        if(modernRequest&&b.method==='server/discover'){
          if(Object.keys(params).length)return done(()=>rpc(res,id,null,{code:-32602,message:'Invalid discovery arguments'},400));
          return done(()=>rpc(res,id,modern.discovery(versions,!!events&&eventCapable(principal))));
        }
        if(modernRequest&&['initialize','ping'].includes(b.method))return methodNotFound();
        if(modernRequest&&['tools/list','events/list'].includes(b.method)&&Object.keys(params).length)
          return done(()=>rpc(res,id,null,{code:-32602,message:'Invalid list arguments'},400));
        if(b.method==='initialize')return done(()=>rpc(res,id,{protocolVersion:PROTOCOLS.includes(b.params?.protocolVersion)?b.params.protocolVersion:PROTOCOLS[0],
          capabilities:{tools:{},...(events&&eventCapable(principal)?{events:{}}:{})},serverInfo:{name:'agent-chat-hub',version:'0.2.0'},instructions:'Only consented tools are listed. Inbox does not ACK; acknowledge only handled messages.'}));
        if(b.method==='ping')return done(()=>rpc(res,id,{}));
        if(events&&['events/list','events/subscribe','events/unsubscribe'].includes(b.method)){
          const current=getPrincipal(req);
          if(!current)return fail('invalid_token',401);
          try{
            const result=b.method==='events/list'?events.list(current):
              b.method==='events/subscribe'?await events.subscribe(current,params,()=>getPrincipal(req)):events.unsubscribe(current,params);
            return success(result);
          }catch(e){
            const error=e instanceof EventRpcError?e.rpc:{code:-32603,message:'Event operation failed'};
            return done(()=>rpc(res,id,null,error));
          }
        }
        if(b.method==='tools/list')return success({tools:visibleTools(principal)},true);
        if(b.method==='tools/call'){
          // Re-check after reading body: grant/agent may have been revoked while waiting.
          const current=getPrincipal(req);if(!current)return done(()=>json(res,401,{error:'invalid_token'},{'www-authenticate':`Bearer resource_metadata="${metadataUrl}", scope="${allowedScopes.join(' ')}"`}));
          const result=scopedCall(current,params?.name,params?.arguments);
          if(!result)return done(()=>rpc(res,id,null,{code:-32602,message:'Invalid tool or arguments'}));
          return success({content:[{type:'text',text:JSON.stringify(result.json)}],...(result.status>=400?{isError:true}:{})});
        }
        return methodNotFound();
      }
      return fail('not_found',404);
    }catch{return fail('invalid_request',400);}
  }
  return {events,handle};
}
module.exports={createMcpGateway};
