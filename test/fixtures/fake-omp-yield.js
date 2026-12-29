'use strict';
// Synthetic strict-yield output contract, not a real provider or OMP executable.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const args=process.argv.slice(2),dir=process.env.PI_CODING_AGENT_DIR;
try{
 assert(dir&&dir.startsWith(process.env.HOME+'/'));assert(!process.env.HUB_TEST_SECRET);assert(!process.env.OMP_PROFILE);assert.deepEqual(fs.readdirSync(process.cwd()),[]);
 assert.equal(fs.statSync(dir).mode&0o777,0o700);
 if(args.length===1&&args[0]==='--version'){assert(!process.env.OPENAI_API_KEY);console.log('omp/19.8.16');return;}
 const work=path.join(process.env.HOME,'work'),config=path.join(dir,'config.yml');
 assert.deepEqual(args.slice(0,14),['--cwd',work,'--untrusted-project','--config',config,'--no-session','--no-tools','--no-extensions','--no-skills','--no-context-files','--no-lsp','--no-pty','--no-title','--offline']);
 assert.deepEqual(fs.readdirSync(work),[]);const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 assert.deepEqual(settings.enabledModels,['openai/fixture-model']);assert.deepEqual(settings.retry,{enabled:false,modelFallback:false,usageAwareFallback:false,maxRetries:0});
 assert.equal(settings.compaction.enabled,false);assert.equal(settings.contextPromotion.enabled,false);assert.equal(settings.autoResume,false);assert.equal(settings.async.printWake,true);
 assert.deepEqual(args.slice(14,21),['--print','--mode','text','--model','openai/fixture-model','--thinking','off']);
 assert.equal(args[21],'--max-time');assert(Number(args[22])>0);assert.deepEqual(args.slice(23,26),['--max-cost','0.1','--output-schema']);assert.deepEqual(args.slice(27),['--output-schema-mode','strict']);
 assert.equal(process.env.OPENAI_API_KEY,'synthetic-provider-key');
 const sc=JSON.parse(args[26]),nonce=sc.properties.correlation.const;assert.match(nonce,/^[a-f0-9-]{36}$/);assert.deepEqual(sc.required,['correlation','reply']);assert.equal(sc.additionalProperties,false);
 const prompt=fs.readFileSync(0,'utf8').trimEnd(),data=JSON.parse(prompt.split('\n').at(-2)),marker=data.text;assert(prompt.endsWith(nonce+'.'));assert(!prompt.includes(process.env.OPENAI_API_KEY));
 if(marker.includes('[hang]')){setTimeout(()=>{},10000);return;}
 if(marker.includes('[oversize]')){process.stdout.write('x'.repeat(200000));return;}
 if(marker.includes('[malformed]')){process.stdout.write('raw synthetic error');return;}
 const result={correlation:nonce,reply:'omp fixture '+data.sequence};
 if(marker.includes('[foreign]'))result.correlation='other';if(marker.includes('[echo]'))result.reply=process.env.OPENAI_API_KEY;
 if(marker.includes('[echo-nonce]'))result.reply=nonce;if(marker.includes('[empty]'))result.reply=' ';if(marker.includes('[extra]'))result.extra='not permitted';
 if(marker.includes('[wrong-type]'))result.reply=1;
 console.log(JSON.stringify(result));
 if(marker.includes('[multiple]'))console.log(JSON.stringify(result));
 // OMP may have printed a valid-looking result before a failed persistence,
 // timeout, exhausted cost cap or stale yield. None is a business success.
 for(const n of [1,2,3,4])if(marker.includes('[exit-'+n+']'))process.exitCode=n;
 if(marker.includes('[failed]'))process.exitCode=4;
}catch{process.exitCode=9;}
