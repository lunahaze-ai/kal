import test from 'node:test';
import assert from 'node:assert/strict';
import {useCompanion,sync,request,directory,device} from './extension/offerpath.mjs';

test('a second browser syncs and uses sheets without a site tab and fails closed on revocation',async()=>{
  const account={id:3,email:'demo@example.org',generation:'one',revision:'r',fields:{name:'Demo'}};
  let revoked=false,paired=false;
  globalThis.location={origin:'https://app.offerpath.bid'};
  globalThis.chrome={
    tabs:{query:async()=>[{id:12}]},
    scripting:{executeScript:async({func,args})=>[{result:await func(...args)}]}
  };
  globalThis.fetch=async(url,opts)=>{
    if(url==='/api/auth/session')return Response.json({role:'admin',username:'admin',workspace_id:'one',user_id:1});
    if(url==='/api/pilot/directory')return Response.json({accounts:[account]});
    assert.equal(url,'/api/pilot/devices');
    assert.deepEqual(JSON.parse(opts.body),{action:'pair',confirm:true,digest:'a'.repeat(64),name:'Demo'});
    return Response.json({workspace:'one',user:1,id:'123'});
  };
  const native=async(op,m)=>{
    if(op==='pilot-sync') return {missing:true};
    assert.equal(op,'pilot-device');
    if(m.command==='start')return {state:'pending',digest:'a'.repeat(64),name:'Demo'};
    if(m.command==='finish'){paired=true;return {state:'paired'};}
    assert.ok(paired);
    if(revoked) return {state:'revoked'};
    const data=m.path==='directory'?{accounts:[account],defaults:{version:'v'}}:
      m.path==='profiles/3'?{applicant:{name:'Demo · '+m.args.key,readiness:'ready'}}:{ok:true};
    return {state:'connected',scope:'["one",1]',workspace_id:'one',data};
  };
  useCompanion(native);
  const info=await device('inspect');
  await assert.rejects(device('connect','other'),err=>err.state==='changed');
  await device('connect',info.scope);
  delete globalThis.fetch;
  for(let i=0;i<2;i++){
    const store={};
    globalThis.chrome={storage:{session:{set:async d=>Object.assign(store,d),remove:async()=>{}}}};
    const [person]=await sync(native);
    assert.equal(person.readiness,'ready');
    assert.ok(store['pilot:'+person.name]);
    assert.ok((await request('sheets/3',{action:'list'})).data.ok);
    assert.ok((await request('waits')).data.ok);
  }
  revoked=true;
  await assert.rejects(directory(),e=>e.state==='revoked');
});

test('Update now requests a verified download and shows staged status without reloading',async()=>{
  const {createSyncView}=await import('./extension/sync-view.mjs');
  const calls=[],nodes={};
  const el=id=>nodes[id]??={dataset:{},addEventListener(k,f){this[k]=f}};
  globalThis.chrome={runtime:{getManifest:()=>({version:'0.7.1'}),sendNativeMessage:async(_,m)=>{
    calls.push(m);
    return {ok:true,message_id:m.message_id,version:'0.7.1',update:calls.length===1?'current':'staged'};
  }}};
  createSyncView(el,()=>{});
  await new Promise(resolve=>setImmediate(resolve));
  await el('update-now').click();
  assert.equal(calls[1].operation,'update-fetch');
  assert.equal(calls[1].manual,true);
  assert.equal(el('update-now').disabled,true);
  assert.match(el('sync-update').textContent,/Downloaded/);
});
