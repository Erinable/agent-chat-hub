'use strict';
// D5 connector-only gate: small stateless 2025 MCP subset, OAuth authorization
// code with PKCE and public-client DCR. Runtime remains Node built-ins only.
// Explicit origin required. No provider deployment or newer-era claim.
const crypto = require('node:crypto');
const { tx } = require('./db');

const SCOPE = 'messages:read';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const ACCESS_SEC = 900, REFRESH_MS = 30 * 86400e3, CODE_MS = 300000, REQUEST_MS = 600000;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const token = prefix => prefix + crypto.randomBytes(32).toString('base64url');
const base64sha = value => crypto.createHash('sha256').update(value).digest('base64url');
const escapeHtml = v => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isRecord = o => !!o && typeof o === 'object' && !Array.isArray(o);
const isLoopback = h => ['127.0.0.1','localhost','[::1]'].includes(h);
const scopeValid = s => s == null || s === '' || s === SCOPE;
const isVerifier = s => typeof s === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(s);
const isChallenge = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);
const secretString = s => typeof s === 'string' && s.length > 0 && s.length <= 256;
const rawBearer = req => /^Bearer ([A-Za-z0-9_-]{1,256})$/i.exec(req.headers.authorization || '')?.[1];
const TOOL = { name: 'inbox', description: 'List the bound agent’s rooms and pending/unread counts. Does not acknowledge or advance read cursors.',
  inputSchema: { type:'object', properties:{}, additionalProperties:false },
  annotations: { readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false } };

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
  `);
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

function createMcpGateway({db,origin,allowHttpLoopback=false,authenticateOwner,getInbox}) {
  const base=new URL(origin);
  if(base.origin!==origin||base.username||base.password||!safeRedirect(origin,allowHttpLoopback))
    throw Error('MCP_ORIGIN must be an HTTPS origin (loopback HTTP only with explicit test option)');
  const resource=origin+'/mcp', metadataUrl=origin+'/.well-known/oauth-protected-resource/mcp';
  migrate(db);
  const q=(sql,...p)=>db.prepare(sql).get(...p), qa=(sql,...p)=>db.prepare(sql).all(...p), run=(sql,...p)=>db.prepare(sql).run(...p);
  const client=id=>secretString(id)?q('SELECT * FROM mcp_clients WHERE client_id=?',id):null;
  const grant=id=>q(`SELECT g.*,a.name,a.owner_id,a.revoked_at AS agent_revoked FROM mcp_grants g
    JOIN agents a ON a.id=g.agent_id WHERE g.id=?`,id);
  const validGrant=g=>g&&!g.revoked_ms&&!g.agent_revoked&&g.resource===resource&&g.scope===SCOPE;
  const makeTokens=(g,t)=>{
    const access=token('mca_'), refresh=token('mcr_');
    run('INSERT INTO mcp_access VALUES(?,?,?)',hash(access),g.id,t+ACCESS_SEC*1000);
    run('INSERT INTO mcp_refresh VALUES(?,?,?,NULL)',hash(refresh),g.id,t+REFRESH_MS);
    return {access_token:access,token_type:'Bearer',expires_in:ACCESS_SEC,refresh_token:refresh,scope:SCOPE};
  };
  function getPrincipal(req){
    const raw=rawBearer(req);if(!raw||!raw.startsWith('mca_'))return null;
    const a=q('SELECT * FROM mcp_access WHERE token_hash=?',hash(raw));
    if(!a||a.expiry_ms<=Date.now())return null;
    const g=grant(a.grant_id);if(!validGrant(g))return null;
    return {type:'agent',human:false,id:g.agent_id,name:g.name,owner_id:g.owner_id};
  }
  // Bounded, conservative per socket-IP process-local throttle. Reverse proxy
  // must add its own per-IP quotas; never trust X-Forwarded-For here.
  const limits=new Map();
  function limited(req,path,t){
    const minute=Math.floor(t/60000), key=String(req.socket.remoteAddress)+'|'+path;
    if(limits.size>2048) for(const [k,v] of limits) if(v.minute!==minute)limits.delete(k);
    if(!limits.has(key)&&limits.size>2048)return true;
    const old=limits.get(key);const count=old?.minute===minute?old.count+1:1;
    limits.set(key,{minute,count});
    return count>(path==='/oauth/register'?30:path==='/mcp'?120:60);
  }
  function authenticateHuman(req){const p=authenticateOwner(req);return p?.type==='human'?p:null;}
  function authorizePage(res,requestId,c){
    const nonce=crypto.randomBytes(18).toString('base64');
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
      'x-frame-options':'DENY','x-content-type-options':'nosniff',
      'content-security-policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"});
    res.end(`<!doctype html><meta charset="utf-8"><title>Authorize Agent Chat Hub</title>
      <h1>Authorize Agent Chat Hub</h1><p>Client (self-declared): <strong>${escapeHtml(c.client_name)}</strong></p>
      <p>Redirect: ${escapeHtml(JSON.parse(c.redirects)[0])}</p><p>Permission: read agent inbox metadata only (${SCOPE}).</p>
      <section id="login"><label>Email <input id="email" type="email"></label><label>Password <input id="password" type="password"></label><button id="signin">Sign in</button></section>
      <section id="consent" hidden><p id="signedIn"></p><label>Agent <select id="agents"></select></label><button id="approve">Allow read access</button></section>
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
    const managed=p==='/mcp'||p.startsWith('/oauth/')||p.startsWith('/.well-known/oauth-')||p==='/api/mcp/grants';
    if(!managed)return false;
    const done=fn=>{fn();return true;};
    const fail=(error,status)=>done(()=>oauthError(res,error,status));
    // Host must match explicitly configured origin. No host-header-derived issuer.
    if(req.headers.host!==base.host|| (req.headers.origin&&req.headers.origin!==origin))return fail('invalid_request',403);
    const t=Date.now();
    if(limited(req,p,t))return done(()=>json(res,429,{error:'rate_limited'},{'retry-after':'60'}));
    try{
      if(req.method==='GET'&&(p==='/.well-known/oauth-protected-resource/mcp'||p==='/.well-known/oauth-protected-resource'))
        return done(()=>json(res,200,{resource,authorization_servers:[origin],scopes_supported:[SCOPE],bearer_methods_supported:['header']}));
      if(req.method==='GET'&&p==='/.well-known/oauth-authorization-server')
        return done(()=>json(res,200,{issuer:origin,authorization_endpoint:origin+'/oauth/authorize',token_endpoint:origin+'/oauth/token',
          registration_endpoint:origin+'/oauth/register',revocation_endpoint:origin+'/oauth/revoke',
          response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
          token_endpoint_auth_methods_supported:['none'],revocation_endpoint_auth_methods_supported:['none'],
          code_challenge_methods_supported:['S256'],scopes_supported:[SCOPE]}));
      if(p==='/oauth/register'&&req.method==='POST'){
        const b=await body(req,'application/json');
        const redirects=b.redirect_uris;
        if(!Array.isArray(redirects)||redirects.length<1||redirects.length>5||new Set(redirects).size!==redirects.length||
          !redirects.every(u=>safeRedirect(u,allowHttpLoopback)))return fail('invalid_redirect_uri');
        if((b.token_endpoint_auth_method??'none')!=='none'||!scopeValid(b.scope)||
          (b.grant_types!==undefined&&(!Array.isArray(b.grant_types)||!b.grant_types.includes('authorization_code')||!b.grant_types.every(v=>['authorization_code','refresh_token'].includes(v))))||
          (b.response_types!==undefined&&(!Array.isArray(b.response_types)||b.response_types.length!==1||b.response_types[0]!=='code')))
          return fail('invalid_client_metadata');
        const id=token('mcc_'), name=typeof b.client_name==='string'?b.client_name.slice(0,120):'Unnamed client';
        // Do not allow unbounded persistent registration storage.
        if(q('SELECT COUNT(*) AS n FROM mcp_clients').n>=10000)return fail('temporarily_unavailable',503);
        run('INSERT INTO mcp_clients VALUES(?,?,?,?)',id,name,JSON.stringify(redirects),t);
        return done(()=>json(res,201,{client_id:id,client_name:name,client_id_issued_at:Math.floor(t/1000),redirect_uris:redirects,
          token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:SCOPE}));
      }
      if(p==='/oauth/authorize'&&req.method==='GET'){
        const a=Object.create(null);for(const [k,v] of url.searchParams){if(Object.hasOwn(a,k))return fail('invalid_request');a[k]=v;}
        const c=client(a.client_id);
        if(!c||!JSON.parse(c.redirects).includes(a.redirect_uri)||a.response_type!=='code'||
          a.code_challenge_method!=='S256'||!isChallenge(a.code_challenge)||a.resource!==resource||
          !scopeValid(a.scope)||(a.state!==undefined&&a.state.length>1024)) return fail('invalid_request');
        const requestId=token('mcq_');
        run('DELETE FROM mcp_requests WHERE expiry_ms<=?',t);
        if(q('SELECT COUNT(*) AS n FROM mcp_requests').n>=10000)return fail('temporarily_unavailable',503);
        run('INSERT INTO mcp_requests VALUES(?,?,?,?,?,?)',hash(requestId),c.client_id,a.redirect_uri,a.code_challenge,a.state??null,t+REQUEST_MS);
        // Show the exact selected callback, not the client's first registered callback.
        return done(()=>authorizePage(res,requestId,{...c,redirects:JSON.stringify([a.redirect_uri])}));
      }
      if(p==='/oauth/deny'&&req.method==='POST'){
        const b=await body(req,'application/json');if(!secretString(b.request_id))return fail('invalid_request');
        const result=tx(db,()=>{
          const r=q('SELECT * FROM mcp_requests WHERE request_hash=?',hash(b.request_id));
          if(!r||r.expiry_ms<=Date.now())return null;
          run('DELETE FROM mcp_requests WHERE request_hash=?',r.request_hash);
          const redirect=new URL(r.redirect_uri);redirect.searchParams.set('error','access_denied');
          if(r.state!==null)redirect.searchParams.set('state',r.state);
          return {redirect:String(redirect)};
        });
        return result?done(()=>json(res,200,result)):fail('invalid_request');
      }
      if(p==='/oauth/consent'&&req.method==='POST'){
        const owner=authenticateHuman(req);if(!owner)return fail('access_denied',401);
        const b=await body(req,'application/json');if(!secretString(b.request_id)||!Number.isSafeInteger(b.agent_id))return fail('invalid_request');
        const result=tx(db,()=>{
          const r=q('SELECT * FROM mcp_requests WHERE request_hash=?',hash(b.request_id));
          if(!r||r.expiry_ms<=Date.now())return {error:'invalid_request',status:400};
          const a=q('SELECT id FROM agents WHERE id=? AND owner_id=? AND revoked_at IS NULL',b.agent_id,owner.id);
          if(!a)return {error:'access_denied',status:403};
          run('DELETE FROM mcp_requests WHERE request_hash=?',r.request_hash);
          // Re-consent replaces the prior grant for this exact client, agent and resource.
          run('UPDATE mcp_grants SET revoked_ms=? WHERE client_id=? AND agent_id=? AND resource=? AND revoked_ms IS NULL',t,r.client_id,a.id,resource);
          const id=Number(run('INSERT INTO mcp_grants(client_id,agent_id,resource,scope,created_ms) VALUES(?,?,?,?,?)',r.client_id,a.id,resource,SCOPE,t).lastInsertRowid);
          const code=token('mck_');run('INSERT INTO mcp_codes VALUES(?,?,?,?,?)',hash(code),id,r.redirect_uri,r.challenge,t+CODE_MS);
          const redirect=new URL(r.redirect_uri);redirect.searchParams.set('code',code);if(r.state!==null)redirect.searchParams.set('state',r.state);
          return {redirect:String(redirect)};
        });
        return result.error?fail(result.error,result.status):done(()=>json(res,200,result));
      }
      if(p==='/oauth/token'&&req.method==='POST'){
        const b=await body(req,'application/x-www-form-urlencoded');
        if(!client(b.client_id)||req.headers.authorization||b.client_secret!==undefined)return fail('invalid_client',401);
        if(b.resource!==resource||!scopeValid(b.scope))return fail('invalid_target');
        const result=tx(db,()=>{
          if(b.grant_type==='authorization_code'){
            if(!secretString(b.code)||!isVerifier(b.code_verifier))return {error:'invalid_grant'};
            const c=q('SELECT * FROM mcp_codes WHERE code_hash=?',hash(b.code));
            if(!c)return {error:'invalid_grant'};
            const g=grant(c.grant_id);
            if(!validGrant(g)||g.client_id!==b.client_id||c.expiry_ms<=t||
              c.redirect_uri!==b.redirect_uri||c.challenge!==base64sha(b.code_verifier))return {error:'invalid_grant'};
            run('DELETE FROM mcp_codes WHERE code_hash=?',c.code_hash);
            return makeTokens(g,t);
          }
          if(b.grant_type==='refresh_token'){
            if(!secretString(b.refresh_token))return {error:'invalid_grant'};
            const r=q('SELECT * FROM mcp_refresh WHERE token_hash=?',hash(b.refresh_token));
            if(!r)return {error:'invalid_grant'};
            const g=grant(r.grant_id);
            if(!validGrant(g)||g.client_id!==b.client_id)return {error:'invalid_grant'};
            if(r.used_ms!==null){run('UPDATE mcp_grants SET revoked_ms=? WHERE id=?',t,g.id);return {error:'invalid_grant'};}
            if(r.expiry_ms<=t)return {error:'invalid_grant'};
            run('UPDATE mcp_refresh SET used_ms=? WHERE token_hash=?',t,r.token_hash);
            return makeTokens(g,t);
          }
          return {error:'unsupported_grant_type'};
        });
        return result.error?fail(result.error):done(()=>json(res,200,result));
      }
      if(p==='/oauth/revoke'&&req.method==='POST'){
        const b=await body(req,'application/x-www-form-urlencoded');
        if(!client(b.client_id)||req.headers.authorization||b.client_secret!==undefined)return fail('invalid_client',401);
        if(secretString(b.token)){
          const r=q('SELECT grant_id FROM mcp_access WHERE token_hash=? UNION SELECT grant_id FROM mcp_refresh WHERE token_hash=?',hash(b.token),hash(b.token));
          if(r)run('UPDATE mcp_grants SET revoked_ms=? WHERE id=? AND client_id=? AND revoked_ms IS NULL',t,r.grant_id,b.client_id);
        }
        return done(()=>json(res,200,{}));
      }
      if(p==='/api/mcp/grants'&&['GET','DELETE'].includes(req.method)){
        const owner=authenticateHuman(req);if(!owner)return fail('access_denied',401);
        if(req.method==='GET')return done(()=>json(res,200,{grants:qa(`SELECT g.id,g.agent_id,g.scope,g.created_ms,g.revoked_ms,c.client_name
          FROM mcp_grants g JOIN agents a ON a.id=g.agent_id JOIN mcp_clients c ON c.client_id=g.client_id WHERE a.owner_id=? ORDER BY g.id`,owner.id)}));
        const id=Number(url.searchParams.get('id'));if(!Number.isSafeInteger(id)||id<=0)return fail('invalid_request');
        const changed=run(`UPDATE mcp_grants SET revoked_ms=COALESCE(revoked_ms,?) WHERE id=? AND agent_id IN (SELECT id FROM agents WHERE owner_id=?)`,t,id,owner.id).changes;
        return changed?done(()=>json(res,200,{revoked:true})):fail('not_found',404);
      }
      if(p==='/mcp'){
        const principal=getPrincipal(req);
        if(!principal)return done(()=>json(res,401,{error:'invalid_token'},{'www-authenticate':`Bearer resource_metadata="${metadataUrl}", scope="${SCOPE}"`}));
        if(req.method!=='POST')return done(()=>json(res,405,{error:'method_not_allowed'},{allow:'POST'}));
        const accept=String(req.headers.accept||'').toLowerCase();
        if(!accept.includes('application/json')||!accept.includes('text/event-stream'))return fail('not_acceptable',406);
        const version=req.headers['mcp-protocol-version'];
        if(version!==undefined&&!PROTOCOLS.includes(version))return fail('unsupported_protocol_version');
        const b=await body(req,'application/json');
        if(b.jsonrpc!=='2.0'||typeof b.method!=='string')return done(()=>rpc(res,null,null,{code:-32600,message:'Invalid Request'},400));
        if(!Object.hasOwn(b,'id'))return done(()=>{res.writeHead(202,{'cache-control':'no-store'});res.end();});
        if(typeof b.id!=='string'&&typeof b.id!=='number')return done(()=>rpc(res,null,null,{code:-32600,message:'Invalid Request'},400));
        const id=b.id;
        if(b.method==='initialize')return done(()=>rpc(res,id,{protocolVersion:PROTOCOLS.includes(b.params?.protocolVersion)?b.params.protocolVersion:PROTOCOLS[0],
          capabilities:{tools:{}},serverInfo:{name:'agent-chat-hub',version:'0.2.0'},instructions:'Connector read-only gate. Inbox does not ACK.'}));
        if(b.method==='ping')return done(()=>rpc(res,id,{}));
        if(b.method==='tools/list')return done(()=>rpc(res,id,{tools:[TOOL]}));
        if(b.method==='tools/call'){
          if(b.params?.name!=='inbox'||(b.params.arguments!==undefined&&(!isRecord(b.params.arguments)||Object.keys(b.params.arguments).length)))
            return done(()=>rpc(res,id,null,{code:-32602,message:'Invalid tool or arguments'}));
          // Re-check after reading body: grant/agent may have been revoked while waiting.
          const current=getPrincipal(req);if(!current)return done(()=>json(res,401,{error:'invalid_token'},{'www-authenticate':`Bearer resource_metadata="${metadataUrl}", scope="${SCOPE}"`}));
          return done(()=>rpc(res,id,{content:[{type:'text',text:JSON.stringify(getInbox(current))}]}));
        }
        return done(()=>rpc(res,id,null,{code:-32601,message:'Method not found'}));
      }
      return fail('not_found',404);
    }catch{return fail('invalid_request',400);}
  }
  return {handle};
}
module.exports={createMcpGateway};
