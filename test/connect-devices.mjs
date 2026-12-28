import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {deviceId,parseVmStat,createDeviceSampler,reportDevices,setup} from '../bin/connect.mjs';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'inloop-devices-test-'));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const until=async f=>{const end=Date.now()+8000;while(!f()&&Date.now()<end)await pause(20);assert.ok(f(),'completed before deadline');};
const listen=async handler=>{const s=createServer(handler);await new Promise(r=>s.listen(0,'127.0.0.1',r));return s;};
const close=s=>new Promise(r=>s.close(r));
let server,redirect,child;
try {
 const id=deviceId(tmp);assert.equal(deviceId(tmp),id);assert.equal(fs.statSync(path.join(tmp,'device-id')).mode&0o777,0o600);
 const same=await Promise.all([createDeviceSampler({dir:tmp,diskPath:tmp,sampleMs:50})(),createDeviceSampler({dir:tmp,diskPath:'/missing-device-test-path',sampleMs:50})()]);
 assert.equal(same[0].id,id);assert.equal(same[1].id,id);assert.equal(same[1].disk_free_gb,null);
 for(const s of same){assert.ok(s.cpu_pct>=0&&s.cpu_pct<=100);assert.ok(s.mem_free_mb>=0&&s.mem_free_mb<=s.mem_total_mb);assert.ok(s.name&&s.os);assert.ok(!('cwd' in s));}
 assert.equal(parseVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages speculative: 200.\nPages purgeable: 30.\nFile-backed pages: 400.\n'),1630*16384);
 assert.equal(parseVmStat(''),null);
 const broken=path.join(tmp,'broken');fs.mkdirSync(broken);fs.writeFileSync(path.join(broken,'device-id'),'broken');assert.throws(()=>deviceId(broken),/preserve/);assert.equal(fs.readFileSync(path.join(broken,'device-id'),'utf8'),'broken');
 const requests=[],logs=[];
 server=await listen((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{requests.push({route:req.url,key:req.headers['x-api-key'],body:JSON.parse(body)});res.end('{}');});});
 const url=`http://127.0.0.1:${server.address().port}`,key='synthetic-device-test-key';
 const ac=new AbortController();let samples=0;
 const loop=reportDevices({url,key},{signal:ac.signal,intervalMs:30,sample:async()=>({...same[0],cpu_pct:++samples}),log:s=>logs.push(s)});
 await until(()=>requests.length>=2);ac.abort();await loop;
 assert.ok(requests.every(r=>r.route==='/device'&&r.key===key&&!('state' in r.body)));assert.ok(requests[1].body.device.cpu_pct>requests[0].body.device.cpu_pct);assert.ok(!logs.join('').includes(key));
 logs.length=0;let leaked=false;redirect=await listen((req,res)=>{leaked=true;res.end('{}');});
 const bounce=await listen((req,res)=>{res.writeHead(302,{Location:`http://127.0.0.1:${redirect.address().port}/leak`});res.end();});
 const stop=new AbortController();const redirected=reportDevices({url:`http://127.0.0.1:${bounce.address().port}`,key},{signal:stop.signal,intervalMs:10000,sample:async()=>same[0],log:s=>logs.push(s)});
 await until(()=>logs.length);stop.abort();await redirected;assert.equal(leaked,false);await close(bounce);await close(redirect);redirect=null;
 await assert.rejects(reportDevices({url:'http://example.com',key},{sample:async()=>same[0]}),/HTTPS/);
 let authCalls=0;const rejected=await listen((req,res)=>{authCalls++;req.resume();res.writeHead(401);res.end('{}');});
 const revoked=new AbortController(),revokedLog=[];
 const revokedRun=reportDevices({url:`http://127.0.0.1:${rejected.address().port}`,key},{signal:revoked.signal,intervalMs:10,sample:async()=>same[0],log:s=>revokedLog.push(s)});
 try{await Promise.race([revokedRun,pause(2000).then(()=>{throw Error('revoked key kept retrying');})]);assert.equal(authCalls,1);assert.match(revokedLog.join(''),/key no longer works/);assert.ok(!revokedLog.join('').includes(key));}finally{revoked.abort();await revokedRun;await close(rejected);}
 const declined=['declined',url,''];await assert.rejects(setup({home:tmp,deviceOnly:true,ask:async()=>declined.shift(),hidden:async()=>{throw Error('key must not be requested');}}),/reporting was declined/);
 const answers=['device-test',url,'yes'];const configFile=await setup({home:tmp,deviceOnly:true,ask:async()=>answers.shift(),hidden:async()=>key});
 const config=JSON.parse(fs.readFileSync(configFile));assert.equal(config.agent,'device');assert.equal(config.allowEdits,false);assert.equal(config.reportDevice,true);
 config.deviceDir=tmp;fs.writeFileSync(configFile,JSON.stringify(config));
 const before=requests.length;let output='';
 child=spawn(process.execPath,[path.resolve('bin/connect.mjs'),'device',configFile],{stdio:['ignore','pipe','pipe']});
 child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 await until(()=>requests.length>before);const exit=new Promise(r=>child.once('exit',(code,signal)=>r({code,signal})));child.kill('SIGTERM');const result=await Promise.race([exit,pause(4000).then(()=>{throw Error('device mode did not stop');})]);child=null;
 assert.equal(result.code,0);assert.ok(!output.includes(key));assert.ok(requests.every(r=>r.route==='/device'));
 console.log('PASS: shared private identity, Mac/Linux sampler, unavailable disk, bounded metrics, device-only CLI, privacy default-no, revoked key stops, no wake/poll routes, redirects blocked, clean termination');
}finally{child?.kill('SIGKILL');if(server)await close(server);if(redirect)await close(redirect);fs.rmSync(tmp,{recursive:true,force:true});}
