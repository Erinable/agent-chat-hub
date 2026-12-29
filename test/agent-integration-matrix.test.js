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
