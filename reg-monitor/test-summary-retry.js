'use strict';
// All calls are mocked. No Slack, network, RSS or published data writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const C = require('./crawler');
const secret = 'NEVER_EXPOSE_RAW_WORKER_RESPONSE';
const start = '2026-12-31T19:00:00.000Z', reopen = '2027-01-01T00:00:00.000Z';
function item(n) {
  return {title:'金融規制に関するお知らせ '+n, date:'2026-12-31', region:'japan', url:'https://example.invalid/retry-'+n};
}
const legacy = i => ({...item(i), aiSummaryStatus:'failed', aiSummaryReason:'api-http-error',
  aiSummaryHttpStatus:502, aiSummaryAttemptedAt:'2026-12-31T18:00:00.000Z'});
const success = async () => ({ok:true, json:async()=>({lines:['認証情報を含まない一次情報の要約']})});
const usage = async () => ({ok:false,status:502,json:async()=>({error:secret,code:'usage_limit',retry_at:reopen,
  details:{token:secret},lines:[secret]})});
(async () => {
  const logs=[];
  const oldLog = console.log;
  let now = new Date(start), calls=0, reads=0, responder=usage;
  const deps = {now:()=>now,fetchBodyText:async()=>{reads++;return '固定の資料';},
    fetch:async(url,opts)=>{
      calls++;
      if (url.includes('slack') || JSON.parse(opts.body).task!=='update') throw Error('Unexpected endpoint');
      return responder();
    }};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'summary-only-'));
  const file=path.join(dir,'data.json');
  const originalFetch=global.fetch;
  let unexpected=0;
  global.fetch=async()=>{ unexpected++; throw Error('external access'); };
  console.log=(...args)=>logs.push(args.join(' '));
  try {
    fs.writeFileSync(file,JSON.stringify({generatedAt:start,sources:['source'],items:Array.from({length:28},(_,i)=>legacy(i))}));
    await C.summaryOnly(file,deps);
    const data=()=>JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(calls,1);
    let store=data();
    assert.equal(store.items[0].aiSummaryErrorCode,'usage_limit');
    assert.equal(store.items[0].aiSummaryRetryAt,reopen);
    assert.equal(store.items[0].aiSummaryPauseUntil,reopen);
    assert.equal(store.items[0].aiSummaryAttempts,2);
    assert.deepEqual(store.items[1],legacy(1));
    assert(!JSON.stringify(store).includes(secret));
    store.items.unshift(item(99)); // new discovery while quota is exhausted
    fs.writeFileSync(file,JSON.stringify(store));
    now=new Date(Date.parse(reopen)-1);
    await C.summaryOnly(file,deps);
    assert.equal(calls,1);
    assert.equal(reads,1);
    assert.equal(data().items[0].aiSummaryStatus,'pending');
    now=new Date(reopen);
    responder=success;
    calls=0;
    await C.summaryOnly(file,deps);
    assert.equal(calls,11,'one fresh plus ten retries');
    assert.equal(data().items[0].aiSummaryStatus,'available');
    for(const expected of [10,8,0]){
      calls=0;
      await C.summaryOnly(file,deps);
      assert.equal(calls,expected);
    }
    store=data();
    assert(store.items.every(i=>i.aiSummaryStatus==='available' && !i.aiSummaryAttempts && !i.aiSummaryHttpStatus && !i.aiSummaryPauseUntil && !i.aiSummaryErrorCode && !i.aiSummaryRetryAt));
    assert.deepEqual(store.sources,['source']);
    assert.equal(store.generatedAt,start);
    assert.deepEqual(fs.readdirSync(dir),['data.json']);
    assert.equal(unexpected,0);
    responder=async()=>({ok:false,status:503,json:async()=>{throw Error(secret);}});
    calls=0;
    const failures=[item(100),item(101),item(102)];
    await C.aiSummarize(failures,deps);
    assert.equal(calls,2,'stop a repeating generic outage');
    assert.equal(failures[2].aiSummaryStatus,'pending');
    await C.aiSummarize(failures,deps);
    assert.equal(calls,2,'shared cooldown survives another invocation');
    calls=0;
    const sample=[item(104)];
    responder=async()=>{throw Error(secret);};
    for(let i=0;i<7;i++){
      now=new Date(now.getTime()+24*3600000);
      await C.aiSummarize(sample,deps);
    }
    assert.equal(calls,5);
    assert.equal(sample[0].aiSummaryRetryExhausted,true);
    assert.equal(sample[0].aiSummaryRetryAt,undefined);
    responder=async()=>({ok:false,status:429,headers:{get:()=> '7200'},json:async()=>({error:secret})});
    const limited=[item(110),item(111)];
    calls=0;
    await C.aiSummarize(limited,deps);
    assert.equal(calls,1);
    assert.equal(Date.parse(limited[0].aiSummaryPauseUntil)-now.getTime(),7200000);
    responder=async()=>({ok:false,status:502,json:async()=>({code:'usage_limit',error:secret,retry_at:secret})});
    const invalid=[item(112)];
    await C.aiSummarize(invalid,deps);
    assert.equal(Date.parse(invalid[0].aiSummaryRetryAt)-now.getTime(),3600000);
    assert(!JSON.stringify([logs,invalid,limited,sample,failures]).includes(secret));
    fs.writeFileSync(file,JSON.stringify({items:[item(119)]}));
    responder=async()=>{fs.writeFileSync(file,'{"items":[],"concurrent":true}');return success();};
    await assert.rejects(C.summaryOnly(file,deps),/重複/);
    assert.equal(data().concurrent,true);
    assert.deepEqual(fs.readdirSync(dir),['data.json']);
    assert.equal(unexpected,0);
  } finally {
    console.log=oldLog;
    global.fetch=originalFetch;
    fs.rmSync(dir,{recursive:true,force:true});
  }
  console.log('Summary retries, outage circuit, no replay notifications, write guard and redaction passed');
})().catch(err=>{console.error(err);process.exitCode=1;});
