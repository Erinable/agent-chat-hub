'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const data=require('../docs/agent-integration-matrix.json');

test('integration ledger has unique provider modes and independent evidence fields',()=>{
 const rows=data.rows;assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
 assert.equal(rows.filter(r=>r.kind==='agent').length,data.snapshot_counts.named_modes);
 assert.equal(rows.filter(r=>r.kind==='generic').length,data.snapshot_counts.generic_clients);
 assert.equal(rows.filter(r=>r.kind==='bridge').length,data.snapshot_counts.optional_bridges);
 for(const r of rows){
  assert(r.name&&r.family&&r.interface_evidence&&r.implementation&&r.local_test&&r.real_test);
  assert(r.swb?.source||r.pachat_directory?.source,'missing reference '+r.id);
  // Later live claims must link to actual receipts, not a generic family test.
  if(r.real_test!=='not-run')assert(r.real_receipt&&r.real_test!=='not-provider-specific',r.id);
 }
 assert.equal(rows.find(r=>r.id==='qwen-go').name,'Qwen Go!');
 assert(rows.some(r=>r.id==='qwen-code'));
 assert(rows.some(r=>r.id==='copilot-cowork')&&rows.some(r=>r.id==='github-copilot'));
});

test('local evidence references concrete tracked source/test/docs, never a real vendor receipt',()=>{
 const fs=require('node:fs'),path=require('node:path'),root=path.join(__dirname,'..');
 const evidence=data.capability_evidence,rows=data.rows;
 assert.match(data.evidence_main,/^[a-f0-9]{40}$/);
 for(const [id,c] of Object.entries(evidence)){
  assert(['generic-protocol','vendor-shape-fixture','template-fixture','configuration-fragment'].includes(c.level),id);
  assert(c.prs.length&&c.prs.every(n=>Number.isSafeInteger(n)&&n>0),id);
  assert(c.boundary&&c.implementation.length&&c.tests.length&&c.docs.length,id);
  for(const file of [...c.implementation,...c.tests,...c.docs])assert(fs.statSync(path.join(root,file)).isFile(),file);
 }
 for(const r of rows){
  assert.equal(r.real_test,'not-run',r.id);
  if(r.capability_evidence_refs){
   assert(r.evidence_boundary,r.id);assert(r.capability_evidence_refs.length,r.id);
   for(const ref of r.capability_evidence_refs)assert(Object.hasOwn(evidence,ref),ref);
   if(r.local_test==='synthetic-provider-shape')assert(r.capability_evidence_refs.some(ref=>evidence[ref].level==='vendor-shape-fixture'),r.id);
   if(r.local_test==='configuration-fragment-only')assert(r.capability_evidence_refs.some(ref=>evidence[ref].level==='configuration-fragment'),r.id);
  }else if(r.uncredited_adapter_ref){
   assert.equal(r.implementation,'merged-adapter-credit-held',r.id);
   assert.equal(r.local_test,'synthetic-provider-shape-credit-held',r.id);
   assert.equal(data.uncredited_adapter_evidence[r.uncredited_adapter_ref]?.row,r.id);
   assert(r.evidence_boundary,r.id);
  }else assert.equal(r.implementation,r.kind==='bridge'?'optional-separate-scope':'not-provider-verified',r.id);
 }
 assert.deepEqual(data.local_evidence_counts,{
  named_modes_with_some_local_artifact:rows.filter(r=>r.kind==='agent'&&r.capability_evidence_refs).length,
  named_provider_shape_fixture_modes:rows.filter(r=>r.kind==='agent'&&r.local_test==='synthetic-provider-shape').length,
  named_real_accepted_modes:rows.filter(r=>r.kind==='agent'&&r.real_test!=='not-run').length,
  generic_local_clients:rows.filter(r=>r.kind==='generic'&&r.capability_evidence_refs).length,
  optional_bridges_implemented:rows.filter(r=>r.kind==='bridge'&&r.capability_evidence_refs).length,
 });
 assert.equal(rows.find(r=>r.id==='github-copilot').implementation,'not-provider-verified');
 assert(data.related_config_artifacts.some(a=>a.profile==='copilot-cli'&&a.related_row==='github-copilot'&&a.evidence_ref==='stdio-config'));
 assert.equal(rows.find(r=>r.id==='claude').local_test,'configuration-fragment-only');
 assert.equal(rows.find(r=>r.id==='antigravity-cloud').implementation,'not-provider-verified');
 assert.equal(rows.find(r=>r.id==='mcp-client').kind,'generic');
 const codex=rows.find(r=>r.id==='codex');
 assert(codex.capability_evidence_refs.includes('codex-cli')&&codex.capability_evidence_refs.includes('codex-app-server'));
 assert(rows.find(r=>r.id==='mcp-client').capability_evidence_refs.includes('wake-wait'));
 assert.equal(evidence['wake-wait'].level,'generic-protocol');
 for(const [id,ref] of [['factory','factory-v0'],['cursor','cursor-v1'],['pi','pi-json'],['paseo','paseo-sdk'],['opencode','opencode-v2'],['omp','omp-yield'],['tembo','tembo-v1'],['qwen-code','qwen-schema'],['kimi-code','kimi-v2-acp']]){
  const r=rows.find(r=>r.id===id);assert.equal(r.local_test,'synthetic-provider-shape');
  assert(r.capability_evidence_refs.includes(ref));assert.equal(r.real_test,'not-run');
 }
 for(const id of ['opencode','qwen-code'])assert(rows.find(r=>r.id===id).capability_evidence_refs.includes('stdio-config'));
 assert.deepEqual(data.research_blockers.map(b=>b.row).sort(),['agent-of-empires','amp','gemini-cli','goose','maestro']);
 for(const b of data.research_blockers){
  assert(b.boundary&&b.source);
  if(b.source_commit){
   assert.match(b.source_commit,/^[a-f0-9]{40}$/);assert(b.source.includes(b.source_commit));
   if(b.source_blob)assert.match(b.source_blob,/^[a-f0-9]{40}$/);
  }else{
   assert.equal(b.row,'amp');
   assert.match(b.source_sha256,/^[a-f0-9]{64}$/);
   assert.match(b.retrieved_date,/^\d{4}-\d{2}-\d{2}$/);
  }
  const r=rows.find(r=>r.id===b.row);assert.equal(r.real_test,'not-run');
  if(['goose','gemini-cli'].includes(b.row)){
   assert.equal(r.implementation,'partial-config-local');assert.equal(r.local_test,'configuration-fragment-only');
   assert(r.capability_evidence_refs.every(ref=>evidence[ref].level!=='vendor-shape-fixture'));
  }else{assert.equal(r.implementation,'not-provider-verified');assert(!r.capability_evidence_refs);}
  if(b.screen||b.manual_test){
   for(const file of [b.screen,b.manual_test])assert(fs.statSync(path.join(root,file)).isFile(),file);
  }
 }
});

test('merged candidates held out of coverage retain exact independent/author evidence and no credit',()=>{
 const fs=require('node:fs'),path=require('node:path'),root=path.join(__dirname,'..');
 const held=data.uncredited_adapter_evidence;
 assert.deepEqual(Object.keys(held),['qoder-sdk']);
 const q=held['qoder-sdk'],r=data.rows.find(row=>row.id===q.row);
 assert.equal(r.uncredited_adapter_ref,'qoder-sdk');
 assert(!r.capability_evidence_refs);
 assert.equal(r.real_test,'not-run');
 assert.equal(q.independent_optional_sdk_test,'waived-not-run');
 assert.equal(q.coverage_credit,false);
 assert.match(q.merged_commit,/^[a-f0-9]{40}$/);
 assert.match(q.reviewed_head,/^[a-f0-9]{40}$/);
 assert(q.independent_standard_test&&q.author_optional_sdk_test&&q.boundary);
 for(const f of [...q.implementation,...q.tests,...q.docs])assert(fs.statSync(path.join(root,f)).isFile(),f);
 assert(!Object.hasOwn(data.capability_evidence,'qoder-sdk'));
 assert.equal(data.local_evidence_counts.named_modes_with_some_local_artifact,23);
 assert.equal(data.local_evidence_counts.named_provider_shape_fixture_modes,17);
 assert(data.local_evidence_policy.includes('uncredited_adapter_evidence'));
});
