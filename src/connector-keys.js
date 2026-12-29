'use strict';
// Owner-issued, agent-bound pairing. Keys are distinct from OAuth, REST,
// wake probe and webhook credentials.
const crypto=require('node:crypto');
const {tx}=require('./db');
const CODE_MS=10*60*1000, KEY_MS=90*86400e3, RETENTION_MS=30*86400e3;
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const random=(prefix,n)=>prefix+crypto.randomBytes(n).toString('base64url');
const profileValid=x=>typeof x==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(x);
const codeValid=x=>typeof x==='string'&&/^hpc_[A-Za-z0-9_-]{24}$/.test(x);
const keyValid=x=>typeof x==='string'&&/^hbk_[A-Za-z0-9_-]{43}$/.test(x);
const err=(status,error)=>({status,json:{error}});
const ok=(status,json)=>({status,json});
function createConnectorKeys({db,origin,parseScope,audit}){
 db.exec(`
  CREATE TABLE IF NOT EXISTS hub_pair_codes (
    code_hash TEXT PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES users(id),
    agent_id INTEGER NOT NULL REFERENCES agents(id), profile TEXT NOT NULL, scope TEXT NOT NULL,
    created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS hub_pair_owner ON hub_pair_codes(owner_id);
  CREATE TABLE IF NOT EXISTS hub_connector_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE,
    agent_id INTEGER NOT NULL REFERENCES agents(id), profile TEXT NOT NULL, scope TEXT NOT NULL,
    created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, revoked_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS hub_connector_agent ON hub_connector_keys(agent_id);
 `);
 const q=(sql,...p)=>db.prepare(sql).get(...p),qa=(sql,...p)=>db.prepare(sql).all(...p),run=(sql,...p)=>db.prepare(sql).run(...p);
 function active(row,now=Date.now()){
  return row&&row.revoked_ms===null&&!row.agent_revoked&&row.expires_ms>now&&parseScope(row.scope)===row.scope;
 }
 function issue(owner,b){
  if(!owner?.human)return err(401,'owner_session_required');
  if(!Number.isSafeInteger(b.agent_id)||b.agent_id<=0||!profileValid(b.profile)||typeof b.scope!=='string'||!b.scope)
   return err(400,'invalid_pairing_request');
  const scope=parseScope(b.scope);if(!scope)return err(400,'invalid_scope');
  return tx(db,()=>{
   const agent=q('SELECT id FROM agents WHERE id=? AND owner_id=? AND revoked_at IS NULL',b.agent_id,owner.id);
   if(!agent)return err(404,'agent_not_found');
   const t=Date.now();run('DELETE FROM hub_pair_codes WHERE expires_ms<=?',t);
   if(q('SELECT COUNT(*) AS n FROM hub_pair_codes WHERE owner_id=?',owner.id).n>=20)return err(429,'too_many_pending_pairings');
   const code=random('hpc_',18);
   run('INSERT INTO hub_pair_codes VALUES(?,?,?,?,?,?,?)',hash(code),owner.id,agent.id,b.profile,scope,t,t+CODE_MS);
   audit('pairing_issued',null,null,201,{principal_type:'human',principal_id:owner.id});
   return ok(201,{code,agent_id:agent.id,profile:b.profile,scope,expires_at:new Date(t+CODE_MS).toISOString()});
  });
 }
 function exchange(b){
  if(!codeValid(b.code)||!profileValid(b.profile))return err(400,'invalid_or_expired_pairing');
  return tx(db,()=>{
   const t=Date.now(),row=q('SELECT * FROM hub_pair_codes WHERE code_hash=?',hash(b.code));
   if(!row||row.expires_ms<=t||b.profile!==row.profile||parseScope(row.scope)!==row.scope)
    return err(400,'invalid_or_expired_pairing');
   const agent=q('SELECT id,name FROM agents WHERE id=? AND owner_id=? AND revoked_at IS NULL',row.agent_id,row.owner_id);
   if(!agent)return err(400,'invalid_or_expired_pairing');
   // Delete and mint in one serialized transaction. No raw code or key at rest.
   run('DELETE FROM hub_pair_codes WHERE code_hash=?',row.code_hash);
   const key=random('hbk_',32),id=Number(run('INSERT INTO hub_connector_keys(token_hash,agent_id,profile,scope,created_ms,expires_ms) VALUES(?,?,?,?,?,?)',
     hash(key),agent.id,row.profile,row.scope,t,t+KEY_MS).lastInsertRowid);
   audit('pairing_redeemed',null,null,201,{principal_type:'paired',principal_id:id});
   return ok(201,{key,key_id:id,agent_id:agent.id,name:agent.name,profile:row.profile,scope:row.scope,
    expires_at:new Date(t+KEY_MS).toISOString(),mcp_url:origin+'/mcp',connector_url:origin+'/connector'});
  });
 }
 function principal(raw){
  if(!keyValid(raw))return null;
  const row=q(`SELECT k.*, a.name,a.owner_id,a.revoked_at AS agent_revoked
    FROM hub_connector_keys k JOIN agents a ON a.id=k.agent_id WHERE k.token_hash=?`,hash(raw));
  return actorForRow(row);
 }
 function actorForRow(row){
  if(!active(row))return null;
  return {type:'agent',human:false,id:row.agent_id,name:row.name,owner_id:row.owner_id,
   grantId:null,credential_kind:'paired',credential_id:row.id,scope:row.scope,profile:row.profile,expires_ms:row.expires_ms};
 }
 function principalById(id){
  return actorForRow(q(`SELECT k.*,a.name,a.owner_id,a.revoked_at AS agent_revoked
    FROM hub_connector_keys k JOIN agents a ON a.id=k.agent_id WHERE k.id=?`,id));
 }
 function list(owner){
  if(!owner?.human)return err(401,'owner_session_required');
  const rows=qa(`SELECT k.id,k.agent_id,k.profile,k.scope,k.created_ms,k.expires_ms,k.revoked_ms,a.name,a.revoked_at AS agent_revoked
    FROM hub_connector_keys k JOIN agents a ON a.id=k.agent_id WHERE a.owner_id=? ORDER BY k.id`,owner.id);
  return ok(200,{keys:rows.map(({agent_revoked,...r})=>({...r,active:!!active({...r,agent_revoked})}))});
 }
 function revoke(owner,id){
  if(!owner?.human)return err(401,'owner_session_required');
  if(!Number.isSafeInteger(id)||id<=0)return err(400,'invalid_key_id');
  return tx(db,()=>{
   const t=Date.now(),row=q(`SELECT k.id FROM hub_connector_keys k JOIN agents a ON a.id=k.agent_id WHERE k.id=? AND a.owner_id=?`,id,owner.id);
   if(!row)return err(404,'key_not_found');
   run('UPDATE hub_connector_keys SET revoked_ms=COALESCE(revoked_ms,?) WHERE id=?',t,id);
   audit('paired_key_revoked',null,null,200,{principal_type:'paired',principal_id:id});
   return ok(200,{revoked:true});
  });
 }
 let lastPrune=0;
 function prune(t){
  if(t-lastPrune<60000)return;
  tx(db,()=>{
   run('DELETE FROM hub_pair_codes WHERE expires_ms<=?',t);
   run('DELETE FROM hub_connector_keys WHERE COALESCE(revoked_ms,expires_ms)<=?',t-RETENTION_MS);
  });
  lastPrune=t;
 }
 return {issue,exchange,principal,principalById,list,revoke,prune};
}
module.exports={createConnectorKeys};
