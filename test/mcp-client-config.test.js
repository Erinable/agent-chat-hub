'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {generate,PROFILE_INFO}=require('../src/mcp-client-config');
const paths={nodePath:'/opt/node/bin/node',bridgePath:'/opt/hub/src/stdio-connector.js',keyFile:'/home/owner/private/agent key.json'};
const args=[paths.bridgePath,'--key-file',paths.keyFile];
test('nine documented config formats carry a local key reference only, never credential or loopback override',()=>{
 const entries=Object.keys(PROFILE_INFO);assert.equal(entries.length,9);
 for(const profile of entries){
  const r=generate({profile,...paths});assert.equal(r.requiredScopes,'messages:read');
  assert(r.content.includes(paths.keyFile));assert(!r.content.includes('hbk_'));assert(!r.content.includes('--allow-http-loopback'));
  assert(r.source.startsWith('https://'));
  if(r.format==='json'){
   const c=JSON.parse(r.content);
   if(profile==='opencode'){assert.deepEqual(c.mcp.servers['agent-hub'].command,[paths.nodePath,...args]);assert.equal(c.mcp.servers['agent-hub'].protocol,'legacy');}
   else{const b=c.mcpServers['agent-hub'];assert.equal(b.command,paths.nodePath);assert.deepEqual(b.args,args);
    if(['gemini-cli','qwen-code'].includes(profile)){assert.equal(b.trust,false);assert.deepEqual(b.includeTools,['inbox']);}
    if(profile==='copilot-cli')assert.deepEqual(b.tools,['inbox']);
    if(profile==='cline')assert.deepEqual(b.autoApprove,[]);
   }
  }else if(r.format==='toml'){assert(r.content.includes('default_tools_approval_mode = "prompt"'));assert(r.content.includes('enabled_tools = ["inbox"]'));}
  else if(r.format==='yaml'){assert(r.content.includes('type: stdio'));assert(r.content.includes('args: '+JSON.stringify(args)));}
 }
});
test('worker mode requires explicit full scoped grant and emits exact tool selection where supported',()=>{
 const r=generate({profile:'gemini-cli',...paths,scope:'worker'});
 assert.equal(r.requiredScopes,'messages:read messages:body messages:send messages:ack');
 assert.deepEqual(JSON.parse(r.content).mcpServers['agent-hub'].includeTools,['inbox','read_messages','reply','ack']);
});
test('unknown profiles, relative/control paths or same key/script paths rejected before output',()=>{
 for(const override of [{profile:'unknown'},{keyFile:'relative'},{bridgePath:'/path/\nsecret'},{keyFile:paths.bridgePath},{scope:'owner'}])
  assert.throws(()=>generate({profile:'codex',...paths,...override}));
});

test('Unicode absolute paths remain literal argument strings',()=>{
 const r=generate({profile:'claude-code',...paths,keyFile:'/用户/私有/连接.json'});
 assert.equal(JSON.parse(r.content).mcpServers['agent-hub'].args[2],'/用户/私有/连接.json');
});
