import test from 'node:test';
import assert from 'node:assert/strict';
import {describeSync} from './extension/sync-view.mjs';
import {dashboard, sync, authorize, receipt, verificationPrompt, verificationStatuses} from './extension/offerpath.mjs';

test('admin session, profile revision, and verification metadata only', async () => {
  const store = {}, waits = [];
  const session = {role:'admin',workspace_id:'one',user_id:1};
  const account = {id:1,fields:{name:'Example Person'},email:'test@example.org',revision:'v1'};
  const defaults = {version:'v1'};
  globalThis.location = {origin:'https://app.offerpath.bid'};
  globalThis.chrome = {
    tabs:{query:async ({url})=>{assert.equal(url,'https://app.offerpath.bid/*');return [{id:1}]}},
    scripting:{executeScript:async ({target,func,args})=>[{result:target.tabId>=2 ? {recipient:account.email,url:'https://job-boards.greenhouse.io/example/jobs/'+(121+target.tabId)} : await func(...args)}]},
    storage:{session:{
      get:async()=>store,set:async data=>Object.assign(store,data),
      remove:async keys=>[].concat(keys).forEach(k=>delete store[k]),
    }},
  };
  chrome.storage.local = chrome.storage.session;
  let accounts = [account];
  globalThis.fetch = async (url,opts)=>{
    if (url==='/api/auth/session') return Response.json(session);
    assert.equal(opts.headers['X-OfferPath-Workspace'],'one');
    if (url==='/api/pilot/directory') return Response.json({accounts,defaults});
    if (url==='/api/pilot/profiles/1') return Response.json({...account,defaults,pdf:'fixture'});
    assert.equal(url,'/api/pilot/waits');
    if (!opts.body) return Response.json(waits.filter(x=>!x.done).reverse().map(x=>({
      attempt:x.attempt,account:x.account,ready:true,messageId:Number(x.posting),email:account.email
    })));
    waits.push(JSON.parse(opts.body));
    return Response.json({ok:true});
  };
  const [a] = await sync(async (op,args)=>args.profile ? {applicant:{name:args.name+' · '+args.key}} : {missing:true});
  const native = async (op,args)=>op==='pilot-current'?{current:true}:{applicant:{name:args.name+' · '+args.key}};
  const good = await dashboard(native,true);
  assert.equal(describeSync(good).healthy,true);
  assert.ok(good.last);
  assert.equal(good.synced,1);
  defaults.version='shared-only-';
  assert.equal((await dashboard(native)).globals,'Not configured');
  defaults.version='v1';
  const job = {id:crypto.randomUUID(),tabId:2,company:'Example',title:'Engineer',applicant:a.name,url:'https://job-boards.greenhouse.io/example/jobs/123'};
  await authorize(job);
  await assert.rejects(authorize(job,async()=>({current:false})),/changed on this laptop/);
  accounts = [{...account,id:2,fields:{name:'Other Person'}},account];
  const batch = await sync(async (operation,args)=>{
    if (args.name==='Other Person') throw Error('Invalid PDF');
    return {applicant:{name:args.name+' · '+args.key,readiness:'ready'}};
  });
  assert.equal(batch[0].readiness,'needs_setup');
  assert.equal(batch[1].name,a.name);
  const partial = await dashboard(native);
  assert.equal(partial.total,2);
  assert.equal(partial.synced,1);
  assert.equal(partial.last,good.last);
  assert.equal(describeSync(partial).healthy,false);
  accounts = [account];
  await receipt(job,'blocked:challenge');
  await receipt(job,'blocked:challenge');
  await receipt(job,true);
  assert.deepEqual(Object.keys(waits[0]).sort(),['account','attempt','employer','posting','provider','revision','title']);
  assert.deepEqual(waits[1],{attempt:waits[0].attempt,done:true});
  const jobs = Array.from({length:5},(_,i)=>({...job, id:crypto.randomUUID(),tabId:2+i,
    mode:i%2?'single':'auto',startedAt:100, status:i%2?'filled':'uncertain',
    canonical:'https://job-boards.greenhouse.io/example/jobs/'+(123+i)}));
  await Promise.all(jobs.map(j=>receipt(j,'blocked:challenge')));
  const results = await verificationStatuses(jobs);
  assert.equal(results.length,5);
  for (const [i,j] of jobs.entries()) {
    const found = results.find(x=>x.id===j.id);
    assert.ok(found.url.endsWith('/message/'+(123+i)));
    assert.equal(found.tabId,j.tabId);
  }
  assert.deepEqual(await verificationStatuses(jobs.map(j=>({...j,startedAt:101}))),[]);
  assert.deepEqual(await verificationStatuses(jobs.map(j=>({...j,tabId:42}))),[]);
  // The same tab ID and embed path can now belong to another job or applicant.
  const previous = chrome.scripting.executeScript;
  let prompt = {recipient:account.email, url:'https://boards.greenhouse.io/embed/job_app?for=example&token=123'};
  chrome.scripting.executeScript = async options => options.target.tabId===2 ? [{result:prompt}] : previous(options);
  const status = async () => (await verificationStatuses([jobs[0]]))[0];
  assert.equal((await status()).status,'ready');
  prompt.url = 'https://boards.greenhouse.io/embed/job_app?for=example&token=124';
  assert.equal((await status()).url,null);
  prompt.url = 'https://boards.greenhouse.io/embed/job_app?for=other&token=123';
  assert.equal((await status()).url,null);
  prompt.url = jobs[0].canonical;
  prompt.recipient = 'another@example.org';
  assert.equal((await status()).url,null);
  prompt=null;
  assert.equal(await status(),undefined);
  chrome.scripting.executeScript = previous;
  account.generation = 'new mailbox';
  await assert.rejects(authorize(job));
  delete account.generation;
  defaults.version='v2';
  await assert.rejects(authorize(job));
  session.role=null;
  assert.equal((await dashboard(native)).state,'signed-out');
  session.role='bidder';
  assert.equal((await dashboard(native)).state,'denied');
  await assert.rejects(authorize(job),/admin/);
  session.role='admin';
  location.origin='https://example.org';
  await assert.rejects(authorize(job),/admin/);
});

test('split verification prompt reads destination without reading security code boxes',()=>{
  const box={getClientRects:()=>[{}],get value(){throw Error('must not read security code')}};
  globalThis.document={body:{innerText:'A verification code was sent to user+test@example.org. To submit your application, enter the 8-character code to confirm you’re a human.'},
    querySelector:()=>null, querySelectorAll:()=>Array(8).fill(box)};
  assert.equal(verificationPrompt().recipient,'user+test@example.org');
  document.body.innerText += ' A verification code was sent to other@example.org.';
  assert.equal(verificationPrompt().recipient,'');
  document.querySelector=()=>box;
  assert.equal(verificationPrompt(),null);
  delete globalThis.document;
});
