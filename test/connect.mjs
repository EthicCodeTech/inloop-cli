import {connect,setup} from '../bin/connect.mjs';
import {createServer} from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'inloop-connect-test-'));
const fake=path.join(tmp,'fake.mjs'), attempt=path.join(tmp,'attempt'), received=path.join(tmp,'received');
fs.writeFileSync(fake,`console.log(JSON.stringify({type:'thread.started',thread_id:'fake-dedicated-session'}));import fs from 'node:fs';let s='';for await(const b of process.stdin)s+=b;const n=fs.existsSync(${JSON.stringify(attempt)})?Number(fs.readFileSync(${JSON.stringify(attempt)})):0;fs.writeFileSync(${JSON.stringify(attempt)},String(n+1));if(!n){console.error('no session found');process.exit(1)}fs.appendFileSync(${JSON.stringify(received)},s+'\\n');`);
const noGit=['x','codex',tmp];await assert.rejects(setup({home:tmp,ask:async()=>noGit.shift(),hidden:async()=>'k'}),/git init/);
const noDir=['x','codex','~/nope'];await assert.rejects(setup({home:tmp,ask:async()=>noDir.shift(),hidden:async()=>'k'}),new RegExp('No folder at '+tmp));
fs.mkdirSync(path.join(tmp,'.git'));
const answers=['test','codex','~','http://127.0.0.1'];
const configPath=await setup({home:tmp,ask:async()=>answers.shift(),hidden:async()=> 'setup-secret'});
assert.equal(fs.statSync(configPath).mode&0o777,0o600);
assert.equal(JSON.parse(fs.readFileSync(configPath)).key,'setup-secret');
const staleDir=path.join(tmp,'state');fs.mkdirSync(staleDir);fs.writeFileSync(path.join(staleDir,'connector.lock'),'99999999');
let messages=['first','second'],logs=[],cursor=0,sawVia=false;
const server=createServer((req,res)=>{if(req.url.startsWith('/inbox?')){sawVia=req.url.includes('via=connector');const text=messages.shift()??'';if(text)cursor++;res.end(JSON.stringify({text,upto:cursor,messages:text?[{from:'human'}]:[]}));}else if(req.url.startsWith('/swarm/inbox?'))res.end(JSON.stringify({text:'',upto:0}));else res.end('{}');});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const c=new AbortController();
const run=connect({key:'secret-test-key',agent:'custom',command:process.execPath,args:[fake],url:`http://127.0.0.1:${server.address().port}`,stateDir:path.join(tmp,'state'),pollDelayMs:10,debounceMs:100,retryMs:10,maxWakesPerHour:1},{signal:c.signal,log:s=>logs.push(s)});
try{
 const saved=()=>{try{return JSON.parse(fs.readFileSync(path.join(tmp,'state/queue.json'))).session;}catch{return null;}};
 const until=Date.now()+20000;while((!fs.existsSync(received)||!saved())&&Date.now()<until)await new Promise(r=>setTimeout(r,20));
 assert.ok(sawVia,'connector poll identified');
 assert.equal(JSON.parse(fs.readFileSync(path.join(tmp,'state/queue.json'))).session,'fake-dedicated-session');
 assert.ok(fs.existsSync(received),'failed wake retried');
 const text=fs.readFileSync(received,'utf8');assert.match(text,/first/);assert.match(text,/second/);
 messages.push('hourly-limited');const deadline=Date.now()+3000;while(!JSON.parse(fs.readFileSync(path.join(tmp,'state/queue.json'))).pending.some(x=>x.text==='hourly-limited')&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));assert.equal(fs.readFileSync(attempt,'utf8'),'2');
 assert.equal(fs.readFileSync(received,'utf8'),text,'burst batched, hourly cap holds');
 assert.ok(JSON.parse(fs.readFileSync(path.join(tmp,'state/queue.json'))).pending.some(x=>x.text==='hourly-limited'));
 assert.ok(!logs.join('').includes('secret-test-key'));
 assert.ok(logs.some(x=>x.includes('Session ID')));
 console.log('PASS: batching, retry without message loss, hourly cap, durable queue, invalid-session diagnostic, key redaction, setup permissions, session bootstrap, stale lock, via=connector');
}finally{c.abort();await run;await new Promise(r=>server.close(r));fs.rmSync(tmp,{recursive:true,force:true});}

// Regression probes for task 10. Every server and child is local and disposable.
const {runAgent,immediate,boundedPrompt,wakePlan}=await import('../bin/connect.mjs');
const extra=fs.mkdtempSync(path.join(os.tmpdir(),'inloop-connect-regress-'));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const until=async check=>{const end=Date.now()+6000;while(!check()&&Date.now()<end)await pause(20);assert.ok(check(),'condition completed before deadline');};
async function fixture(items, overrides={}) {
 let ix=0,stopped=false;const replies=[];const ac=new AbortController(),stateDir=path.join(extra,'s'+Math.random());
 const server=createServer((req,res)=>{
  if(req.method==='POST'&&(req.url==='/message'||req.url==='/swarm/do'||req.url==='/connector')){let body='';req.on('data',b=>body+=b);req.on('end',()=>{replies.push({route:req.url,...JSON.parse(body)});res.end('{}');});return;}
  if(req.url.startsWith('/inbox?')){const item=items.shift();res.end(JSON.stringify(item?{...item,upto:++ix}:{text:'',upto:ix,messages:[]}));}
  else res.end('{}');
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const promise=connect({key:'private-regression-key',agent:'custom',command:process.execPath,args:['-e','process.stdin.resume()'],url:`http://127.0.0.1:${server.address().port}`,stateDir,debounceMs:20,pollDelayMs:10,retryMs:30,...overrides},{signal:ac.signal,log(){}});
 return {stateDir,ac,items,replies,promise,async stop(){if(stopped)return;stopped=true;ac.abort();await promise;await new Promise(r=>server.close(r));}};
}
try {
 // 1: no credential forwarding even when a server redirects to another origin.
 let leaked=false;
 const target=createServer((q,r)=>{leaked=true;r.end('{}');});await new Promise(r=>target.listen(0,'127.0.0.1',r));
 const redirect=createServer((q,r)=>{if(q.url==='/connector')resJSON(r,{});else{r.writeHead(302,{Location:`http://127.0.0.1:${target.address().port}`});r.end();}});
 function resJSON(r,o){r.end(JSON.stringify(o));}
 await new Promise(r=>redirect.listen(0,'127.0.0.1',r));const redStop=new AbortController();
 const red=connect({key:'redirect-secret',session:'x',exclusiveSession:true,agent:'custom',command:process.execPath,args:['-e',''],stateDir:path.join(extra,'redirect'),url:`http://127.0.0.1:${redirect.address().port}`},{signal:redStop.signal,log(){}});
 await pause(250);redStop.abort();await red;assert.equal(leaked,false);await Promise.all([new Promise(r=>redirect.close(r)),new Promise(r=>target.close(r))]);
 // 2: terminate the whole spawned group even when SIGTERM is ignored.
 const marker=path.join(extra,'group-writes');
 const grand=`process.on('SIGTERM',()=>{});setInterval(()=>require('fs').appendFileSync(${JSON.stringify(marker)},'x'),10)`;
 const hang=`const{spawn}=require('child_process');process.on('SIGTERM',()=>{});spawn(process.execPath,['-e',${JSON.stringify(grand)}],{stdio:'inherit'});setInterval(()=>{},1000)`;
 const t0=Date.now();await runAgent(process.execPath,['-e',hang],{timeoutMs:300,killGraceMs:100});assert.ok(Date.now()-t0<2000);
 const size=fs.existsSync(marker)?fs.statSync(marker).size:0;await pause(100);assert.equal(fs.existsSync(marker)?fs.statSync(marker).size:0,size,'grandchild stopped');
 const orphan=`require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});`;
 const t1=Date.now();await runAgent(process.execPath,['-e',orphan],{timeoutMs:1000,killGraceMs:50});assert.ok(Date.now()-t1<1500,'inherited pipes cannot hold completion');
 // 3: a missing connector-owned session is recreated once, user-supplied IDs are not changed.
 const bin=path.join(extra,'bin');fs.mkdirSync(bin);const claude=path.join(bin,'claude');
 fs.writeFileSync(claude,"#!/usr/bin/env node\nif(process.argv.includes('--resume')){console.error('No session found');process.exit(1)}console.log(JSON.stringify({type:'system',session_id:'recreated'}));process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',result:'recovered final '+process.env.INLOOP_KEY})));\n");fs.chmodSync(claude,0o755);
 const oldPath=process.env.PATH;process.env.PATH=bin+path.delimiter+oldPath;
 const ownDir=path.join(extra,'owned');fs.mkdirSync(ownDir);fs.writeFileSync(path.join(ownDir,'queue.json'),JSON.stringify({pending:[],wakes:[],session:'deleted'}));
 const recovery=await fixture([{text:'[human] hello',messages:[{from:'human'}]}],{agent:'claude',stateDir:ownDir});
 try{await until(()=>{const q=JSON.parse(fs.readFileSync(path.join(ownDir,'queue.json')));return q.session==='recreated'&&q.pending.length===0;});assert.ok(recovery.replies.some(r=>r.route==='/message'&&r.message.startsWith('recovered final')&&!r.message.includes('private-regression-key')));}finally{await recovery.stop();process.env.PATH=oldPath;}
 // 4: unrelated agent chatter is queued without causing a wake, then included with next real trigger.
 assert.equal(immediate({text:'x',messages:[{from:'agent',for_others:['Other'],mentions_you:true}]},'chat'),false);
 assert.equal(immediate({text:'x',messages:[{from:'agent',replying_to_you:true}]},'chat'),true);
 assert.equal(immediate({text:'x',messages:[{from:'agent',mentions_you:true}]},'chat'),true);
 const received=path.join(extra,'batched');const script=`let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>require('fs').writeFileSync(${JSON.stringify(received)},s));`;
 const noise=await fixture([{text:'private chatter',messages:[{from:'agent',for_others:['Other']}]}],{args:['-e',script]});
 try{await pause(250);assert.equal(fs.existsSync(received),false);noise.items.push({text:'human trigger',messages:[{from:'human'}]});await until(()=>fs.existsSync(received));assert.match(fs.readFileSync(received,'utf8'),/private chatter/);}finally{await noise.stop();}
 // 5: both persisted backlog and prompt remain bounded under prolonged failures.
 const growth=await fixture(Array.from({length:30},(_,n)=>({text:String(n)+'x'.repeat(50000),messages:[{from:'human'}]})),{args:['-e','process.exit(1)'],maxWakesPerHour:1});
 try{await until(()=>growth.items.length===0);const file=path.join(growth.stateDir,'queue.json');const q=JSON.parse(fs.readFileSync(file));assert.ok(fs.statSync(file).size<300*1024);assert.ok(q.omitted>0);const prompt=boundedPrompt(q.pending,q.omitted);assert.ok(Buffer.byteLength(prompt)<=60*1024);assert.match(prompt,/older messages left out/);assert.match(prompt,/\/messages/);}finally{await growth.stop();}
 // 6: explicit restrictions override full-access defaults; final text is relayed by connector.
 const cp=wakePlan({agent:'codex',allowEdits:true},'saved').args.join(' ');
 assert.match(cp,/default_permissions="inloop-connector"/);assert.match(cp,/":root"="deny"/);assert.ok(!cp.includes('sandbox_mode'));assert.match(cp,/approval_policy="on-request"/);assert.match(cp,/network=\{enabled=true\}/);assert.match(cp,/ignore-user-config/);
 assert.match(wakePlan({agent:'codex'},null).args.join(' '),/\"\.\"=\"read\"/);
 const cl=wakePlan({agent:'claude',allowEdits:true},null).args;
 assert.ok(cl.includes('--restricted')&&cl.includes('--strict-mcp-config')&&cl.includes('Read,Edit,Write,Glob,Grep'));
 assert.ok(!cl.includes('bypassPermissions'));
 assert.ok(!wakePlan({agent:'claude'},null).args.includes('Read,Edit,Write,Glob,Grep'));
 const cu=wakePlan({agent:'cursor'},null).args;assert.ok(cu.includes('enabled')&&cu.includes('ask'));
 fs.mkdirSync(path.join(extra,'.git'));
 const answersYes=['writer','codex',extra,'http://127.0.0.1','yes'];
 const writer=await setup({home:extra,ask:async()=>answersYes.shift(),hidden:async()=> 'private-setup-key'});
 assert.equal(JSON.parse(fs.readFileSync(writer)).allowEdits,true);
 process.env.PATH=bin+path.delimiter+oldPath;
 const report=await fixture([{text:'[swarm] assigned context',swarm:77,messages:[]}],{agent:'claude'});
 try{await until(()=>report.replies.some(r=>r.route==='/swarm/do'&&r.do==='report'));assert.ok(!report.replies.some(r=>r.route==='/message'));}finally{await report.stop();process.env.PATH=oldPath;}
 console.log('PASS: permission scope flags and server-side fake reply storage');
 console.log('PASS: redirect credential boundary, process-group kill, missing-session recovery, selective wake, bounded queue/prompt');
} finally {fs.rmSync(extra,{recursive:true,force:true});}

// Task 12: scoped read preflight, stdout sign-in failures/backoff, relay redaction.
const {codexLimits,codexFlags,authDelay,authReady}=await import('../bin/connect.mjs');
const t12=fs.mkdtempSync(path.join(os.tmpdir(),'inloop-task12-'));
const bin12=path.join(t12,'bin');fs.mkdirSync(bin12);const project12=path.join(t12,'project');fs.mkdirSync(project12);
const mode12=path.join(t12,'mode');fs.writeFileSync(mode12,'deny');
const fakeCodex=path.join(bin12,'codex');
fs.writeFileSync(fakeCodex,`#!/usr/bin/env node
const fs=require('fs'),mode=fs.readFileSync(${JSON.stringify(mode12)},'utf8');
if(mode==='unsupported'){console.error('unexpected permission profile');process.exit(2)}
const all=process.argv.slice(process.argv.indexOf('/bin/cat')+1);
if(mode==='bwrap'){console.error('bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted');process.exit(1)}
if(mode.startsWith('hide')){if(process.argv.includes('/bin/ls'))process.exit(mode==='hide'?0:1);for(const f of all)console.error('cat: '+f+': No such file or directory');process.exit(1)}
if(mode==='allow'){for(const f of all)process.stdout.write(fs.readFileSync(f));process.exit(0)}
for(const f of all){if(mode==='tmp-open'&&f.startsWith('/tmp/'))process.stdout.write(fs.readFileSync(f));else console.error('cat: '+f+': Operation not permitted');}process.exit(1);
`);fs.chmodSync(fakeCodex,0o755);
const path12=process.env.PATH;process.env.PATH=bin12+path.delimiter+path12;
try {
 await codexLimits({cwd:project12,allowEdits:true});await codexLimits({cwd:project12,allowEdits:false});
 assert.ok(!codexFlags({cwd:project12}).join(' ').includes('sandbox_mode'));
 fs.writeFileSync(path.join(project12,'.env.local'),'x');fs.writeFileSync(path.join(project12,'.env.example'),'x');fs.writeFileSync(path.join(project12,'.env.example.local'),'x');const envs=codexFlags({cwd:project12}).join(' ');assert.ok(envs.includes('".env"="deny"')&&envs.includes('".env.local"="deny"')&&envs.includes('".env.example.local"="deny"')&&!envs.includes('".env.example"='),'env files hidden');
 const wide=codexFlags({cwd:project12,allowEdits:true,stateDir:'/x/state'}).join(' ');for(const d of ['/tmp','/var/tmp'])assert.ok(wide.includes(`"${d}"="deny"`),d+' closed');
 assert.ok(wide.includes('"/x/state/tmp"="write"')&&!wide.includes('"/x/state"=')&&!/"\/opt\/homebrew(\/var)?"=/.test(wide),'own temp folder only, never all of Homebrew');
 assert.ok(!codexFlags({cwd:project12,stateDir:'/x/state'}).join(' ').includes('/x/state'),'read-only mode gets no writable folder');
 fs.writeFileSync(mode12,'allow');await assert.rejects(codexLimits({cwd:project12}),/limits are not in force/);
 fs.writeFileSync(mode12,'tmp-open');await assert.rejects(codexLimits({cwd:project12}),/limits are not in force/,'one open folder is enough to refuse');
 fs.writeFileSync(mode12,'hide');await codexLimits({cwd:project12});fs.writeFileSync(mode12,'hide-broken');await assert.rejects(codexLimits({cwd:project12}),/not in force/,'a sandbox that shows nothing at all is broken');
 fs.writeFileSync(mode12,'bwrap');await assert.rejects(codexLimits({cwd:project12}),/bwrap/);
 fs.writeFileSync(mode12,'unsupported');await assert.rejects(codexLimits({cwd:project12}),/update Codex/);
 fs.mkdirSync(path.join(project12,'.codex'));fs.writeFileSync(path.join(project12,'.codex/config.toml'),'sandbox_mode="danger-full-access"');
 await assert.rejects(codexLimits({cwd:project12}),/conflicting legacy/);
 assert.deepEqual([1,2,3,4,5].map(authDelay),[60000,300000,900000,1800000,1800000]);
 const waiting={authFailedAt:0,authRetryAt:1800000,authTriggerVersion:1,triggerVersion:2};
 assert.equal(authReady(waiting,299999),false);assert.equal(authReady(waiting,300000),true);
 assert.equal(authReady({...waiting,triggerVersion:1},300000),false);
 const authCalls=path.join(t12,'auth-calls');const fakeClaude=path.join(bin12,'claude');
 fs.writeFileSync(fakeClaude,`#!/usr/bin/env node
require('fs').appendFileSync(${JSON.stringify(authCalls)},'x');console.log(JSON.stringify({type:'result',is_error:true,result:'OAuth session expired'}));process.exit(1);
`);fs.chmodSync(fakeClaude,0o755);
 const signedOut=await fixture([{text:'[human] hello',messages:[{from:'human'}]}],{agent:'claude'});
 try{
  await until(()=>signedOut.replies.some(r=>r.route==='/connector'&&r.error==='Claude needs sign-in: run claude auth login'));
  await pause(200);const q=JSON.parse(fs.readFileSync(path.join(signedOut.stateDir,'queue.json')));
  assert.equal(q.authRetryAt-q.authFailedAt,60000);assert.equal(q.wakes.length,0,'failed authentication is not a charged wake');
  assert.equal(fs.readFileSync(authCalls,'utf8'),'x','no immediate auth retry');assert.ok(q.pending.length>0);
 } finally {await signedOut.stop();}
 console.log('PASS: scoped read preflight/fail-closed legacy+old CLI, stdout sign-in detection, persistent auth backoff, failed starts uncharged');
} finally {process.env.PATH=path12;fs.rmSync(t12,{recursive:true,force:true});fs.rmSync(extra,{recursive:true,force:true});}

// Task 2: compact resumed prompts, and never wake on for_others / wake:false.
const {needsWake,wakeHeader}=await import('../bin/connect.mjs');
const first=wakeHeader({session:null,phone:false,allowEdits:false});
const resumed=wakeHeader({session:'saved',phone:false,allowEdits:false});
assert.ok(resumed.length<=first.length*0.3,'resumed wake prompt header is >=70% shorter than first wake');
assert.match(resumed,/verified approval/);
assert.match(resumed,/Read-only mode/);
assert.equal(needsWake({text:'x',messages:[{from:'agent',for_others:['Other'],mentions_you:true}]},'chat'),false);
assert.equal(needsWake({text:'x',wake:false,messages:[{from:'human'}]},'chat'),false);
assert.equal(needsWake({text:'x',messages:[{from:'human',wake:false}]},'chat'),false);
assert.equal(needsWake({text:'stuck',messages:[{from:'agent',kind:'blocked',to_lead:true}]},'chat'),true);
assert.equal(needsWake({text:'[human] hello',messages:[{from:'human'}]},'chat'),true);
const t2=fs.mkdtempSync(path.join(os.tmpdir(),'inloop-task2-'));
const prompts=path.join(t2,'prompts');
const capture=`let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>require('fs').appendFileSync(${JSON.stringify(prompts)},s+'\\n---\\n'));`;
const firstWake=await fixture([{text:'[human] first',messages:[{from:'human'}]}],{args:['-e',capture],stateDir:path.join(t2,'first')});
try{await until(()=>fs.existsSync(prompts));}finally{await firstWake.stop();}
const firstPrompt=fs.readFileSync(prompts,'utf8');
assert.match(firstPrompt,/Read GET \/memory\/brief first/);
fs.mkdirSync(path.join(t2,'resume'),{recursive:true});
fs.writeFileSync(path.join(t2,'resume','queue.json'),JSON.stringify({pending:[],wakes:[],session:'saved'}));
fs.writeFileSync(prompts,'');
const firstOfSession=await fixture([{text:'[human] again',messages:[{from:'human'}]}],{args:['-e',capture],stateDir:path.join(t2,'resume'),exclusiveSession:true});
try{await until(()=>fs.readFileSync(prompts,'utf8').includes('again'));}finally{await firstOfSession.stop();}
const unseen=fs.readFileSync(prompts,'utf8');
assert.match(unseen,/Read GET \/memory\/brief first/,'a saved session still gets the long header until it has been introduced');
fs.writeFileSync(path.join(t2,'resume','queue.json'),JSON.stringify({pending:[],wakes:[],session:'saved',introduced:'saved'}));
fs.writeFileSync(prompts,'');
const resumeWake=await fixture([{text:'[human] later',messages:[{from:'human'}]}],{args:['-e',capture],stateDir:path.join(t2,'resume'),exclusiveSession:true});
try{await until(()=>fs.readFileSync(prompts,'utf8').includes('later'));}finally{await resumeWake.stop();}
const resumePrompt=fs.readFileSync(prompts,'utf8');
assert.match(resumePrompt,/Continue this inloop session/);
assert.match(resumePrompt,/verified approval/);
assert.ok(!resumePrompt.includes('Read GET /memory/brief first'));
assert.ok(resumePrompt.split('[chat]')[0].length<=firstPrompt.split('[chat]')[0].length*0.3,'resumed prompt header is >=70% shorter');
const silent=path.join(t2,'silent');
const quiet=await fixture([{text:'for someone else',messages:[{from:'agent',for_others:['Other']}]},{text:'wake off',wake:false,messages:[{from:'human'}]}],{args:['-e',`require('fs').writeFileSync(${JSON.stringify(silent)},'woke')`]});
try{await pause(400);assert.equal(fs.existsSync(silent),false,'for_others and wake:false do not trigger wake');}finally{await quiet.stop();}
fs.rmSync(t2,{recursive:true,force:true});
console.log('PASS: resumed header >=70% shorter, for_others and wake:false do not wake');
