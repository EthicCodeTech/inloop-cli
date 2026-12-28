// Remote control of one agent run: stop, pause, steps, phone permission. Stand-in server and agent, nothing leaves this computer.
// With REAL_CLAUDE=1 the agent is the real Claude Code, in a throwaway folder.
import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {createServer} from 'node:http'; import {randomUUID} from 'node:crypto';
import {connect,wakePlan,permitSummary,stepsFrom,claudeAsks,modelList,setup} from '../bin/connect.mjs';
const real=!!process.env.REAL_CLAUDE,tmp=fs.mkdtempSync(path.join(real?path.join(os.homedir(),'.cache'):os.tmpdir(),'inloop-control-')),nap=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(f,what,ms=real?60000:6000)=>{for(const end=Date.now()+ms;Date.now()<end;await nap(20)){const v=f();if(v)return v;}throw Error('Timed out: '+what+' '+(globalThis.W?JSON.stringify([W.runs,W.said,W.log]).slice(0,1500):''));};
let n=0;const ok=(v,what)=>{assert.ok(v,what);n++;console.log('ok  ',what);};
const bin=path.join(tmp,'bin'),project=path.join(tmp,'project');fs.mkdirSync(bin);fs.mkdirSync(project);
// the agent does what the last [[...]] in its prompt says
fs.writeFileSync(path.join(bin,'claude'),`#!/usr/bin/env node
if(process.argv[2]==='--version'){console.log(require('fs').readFileSync(${JSON.stringify(path.join(tmp,'version'))},'utf8'));process.exit();}
const fs=require('fs'),rl=require('readline').createInterface({input:process.stdin}),say=o=>console.log(JSON.stringify(o)),a=process.argv;
fs.appendFileSync(${JSON.stringify(path.join(tmp,'runs'))},JSON.stringify({args:a.slice(2),key:!!process.env.INLOOP_KEY})+'\\n');
say({type:'system',subtype:'init',session_id:a.includes('--resume')?a[a.indexOf('--resume')+1]:require('crypto').randomUUID()});
const end=t=>{say({type:'result',subtype:'success',result:t});};
const use=(name,input)=>say({type:'assistant',message:{content:[{type:'tool_use',name,input}]}});
const phone=a.includes('--permission-prompt-tool');let go=t=>{const w=[...t.matchAll(/\\[\\[(.*?)\\]\\]/g)].pop()?.[1]||'';
 if(w==='own group'){require('child_process').spawn('sh',['-c','sleep 3; touch late.txt'],{detached:true,stdio:'ignore'});use('Bash',{command:'x'});setInterval(()=>{},1000);return;}
 if(w==='hang'){use('Read',{file_path:${JSON.stringify(path.join(project,'src/a.js'))}});use('Read',{file_path:'/etc/passwd'});setInterval(()=>{},1000);return;}
 if(w.startsWith('ask ')){const c=w.slice(4);use('Bash',{command:c});say({type:'control_request',request_id:'r1',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:c}}});return;}
 if(w==='leave'){say({type:'control_request',request_id:'r1',request:{subtype:'can_use_tool',tool_name:'Write',input:{file_path:'/etc/x'}}});return;}
 end('did '+w);if(!phone)process.exit();};
let all='';rl.on('line',l=>{if(!phone){all+=l+'\\n';return;}const e=JSON.parse(l);if(e.type==='user')go(e.message.content);if(e.type==='control_response')end('answer '+e.response.response.behavior+' '+(e.response.response.updatedInput?.command||''));if(e.type==='control_request'){say({type:'control_response',response:{subtype:'success'}});say({type:'result',subtype:'error_during_execution',is_error:true});process.exit(1);}});
rl.on('close',()=>{if(!phone)go(all);else process.exit();});
`,{mode:0o755});
fs.writeFileSync(path.join(tmp,'version'),'2.1.352 (Claude Code)');
if(!real)process.env.PATH=bin+path.delimiter+process.env.PATH;
const runs=()=>{try{return fs.readFileSync(path.join(tmp,'runs'),'utf8').trim().split('\n').map(JSON.parse);}catch{return [];}};
async function world(over={},{old=false}={}) {
  const w={inbox:[],cmds:[],acks:[],runs:[],perms:[],beats:[],said:[],log:[],upto:0,wake:null,queries:[]},ac=new AbortController();
  const srv=createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{const o=b?JSON.parse(b):{},u=q.url.split('?')[0],j=(x,c=200)=>{r.writeHead(c);r.end(JSON.stringify(x));};w.queries.push(q.url);
    if(w.down)return r.destroy();
    if(u==='/inbox'){const t=w.inbox.shift();return j(t?{text:'[human] '+t,upto:++w.upto,messages:[{from:'human'}]}:{text:'',upto:w.upto,messages:[]});}
    if(u==='/connector'){w.beats.push(o);return j({auto_wake:true});}
    if(u==='/message'){w.said.push(o.message);return j({ok:true});}
    if(old&&u.startsWith('/connector/'))return j({error:'not found'},404);
    if(u==='/connector/run'){if(w.noEnd&&o.state==='done')return r.destroy();w.runs.push(o);return j({ok:true});}
    if(u==='/connector/permission'){if(w.noPerm)return j({error:'x'},500);w.perms.push(o);return j({id:o.id,status:'waiting'});}
    if(u==='/connector/control/ack'){w.acks.push(o);if(!w.keep)w.cmds=w.cmds.filter(x=>x.id!==o.id);return j({ok:true});}
    if(u==='/connector/control'){return void setTimeout(()=>j({commands:w.cmds}),w.cmds.length?5:60);}
    j({});});});
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  const dir=path.join(tmp,'s'+Math.random());
  const p=connect({key:'ilk_control_test_key_1234',agent:'claude',cwd:project,url:`http://127.0.0.1:${srv.address().port}`,stateDir:dir,debounceMs:20,pollDelayMs:10,retryMs:30,stepMs:200,interruptMs:real?3000:300,...over},{signal:ac.signal,log:x=>w.log.push(x)});
  w.do=async(k)=>{const id=randomUUID();w.cmds.push({id,...k});return until(()=>w.acks.find(a=>a.id===id),k.do+' acknowledged');};
  w.run=async(i=0)=>until(()=>w.runs.filter(x=>x.state==='started')[i]?.run,'run started');w.ended=(run)=>until(()=>w.runs.find(x=>x.run===run&&['done','failed','stopped'].includes(x.state)),'run ended');
  w.state=()=>JSON.parse(fs.readFileSync(path.join(dir,'queue.json')));globalThis.W=w;w.close=async()=>{ac.abort();await p;srv.closeAllConnections();await new Promise(r=>srv.close(r));};return w;
}
try {
 if(real){
  const w=await world({askPhone:true,allowEdits:true,permitMs:40000,stepMs:2000});
  fs.writeFileSync(path.join(project,'notes.txt'),'hello');
  w.inbox.push('Use Bash to run exactly this and nothing else: cat notes.txt . Then tell me what it printed.');
  let run=await w.run();let p=await until(()=>w.perms[0],'a harmless command asks too');ok(p.summary==='cat notes.txt'&&!p.truncated,'real Claude: even cat asks the phone');
  await w.do({do:'permit',run,request:p.id,allow:true});await w.ended(run);ok(w.runs.at(-1).state==='done'&&/hello/.test(w.said.at(-1)),'real Claude: allowed command ran and the answer was relayed');
  w.inbox.push('Use Bash to run exactly this and nothing else: touch no.txt . If refused, say refused and stop.');run=await w.run(1);p=await until(()=>w.perms[1],'second ask');await w.do({do:'permit',run,request:p.id,allow:false});await w.ended(run);
  ok(!fs.existsSync(path.join(project,'no.txt')),'real Claude: denied command did not run');
  w.inbox.push('Use Bash to run exactly this and nothing else, in the foreground: sleep 25; touch late.txt');run=await w.run(2);p=await until(()=>w.perms[2],'third ask');await w.do({do:'permit',run,request:p.id,allow:true});await nap(4000);
  const t=Date.now();await w.do({do:'stop',run});ok((await w.ended(run)).state==='stopped','real Claude: stopped in '+(Date.now()-t)+' ms');await nap(24000);ok(!fs.existsSync(path.join(project,'late.txt')),'real Claude: the stopped command is really gone');
  ok(w.said.length===2,'a stopped run says nothing');console.log('steps',JSON.stringify(w.runs.filter(x=>x.step).map(x=>x.step)));await w.close();
 } else {
  // plan and pure helpers
  const plain=wakePlan({agent:'claude',allowEdits:true}).args,ask=wakePlan({agent:'claude',allowEdits:true,askPhone:true,model:'opus'}).args;
  ok(!plain.join(' ').includes('Bash')&&!plain.includes('--permission-prompt-tool'),'without askPhone Claude has no commands at all');
  ok(ask.includes('Read,Edit,Write,Glob,Grep,Bash')&&/"ask":\["Bash"\]/.test(ask.join(' '))&&ask[ask.indexOf('--model')+1]==='opus','with askPhone every command asks, and the model is passed on');
  ok(!wakePlan({agent:'codex',askPhone:true,cwd:project}).args.includes('--permission-prompt-tool'),'askPhone changes nothing for other tools');
  let s=permitSummary({command:'npm test'});ok(s.summary==='npm test'&&!s.cut,'a plain command is shown whole');
  s=permitSummary({command:'cat <<E\n\tx\nE'});ok(!s.cut&&s.summary.includes('\t'),'tabs and new lines are shown as they are');
  ok(plain.includes('--restricted')&&ask.includes('--restricted'),'--restricted stays, so files in the project cannot add hooks that run without asking');
  for(const [c,why] of [['x'.repeat(501),'too long'],['curl -H "k: ilk_abcdefgh123"','a key'],['TOKEN=abc123 node x','a token'],['ls \u202e gpj','hidden characters'],['git clone https://u:pw@h/x','a password in an address'],['','empty']]){s=permitSummary({command:c});ok(s.cut&&!/ilk_abc|abc123|:pw@/.test(s.summary)&&s.summary.length<=500,'can only be denied: '+why);}
  ok(JSON.stringify(stepsFrom({type:'assistant',message:{content:[{type:'tool_use',name:'Edit',input:{file_path:project+'/a/b.js',new_string:'secret'}},{type:'tool_use',name:'Read',input:{file_path:'/etc/passwd'}},{type:'tool_use',name:'Bash',input:{command:'echo secret'}}]}},project))==='[{"tool":"Edit","path":"a/b.js"},{"tool":"Read"},{"tool":"Bash"}]','steps carry a tool and a project path, nothing else');
  // stop
  let w=await world({models:['opus','sonnet']});w.inbox.push('[[hang]]');let run=await w.run();await until(()=>w.runs.some(x=>x.state==='step'),'a step');
  ok(!JSON.stringify(w.runs).includes('passwd'),'a file outside the project is not named');
  ok((await w.do({do:'stop',run:randomUUID()})).ok===false&&!w.runs.some(x=>x.state==='stopped'),'a stop for another run is refused');
  const t=Date.now();ok((await w.do({do:'stop',run})).ok&&(await w.ended(run)).state==='stopped'&&Date.now()-t<2000,'stop ends the run');
  await nap(400);ok(w.runs.filter(x=>x.state==='started').length===1&&w.state().pending.length===1&&!w.said.length,'a stopped message is kept but not started again');
  ok((await w.do({do:'stop',run})).error==='That run has already ended','a late stop does nothing');
  w.inbox.push('[[own group]]');run=await w.run(1);await until(()=>w.runs.some(x=>x.run===run&&x.state==='step'),'a step');await nap(300);await w.do({do:'stop',run});await w.ended(run);await nap(3200);ok(!fs.existsSync(path.join(project,'late.txt')),'stop also ends a command that runs in a group of its own, as Codex does');await w.close();
  w=await world({models:['opus','sonnet']});w.inbox.push('[[hang]]');run=await w.run();await w.do({do:'stop',run});await w.ended(run);
  // retry, model, session, pause
  ok(!(await w.do({do:'set_model',model:'other'})).ok&&(await w.do({do:'set_model',model:'opus'})).ok,'only models listed on the computer');
  w.inbox.push('[[one]]');run=await w.run(1);await w.ended(run);ok(w.said[0]==='did one'&&runs().at(-1).args.includes('opus')&&w.state().pending.length===0,'the next message brings the kept one along, with the new model');
  const first=w.state().session;await w.do({do:'new_session'});ok(first&&!w.state().session,'new session forgets the old one');
  ok(w.beats.at(-1).model==='opus'&&w.beats.at(-1).can.includes('stop')&&!w.beats.at(-1).can.includes('permit'),'the heartbeat says what the phone can do');
  await w.do({do:'pause'});w.inbox.push('[[two]]');await until(()=>w.state().pending.length===1,'message saved');await nap(400);ok(w.said.length===1&&w.state().pending.length===1,'paused: messages wait');await w.do({do:'resume'});await until(()=>w.said.length===2,'resumed');ok(w.said[1]==='did two','resumed: they are answered');
  ok((await w.do({do:'retry'})).error==='There is nothing to try again','nothing to retry');
  ok(!(await w.do({do:'exec',command:'id'})).ok&&!(await w.do({do:'set_model',model:'opus',allowEdits:true,cwd:'/'})).error&&!runs().at(-1).args.includes('acceptEdits'),'unknown commands and extra fields change nothing');
  w.keep=true;const id=randomUUID();w.cmds.push({id,do:'pause'});await until(()=>w.acks.filter(a=>a.id===id).length>2,'acked again');w.keep=false;await w.do({do:'resume'});ok(w.log.filter(x=>x==='Phone: pause').length===2,'a command sent twice runs once');
  ok(!w.queries.some(q=>q.includes('ilk_'))&&!w.log.join().includes('ilk_')&&!runs().some(r=>r.args.join().includes('ilk_')),'no key in addresses, logs or arguments');await w.close();
  // permission
  w=await world({askPhone:true,permitMs:700});w.inbox.push('[[ask npm test]]');run=await w.run();let p=await until(()=>w.perms[0],'asked');ok(p.run===run&&p.tool==='Bash'&&p.summary==='npm test'&&p.truncated===false,'the phone is asked with the exact command');
  ok(!(await w.do({do:'permit',run,request:randomUUID(),allow:true})).ok&&!w.said.length,'an answer to a request it never made is refused');
  await w.do({do:'permit',run,request:p.id,allow:true});await w.ended(run);ok(w.said[0]==='answer allow npm test','allow once');ok(runs().at(-1).key===false,'an agent that can run commands has no inloop key');
  ok(!(await w.do({do:'permit',run,request:p.id,allow:false})).ok,'a second answer changes nothing');
  w.inbox.push('[[ask rm x]]');run=await w.run(1);p=await until(()=>w.perms[1],'asked');await w.do({do:'permit',run,request:p.id,allow:false});await w.ended(run);ok(w.said[1]==='answer deny ','deny');
  w.inbox.push('[[ask sleep 1]]');run=await w.run(2);await w.ended(run);ok(w.said[2]==='answer deny ','no answer in time means deny');
  w.inbox.push('[[ask echo ilk_abcdefgh1]]');run=await w.run(3);p=await until(()=>w.perms[3],'asked');ok(p.truncated&&!(await w.do({do:'permit',run,request:p.id,allow:true})).ok,'a command that could not be shown whole cannot be allowed');await w.ended(run);
  w.inbox.push('[[leave]]');run=await w.run(4);await w.ended(run);ok(w.perms.length===4&&w.said.at(-1)==='answer deny ','leaving the project folder is refused without asking');
  w.inbox.push('[[ask sleep 9]]');run=await w.run(5);await until(()=>w.perms[4],'asked');await w.do({do:'stop',run});ok((await w.ended(run)).state==='stopped','stop while it waits for an answer');await w.close();
  // the server restarts and forgets everything while Claude waits
  w=await world({askPhone:true});w.inbox.push('[[ask npm test]]');run=await w.run();p=await until(()=>w.perms[0],'asked');w.down=true;await nap(600);w.runs=[];w.perms=[];w.down=false;
  const p2=await until(()=>w.perms[0],'asked again');ok(p2.id===p.id&&p2.run===run&&w.runs[0]?.state==='started','after a server restart the run and its question come back, with the same id');await w.do({do:'permit',run,request:p.id,allow:true});await w.ended(run);ok(w.said[0]==='answer allow npm test','and Allow still works');
  // the line drops as a run ends
  w.inbox.push('[[ask ls]]');run=await w.run(1);p=await until(()=>w.perms.find(x=>x.run===run),'asked');w.noEnd=true;await w.do({do:'permit',run,request:p.id,allow:true});await until(()=>w.said.length===2,'answered');await nap(4500);assert.ok(!w.runs.some(x=>x.run===run&&x.state==='done'));w.noEnd=false;w.down=true;await nap(300);w.down=false;ok((await w.ended(run)).state==='done','the end of a run is reported later if the line was down');await w.close();
  w=await world({askPhone:true});w.noPerm=true;w.inbox.push('[[ask ls]]');run=await w.run();await w.ended(run);ok(w.said[0]==='answer deny ','inloop unreachable means deny');await w.close();
  w=await world({},{old:true});w.inbox.push('[[one]]');await until(()=>w.said.length,'answer');ok(w.said[0]==='did one'&&w.queries.filter(q=>q.startsWith('/connector/control')).length===1,'an older server: works as before, asks once');await w.close();
  // version check and setup
  for(const [v,y] of [['2.1.352 (Claude Code)',true],['2.2.0',true],['3.0.0',true],['2.1.351',false],['1.9.999',false],['',false]])assert.equal(claudeAsks(()=>({stdout:v})),y,v);ok(!claudeAsks(()=>({error:1})),'only a Claude Code new enough may ask; unknown means no');
  fs.writeFileSync(path.join(tmp,'version'),'2.1.300 (Claude Code)');w=await world({askPhone:true,allowEdits:true});w.inbox.push('[[one]]');await until(()=>w.said.length,'answer');const last=runs().at(-1).args.join(' ');ok(!last.includes('Bash')&&!w.beats.at(-1).can.includes('permit')&&w.log.some(x=>/2\.1\.352/.test(x)),'an older Claude Code works without commands and says why');await w.close();
  assert.deepEqual(modelList(' opus, opus[1m],opus,'),['opus','opus[1m]']);assert.throws(()=>modelList('opus; rm'));assert.throws(()=>modelList('a b'));
  const answers=(...a)=>{const asked=[];return {asked,ask:async q=>{asked.push(q);return a.shift();}};};
  let q1=answers('one','claude',project,'http://127.0.0.1','no','yes','opus,sonnet','no'),cfg=JSON.parse(fs.readFileSync(await setup({home:tmp,ask:q1.ask,hidden:async()=>'k'})));ok(cfg.askPhone===true&&cfg.allowEdits===false&&cfg.models.join()==='opus,sonnet','setup saves what was agreed to');
  q1=answers('two','claude',project,'http://127.0.0.1');cfg=JSON.parse(fs.readFileSync(await setup({home:tmp,ask:q1.ask,hidden:async()=>'k'})));ok(!cfg.askPhone&&!cfg.models,'the default is no');
  q1=answers('three','cursor',project,'http://127.0.0.1');await setup({home:tmp,ask:q1.ask,hidden:async()=>'k'});ok(!q1.asked.some(x=>/phone before/.test(x)),'only Claude is asked about it');
 }
 // the project's secrets never go out with a reply, a question or an error
 if(!real){fs.writeFileSync(path.join(tmp,'version'),'2.1.352 (Claude Code)');const V='s3cr3t/Value+77';fs.writeFileSync(path.join(project,'.env'),'MINE=visible-value-1\n# --- inloop vault (x) ---\nAPI_TOKEN='+V+'\n# --- end inloop vault ---\n');
  const w=await world({askPhone:true,permitMs:500});w.inbox.push('[['+V+' and visible-value-1]]');let run=await w.run();await w.ended(run);ok(w.said[0]==='did [redacted:API_TOKEN] and visible-value-1','a reply hides a known secret and nothing else');
  w.inbox.push('[[ask curl -H '+V+' x]]');run=await w.run(1);const p=await until(()=>w.perms[0],'asked');ok(p.summary==='curl -H [redacted:API_TOKEN] x'&&p.truncated,'a question to the phone hides it, so it can not be allowed there');await w.ended(run);
  fs.writeFileSync(path.join(project,'.env'),fs.readFileSync(path.join(project,'.env'),'utf8').replace(V,'another-Value-88'));w.inbox.push('[[x another-Value-88 '+Buffer.from('another-Value-88').toString('base64')+']]');run=await w.run(2);await w.ended(run);ok(w.said.at(-1)==='did x [redacted:API_TOKEN] [redacted:API_TOKEN]','a changed secret is picked up, base64 too');await w.close();fs.rmSync(path.join(project,'.env'));}
 console.log(`PASS: ${n} checks`);
} finally {fs.rmSync(tmp,{recursive:true,force:true});}
process.exit();
