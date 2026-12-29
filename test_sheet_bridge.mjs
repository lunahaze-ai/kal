import test from 'node:test';
import assert from 'node:assert/strict';
import {directory} from './extension/offerpath.mjs';
import {createSheetBridge} from './extension/sheet-bridge.mjs';

test('managed sheet sync uses verified links and resumes the same import after failure',async()=>{
  const account={id:3,email:'demo@example.org',fields:{name:'Demo'},revision:'one',generation:'one'};
  const saved={},ops=[];
  const canonical='https://job-boards.greenhouse.io/example/jobs/123';
  const job={id:'row',url:canonical,token:'token'};
  let ack=false,fail=true,pulled=false;
  globalThis.location={origin:'https://app.offerpath.bid'};
  globalThis.chrome={
    tabs:{query:async()=>[{id:1}]},
    scripting:{executeScript:async({func,args})=>[{result:await func(...args)}]},
    storage:{local:{get:async()=>saved,set:async d=>Object.assign(saved,d),remove:async k=>delete saved[k]}}
  };
  globalThis.fetch=async(path,opts)=>{
    if(path==='/api/auth/session') return Response.json({role:'admin',workspace_id:'w',user_id:1});
    if(path==='/api/pilot/directory') return Response.json({accounts:[account],defaults:{version:1}});
    assert.equal(path,'/api/pilot/sheets/3');
    const body=JSON.parse(opts.body);
    assert.equal(body.email,account.email);
    if(body.action==='list') return Response.json({version:'one',settings:{}});
    if(body.action==='deliver') {
      assert.equal(body.jobs[0].url,canonical);
      return Response.json({results:{abc:{status:'distributed',tab:1}}});
    }
    if(body.action==='preview') return Response.json({jobs:[job,{id:'two',url:'https://example.org/careers'}],total:2});
    assert.equal(body.action,'reserve');
    ops.push(body.operation);
    return Response.json({jobs:[job]});
  };
  const applicant=(await directory())[0].alias;
  const bridge=createSheetBridge(async(op,p)=>{
    assert.equal(p.applicant,applicant);
    if(p.command==='bind') return {pending:[{operation:'abc',version:'one',category:'one-page',canonical,url:'https://example.org/redirect'}]};
    if(p.command==='ack') {ack=true;return {pending:[]};}
    if(p.command==='import' && fail) throw Error('Interrupted');
    assert.equal(p.jobs.length,1);
    return {available:['row'],counts:{}};
  },async()=>{pulled=true;});
  assert.equal(await bridge.run('Local'),null);
  await bridge.run(applicant);
  assert.ok(ack);
  const apply=command=>bridge.apply({command,applicant,windowId:1,params:{selected:{row:'token'}}});
  assert.equal((await apply('preview')).counts.unsupported,1);
  await assert.rejects(apply('reserve'),/Interrupted/);
  assert.equal((await apply('list')).retry,true);
  fail=false;
  assert.equal((await apply('retry')).added,1);
  assert.ok(pulled);
  assert.equal(ops[0],ops[1]);
  assert.equal((await apply('list')).retry,false);
});
