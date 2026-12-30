'use strict';
// Original local decision fixture, not a vendor executable or production handler.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

function check(raw, { exitCode, cwd, nonce }) {
  if (exitCode !== 0 || typeof raw !== 'string' || Buffer.byteLength(raw) > 65536 || !raw.endsWith('\n')) return null;
  let events;
  try { events = raw.slice(0, -1).split('\n').map(line => JSON.parse(line)); }
  catch { return null; }
  const exact = (o, fields) => o !== null && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).sort().join(',') === fields.slice().sort().join(',');
  if (events.length !== 7 || events.some(e => !e || typeof e !== 'object' || Array.isArray(e) || Object.hasOwn(e, 'truncated'))) return null;
  const [session, turn, step, text, stepEnd, turnEnd, final] = events;
  if (!exact(session, ['type','sessionId','cwd']) || session.type !== 'session' || typeof session.sessionId !== 'string' ||
      !/^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(session.sessionId) || session.cwd !== cwd) return null;
  function status(e, phase, fields, expected) {
    return exact(e, ['type','phase',...fields]) && e.type === 'status' && e.phase === phase &&
      Object.entries(expected).every(([k,v])=>e[k]===v);
  }
  if (!status(turn,'turn_start',['turn'],{turn:1}) ||
      !status(step,'step_start',['turn','step'],{turn:1,step:1}) ||
      !exact(text,['type','text']) || text.type !== 'text' || typeof text.text !== 'string' ||
      !status(stepEnd,'step_end',['turn','step'],{turn:1,step:1}) ||
      !status(turnEnd,'turn_end',['turn','reason'],{turn:1}) ||
      !exact(turnEnd.reason,['kind']) || turnEnd.reason.kind !== 'completed' ||
      !exact(final,['type','sessionId','reason','text']) || final.type !== 'final' ||
      final.sessionId !== session.sessionId || !exact(final.reason,['kind']) || final.reason.kind !== 'completed' ||
      final.text !== text.text) return null;
  try {
    const answer = JSON.parse(text.text);
    if (!exact(answer,['nonce','reply']) || answer.nonce !== nonce ||
        typeof answer.reply !== 'string' || !answer.reply.trim() || Buffer.byteLength(answer.reply)>4096) return null;
    return { kind:'synthetic_candidate', reply:answer.reply };
  } catch { return null; }
}

const cwd='/synthetic/private-workspace';
const nonce=randomUUID();
const id='session-'+randomUUID();
const answer=JSON.stringify({nonce,reply:'synthetic response'});
function fixture() {
  return [
    {type:'session',sessionId:id,cwd},
    {type:'status',phase:'turn_start',turn:1},
    {type:'status',phase:'step_start',turn:1,step:1},
    {type:'text',text:answer},
    {type:'status',phase:'step_end',turn:1,step:1},
    {type:'status',phase:'turn_end',turn:1,reason:{kind:'completed'}},
    {type:'final',sessionId:id,reason:{kind:'completed'},text:answer},
  ];
}
const ndjson=events=>events.map(e=>JSON.stringify(e)).join('\n')+'\n';
const evaluate=(events,exitCode=0)=>check(ndjson(events),{exitCode,cwd,nonce});

test('exact fresh single-turn shape gives a synthetic candidate only',()=>{
  assert.deepEqual(evaluate(fixture()),{kind:'synthetic_candidate',reply:'synthetic response'});
  assert.equal(evaluate(fixture(),1),null);
});
test('identical text cannot mask max tokens, rejection, abort or missing reason',()=>{
  for(const reason of [{kind:'max-tokens'},{kind:'blocked'},{kind:'aborted'},{kind:'error'},null]){
    const events=fixture();
    events[5].reason=reason;events[6].reason=reason;
    assert.equal(evaluate(events),null);
  }
  const contradictory=fixture();contradictory[5].reason={kind:'max-tokens'};
  assert.equal(evaluate(contradictory),null);
});
test('stale answer from an earlier turn or step cannot settle a later empty turn',()=>{
  const earlier=fixture();
  earlier.splice(6,0,{type:'status',phase:'turn_start',turn:2},
    {type:'status',phase:'turn_end',turn:2,reason:{kind:'completed'}});
  assert.equal(evaluate(earlier),null);
  const noStep=fixture();noStep.splice(2,3);
  assert.equal(evaluate(noStep),null);
});
test('unexpected tool, error, truncated, reasoning or second text is not accepted',()=>{
  for(const record of [{type:'tool_call',tool:'run_code',callId:'one',input:{}},
    {type:'tool_result',callId:'one',status:'error',result:''},
    {type:'thinking',text:'not visible'}, {type:'text',text:answer}, {type:'error',code:'x'}]){
    const events=fixture();events.splice(4,0,record);assert.equal(evaluate(events),null);
  }
  const truncated=fixture();truncated[3].truncated=true;assert.equal(evaluate(truncated),null);
});
test('identity, cwd, nonce, text and framing have to match exactly',()=>{
  for(const mutate of [
    e=>{e[0].cwd='/foreign';},
    e=>{e[6].sessionId='session-'+randomUUID();},
    e=>{e[6].text='different';},
    e=>{e[3].text=e[6].text=JSON.stringify({nonce:'wrong',reply:'same'});},
    e=>{e.pop();},
    e=>{e.push(e.at(-1));},
  ]) {const events=fixture();mutate(events);assert.equal(evaluate(events),null);}
  for(const raw of ['{}','{bad}\n',ndjson(fixture()).trimEnd(),ndjson(fixture())+'\n','x'.repeat(65537)])
    assert.equal(check(raw,{exitCode:0,cwd,nonce}),null);
});
