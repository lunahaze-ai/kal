import test from 'node:test';
import assert from 'node:assert/strict';
import {sync, authorize, receipt} from './extension/offerpath.mjs';

test('admin session, profile revision, and verification metadata only', async () => {
  const store = {}, waits = [];
  const session = {role:'admin',workspace_id:'one',user_id:1};
  const account = {id:1,fields:{name:'Example Person'},email:'test@example.org',revision:'v1'};
  const defaults = {version:'v1'};
  globalThis.location = {origin:'https://app.offerpath.bid'};
  globalThis.chrome = {
    tabs:{query:async ({url})=>{assert.equal(url,'https://app.offerpath.bid/*');return [{id:1}]}},
    scripting:{executeScript:async ({target,func,args})=>[{result:target.tabId===2 || await func(...args)}]},
    storage:{session:{
      get:async()=>store,set:async data=>Object.assign(store,data),
      remove:async keys=>[].concat(keys).forEach(k=>delete store[k]),
    }},
  };
  let accounts = [account];
  globalThis.fetch = async (url,opts)=>{
    if (url==='/api/auth/session') return Response.json(session);
    assert.equal(opts.headers['X-OfferPath-Workspace'],'one');
    if (url==='/api/pilot/directory') return Response.json({accounts,defaults});
    if (url==='/api/pilot/profiles/1') return Response.json({...account,defaults,pdf:'fixture'});
    assert.equal(url,'/api/pilot/waits');
    waits.push(JSON.parse(opts.body));
    return Response.json({ok:true});
  };
  const [a] = await sync(async (op,args)=>args.profile ? {applicant:{name:args.name+' · '+args.key}} : {missing:true});
  const job = {id:crypto.randomUUID(),tabId:2,company:'Example',applicant:a.name,url:'private'};
  await authorize(job);
  await assert.rejects(authorize(job,async()=>({current:false})),/changed on this laptop/);
  accounts = [{...account,id:2,fields:{name:'Other Person'}},account];
  const batch = await sync(async (operation,args)=>{
    if (args.name==='Other Person') throw Error('Invalid PDF');
    return {applicant:{name:args.name+' · '+args.key,readiness:'ready'}};
  });
  assert.equal(batch[0].readiness,'needs_setup');
  assert.equal(batch[1].name,a.name);
  accounts = [account];
  await receipt(job,'blocked:challenge');
  await receipt(job,'blocked:challenge');
  await receipt(job,true);
  assert.deepEqual(Object.keys(waits[0]).sort(),['account','attempt','employer','revision']);
  assert.deepEqual(waits[1],{attempt:waits[0].attempt,done:true});
  account.generation = 'new mailbox';
  await assert.rejects(authorize(job));
  delete account.generation;
  defaults.version='v2';
  await assert.rejects(authorize(job));
  session.role='bidder';
  await assert.rejects(authorize(job),/admin/);
  session.role='admin';
  location.origin='https://example.org';
  await assert.rejects(authorize(job),/admin/);
});
