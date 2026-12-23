import test from 'node:test';
import assert from 'node:assert/strict';
import {isCafe, destination, preferences, keywords, exclusion, publicBoardReader} from './extension/hiringcafe.mjs';
import {createCafe} from './extension/cafe-session.mjs';
import {sourceJobs, cafeVisible} from './extension/cafe-panel.mjs';
import {visibleCategoryJobs} from './extension/scrape-page.mjs';
import {isJobrightUrl} from './extension/scrape-workflow.mjs';

const gh = 'https://boards.greenhouse.io/demo/jobs/123';
const ash = 'https://jobs.ashbyhq.com/acme/094320bb-10a0-4bb1-8e4f-5c76de261b9d';
const home = 'https://hiringcafe.com/classic?searchState=example';
const tick = () => new Promise(resolve => setImmediate(resolve));
test('exact origins, provider switching and hosted aliases', () => {
  assert.ok(isJobrightUrl('https://jobright.ai/jobs'));
  assert.ok(isCafe(home) && isCafe('https://hiring.cafe/job/foo#related'));
  for (const u of ['https://hiringcafe.com.evil.org', 'http://hiring.cafe', 'https://x@hiringcafe.com']) assert.ok(!isCafe(u));
  assert.ok(cafeVisible({discovery:{onSource:true}}));
  assert.ok(!cafeVisible({running:true, discovery:{onSource:true}}));
  assert.ok(!cafeVisible({discovery:{onSource:false}}));
  assert.equal(destination(gh + '?utm_source=a&ref=abc').applyUrl, gh + '?ref=abc');
  assert.equal(destination(gh).canonical, destination(gh.replace('boards','job-boards')).canonical);
  assert.equal(destination(ash + '/application?tracking=1').canonical, destination(ash).canonical);
  for (const u of [gh + 'x', 'https://boards.greenhouse.io.bad.org/demo/jobs/123', 'bad', ash + '/evil']) assert.equal(destination(u), null);
});
test('keyword boundaries, OR, punctuation, compounds and precedence', () => {
  const prefs = preferences({include:'AI Engineer, Full Stack Engineer\nC++,C#, .NET, Node.js',exclude:'Intern'});
  const filter = title => exclusion({title}, prefs);
  for (const title of ['Senior AI Engineer II','Applied AI Engineer','Fullstack Engineer','Full-Stack Engineer',
    'Internal Tools C++','C#',' .NET developer','Node.js','International AI Engineer']) assert.equal(filter(title),'');
  for (const title of ['AI Engineer Intern','C engineer','NodeXjs','NET']) assert.ok(filter(title));
  assert.deepEqual(keywords(' AI,ai\nfull-stack,Fullstack'), ['AI','full-stack']);
  for (const title of ['Retail Engineer','Paid Media']) assert.ok(exclusion({title}, preferences({include:'AI'})));
  assert.equal(exclusion({title:'Engineer'},preferences()),'');
  assert.ok(exclusion({title:''}, prefs).includes('unavailable'));
  assert.ok(exclusion({title:'A'},preferences({remote:true})));
  assert.ok(exclusion({title:'A',employmentType:'PartTime'},preferences({fullTime:true})));
});
test('cached public listings match only selected postings and exclude unlisted jobs', async () => {
  let calls = 0;
  const reader = publicBoardReader(async (url, options) => {
    ++calls;
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    return Response.json({jobs: [{jobUrl:ash, title:'Engineer', isListed:true, workplaceType:'Remote'},
      {jobUrl:ash.slice(0,-1)+'f',title:'Hidden',isListed:false}]});
  });
  const load = url => reader(destination(url), new AbortController().signal);
  const [job] = await Promise.all([load(ash),load(ash+'/application')]);
  assert.equal(job.title,'Engineer');
  assert.equal(job.workplaceType,'Remote');
  await assert.rejects(load(ash.slice(0,-1)+'f'), /not listed/);
  assert.equal(calls,1);
});
test('Greenhouse metadata, invalid responses and rate limits', async () => {
  const load = data => publicBoardReader(async () => data)(destination(gh), new AbortController().signal);
  const job = await load(Response.json({jobs:[{id:123,title:'Engineer',company_name:'Example',location:{name:'Oakland'}}]}));
  assert.equal(job.company,'Example');
  assert.equal(job.location,'Oakland');
  assert.equal(job.publishedAt,null);
  await assert.rejects(load(Response.json({})),/Invalid/);
  await assert.rejects(load(new Response('',{status:429})),/rate limit/);
});
test('source filters do not hide unscored jobs under a JobRight cutoff', () => {
  const cafe = {category:'complex',matchScore:null,discoverySource:'hiringcafe'};
  const jr = {category:'complex',matchScore:94};
  assert.deepEqual(visibleCategoryJobs([cafe,jr], 'complex',90,'','score'),[jr,cafe]);
  assert.deepEqual(sourceJobs([cafe,jr],'jobright'),[jr]);
  assert.deepEqual(sourceJobs([cafe,jr],'hiringcafe'),[cafe]);
});

function fixture(overrides={}) {
  const values = {};
  const storage = {get: async key => ({[key]:structuredClone(values[key])}), set: async patch => Object.assign(values,structuredClone(patch))};
  const tab = {url:home,id:1};
  const saved = [];
  const options = {session:storage,local:storage,activeTab:async()=>tab,binding:async()=>null,
    readBoard:()=>async target=>({...target,title:'Engineer'}),
    classify:async()=>({category:'one-page',reason:'confirmed'}),
    persist:async payload=>{
      if (payload.checkOnly) return {status:'eligible'};
      saved.push(payload);
      return {status:'added'};
    }, ...overrides};
  return {api:createCafe(options),options,tab,saved};
}
test('new tabs, related links, same tab, concurrent duplicate and unrelated navigation', async () => {
  const {api,saved} = fixture();
  await api.start(7,'A');
  await api.navigation({sourceTabId:99,tabId:2,url:gh});
  await api.navigation({tabId:1,url:gh,transitionType:'typed'});
  await api.intent(1,Date.now());
  await api.navigation({sourceTabId:1,tabId:2,url:home});
  await api.intent(2,Date.now());
  await api.navigation({sourceTabId:2,tabId:3,url:gh});
  await api.intent(1,Date.now());
  await api.navigation({tabId:1,url:gh+'4',transitionType:'link'});
  await tick();
  assert.deepEqual(saved.map(p=>p.job.externalJobId).sort(),['123','1234']);
  assert.equal((await api.state(7)).run.added,2);
  await api.closed(1,7);
  assert.equal((await api.state(7)).run.active,false);
});
test('stop fences pending responses, reopening restores the session, disabling preserves settings', async () => {
  const gate = Promise.withResolvers();
  const {api,options,tab,saved} = fixture({readBoard:()=>async target=>{await gate.promise;return {...target,title:'Engineer'};}});
  await api.start(7,'A');
  const {run} = await createCafe(options).state(7);
  tab.url = gh;
  await api.manual(7,run.id);
  await api.manual(7,run.id);
  assert.equal((await api.state(7)).run.pending,1);
  await api.stop(7,run.id);
  tab.url = home;
  await api.start(7,'B');
  gate.resolve();
  await tick();
  assert.equal(saved.length,0);
  assert.equal((await api.state(7)).run.applicant,'B');
  await api.configure({include:'Engineer'},false);
  assert.equal((await api.state(7)).run.active,false);
  assert.equal((await api.config()).prefs.include,'Engineer');
  await assert.rejects(api.start(7,'B'));
});
test('pending manual capture resumes after worker suspension', async () => {
  const {api,options,tab,saved} = fixture({readBoard:()=>async()=>new Promise(()=>{})});
  await api.start(7,'A');
  tab.url=gh;
  await api.manual(7,(await api.state(7)).run.id);
  const restarted = createCafe({...options,readBoard:()=>async target=>({...target,title:'Engineer'})});
  await restarted.resume();
  await tick();
  assert.equal(saved.length,1);
  assert.equal(saved[0].applicant,'A');
  assert.equal((await restarted.state(7)).run.pending,0);
});
test('ATS, one-page and error states never report a successful capture', async () => {
  for (const [prefs,opts,expected] of [[{ats:'ashby'},{},'filtered'],
    [{onePage:true},{classify:async()=>({category:'complex'})},'filtered'],
    [{},{readBoard:()=>async()=>{throw Error();}},'failed'],
    [{},{persist:async()=>{throw Error();}},'failed']]) {
    const {api,tab,saved} = fixture(opts);
    await api.configure(prefs,true);
    await api.start(7,'A');
    tab.url=gh;
    await api.manual(7,(await api.state(7)).run.id);
    await tick();
    assert.equal(saved.length,0);
    assert.equal((await api.state(7)).run[expected],1);
  }
});
test('rapid new tabs retain separate clicks and limit parallel inspection to two', async () => {
  const gate = Promise.withResolvers();
  let count = 0;
  const {api, saved} = fixture({classify:async () => {
    count++;
    await gate.promise;
    return {category:'one-page', reason:'confirmed'};
  }});
  await api.start(7,'A');
  for (let id = 2; id <= 4; id++) await api.intent(1,Date.now());
  for (let id = 2; id <= 5; id++) await api.navigation({sourceTabId:1, tabId:id, url:gh+id});
  await tick();
  assert.equal(count,2);
  assert.equal((await api.state(7)).run.pending,3);
  gate.resolve();
  await tick();
  assert.equal(saved.length,3);
});

test('resolved JobRight redirects and captures share a result with the real score', async () => {
  const {combineDiscoveries} = await import('./extension/scrape-workflow.mjs');
  const jobs = combineDiscoveries([{canonical:gh,matchScore:81},
    {canonical:gh, discoverySource:'hiringcafe', matchScore:null}]);
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].matchScore,81);
  for (const source of ['hiringcafe','jobright']) assert.equal(sourceJobs(jobs,source).length,1);
});

test('automatic scan is opt-in, session scoped and respects capacity and cancellation', async () => {
  const started = [], stopped = [];
  const {api,tab} = fixture({launchScan:async (...args)=>started.push(args),
    cancelScan:(...args)=>stopped.push(args),readBoard:()=>()=>new Promise(()=>{})});
  assert.equal(preferences().autoScroll,false);
  await api.configure({autoScroll:true},true);
  await api.start(7,'A');
  const {id} = (await api.state(7)).run;
  assert.deepEqual(started,[[1,id,home]]);
  tab.windowId=7;
  const data={id,phase:'reading',url:gh,index:1};
  assert.equal(await api.scan({...tab,id:3},data),undefined);
  assert.equal(await api.scan(tab,{...data,id:'stale'}),undefined);
  for(let i=1;i<=24;i++){
    assert.equal((await api.scan(tab,{...data,index:i,url:gh+i})).space,24-i);
  }
  assert.equal((await api.scan(tab,{...data,index:25})).accepted,24);
  await api.interrupted(1);
  assert.equal(await api.scan(tab,data),undefined);
  assert.deepEqual(stopped[0],[1,id]);
  await api.stop(7,id);
  assert.equal((await api.state(7)).run.pending,0);
});

test('failed scanner injection releases the applicant', async () => {
  const {api}=fixture({launchScan:async()=>{throw Error();}});
  await api.configure({autoScroll:true},true);
  await assert.rejects(api.start(7,'A'),/Refresh HiringCafe/);
  assert.equal((await api.state(7)).run.active,false);
});

test('restricted scans accept only supported employer destinations and stop with capture', async () => {
  const {api,tab,saved}=fixture({launchScan:async()=>{}});
  await api.configure({autoScroll:true},true);
  await api.start(7,'A');
  const {id}=(await api.state(7)).run;
  tab.windowId=7;
  for (const phase of ['challenge','limited','signin','denied']) {
    await api.scan(tab,{id,phase,unresolved:2});
    const {run}=await api.state(7);
    assert.equal(run.scan,'Direct links only');
    assert.ok(run.restriction);
    assert.equal(run.scanEnded,false);
  }
  await api.scan(tab,{id,phase:'verification',unresolved:2});
  const paused=(await api.state(7)).run;
  assert.equal(paused.scan,'Results paused');
  assert.equal(paused.scanEnded,false);
  await api.scan(tab,{id,phase:'denied',url:home,index:1,unresolved:2});
  await api.scan(tab,{id,phase:'denied',url:gh,index:2,unresolved:2});
  await tick();
  assert.equal(saved.length,1);
  assert.equal((await api.state(7)).run.unresolved,3);
  await api.stop(7,id);
  assert.equal(await api.scan(tab,{id,phase:'denied',url:gh+'1',index:3}),undefined);
});

test('background scanning stays bound to the source and applicant after a tab switch', async () => {
  const {api,tab,saved}=fixture({launchScan:async()=>{}});
  await api.configure({autoScroll:true},true);
  await api.start(7,'A');
  const {id}=(await api.state(7)).run;
  const source={...tab,windowId:7};
  Object.assign(tab,{id:2,url:'https://example.org/'});
  const message={id,phase:'reading',background:true,url:gh,index:1};
  assert.equal((await api.scan(source,message)).accepted,1);
  await tick();
  const discovery=await api.state(7);
  assert.equal(discovery.run.scan,'Scanning in background');
  assert.ok(cafeVisible({discovery}));
  assert.equal(saved[0].applicant,'A');
  await api.scan(source,{id,phase:'verification',background:true});
  assert.equal((await api.state(7)).run.scan,'Results paused');
  await api.stop(7,id);
  assert.equal(await api.scan(source,message),undefined);
});

function refreshingFixture() {
  const alarms = new Map(), launches = [], reloads = [];
  const source = {id:1,windowId:7,url:home,status:'complete'};
  const refresh = {
    schedule:(id,when)=>alarms.set(id,when),
    clear:id=>alarms.delete(id),
    tab:async()=>source,
    reload:async id=>reloads.push(id),
  };
  const options = {refresh, launchScan:async (...args)=>launches.push(args)};
  return {...fixture(options), alarms, launches, reloads, source};
}

test('refresh waits for checks, survives worker restart and collects the next posting without switching applicant', async t => {
  t.mock.timers.enable({apis:['Date'],now:10000});
  const {api,options,launches,reloads,alarms,source,saved,tab}=refreshingFixture();
  const gate=Promise.withResolvers();
  options.classify=async()=>{await gate.promise;return {category:'one-page'};};
  const first=createCafe(options);
  await first.configure({autoScroll:true,refreshMinutes:1,include:'Engineer'},true);
  await first.start(7,'A');
  const {id}=(await first.state(7)).run;
  tab.id=4;
  await first.scan(source,{id,phase:'limited',url:gh,index:1});
  await first.scan(source,{id,phase:'done'});
  assert.equal(alarms.size,0);
  gate.resolve();
  await tick();
  assert.equal(alarms.get(id),70000);
  alarms.clear();
  await api.resume();
  assert.equal(alarms.get(id),70000);
  t.mock.timers.tick(60000);
  await api.refreshDue(id);
  await api.interrupted(1);
  assert.deepEqual(reloads,[1]);
  await api.loaded(source);
  await api.loaded(source);
  assert.equal(launches.length,2);
  assert.deepEqual(launches[1],[1,id,home,'limited']);
  assert.equal(alarms.size,0);
  await api.scan(source,{id,phase:'limited',url:gh+'4',index:1});
  await tick();
  assert.deepEqual(saved.map(x=>x.applicant),['A','A']);
  const {run}=await api.state(7);
  assert.equal(run.pass,2);
  assert.equal(run.added,2);
  await api.scan(source,{id,phase:'empty'});
  assert.ok(alarms.has(id));
  await api.stop(7,id);
  assert.equal(alarms.size,0);
  await api.refreshDue(id);
  assert.deepEqual(reloads,[1]);
});

test('refresh respects Off, navigation and stale alarms',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10000});
  for(const minutes of [0,0.25,10]){
    const {api,alarms,source,reloads}=refreshingFixture();
    await api.configure({autoScroll:true,refreshMinutes:minutes},true);
    await api.start(7,'A');
    const {id}=(await api.state(7)).run;
    await api.scan(source,{id,phase:'done'});
    assert.equal(alarms.has(id),minutes!==0);
    source.url=home+'&other=1';
    t.mock.timers.tick(600000);
    await api.refreshDue(id);
    assert.deepEqual(reloads,[]);
    assert.equal(alarms.size,0);
  }
  assert.throws(()=>preferences({refreshMinutes:-1}));
});

test('page turns preserve run, skip earlier decisions, and return to page one on refresh',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const {api,source,launches,saved,alarms}=refreshingFixture();
  await api.configure({autoScroll:true,refreshMinutes:1},true);
  await api.start(7,'A');
  const {id}=(await api.state(7)).run;
  const m={id,page:1,pages:3,phase:'reading'};
  await api.scan(source,{...m,url:gh,index:1});
  await tick();
  await api.scan(source,{...m,next:2});
  await api.interrupted(1);
  source.url=home+'&page=2';
  await api.pageLoaded(1,source.url);
  assert.equal(launches[1][4],2);
  await api.scan(source,{...m,page:2,url:gh,index:1});
  await tick();
  assert.equal(saved.length,1);
  assert.equal((await api.state(7)).run.skipped,1);
  assert.equal(alarms.size,0);
  await api.scan(source,{...m,page:2,next:3});
  source.url=home+'&page=3';
  await api.scan(source,{...m,page:3,url:gh+'8',index:2});
  await tick();
  assert.equal(saved.length,2);
  await api.scan(source,{...m,page:3,phase:'done'});
  t.mock.timers.tick(60000);
  await api.refreshDue(id);
  source.url=home;
  await api.loaded(source);
  assert.equal(launches.at(-1)[2],home);
  assert.equal((await api.state(7)).run.pass,2);
});

test('a saved posting is resolved only after employer processing succeeds for its applicant',async()=>{
  const retryLink='https://hiringcafe.com/job/example';
  for(const outcome of ['added','filtered','error']){
    const updates=[], jobs=[];
    const {api,tab}=fixture({launchScan:async()=>{},persist:async payload=>{
      assert.equal(payload.applicant,'A');
      if(payload.discovery?.statusOnly) return {due:[]};
      if(payload.discovery){updates.push(...payload.discovery.updates);return {};}
      if(payload.checkOnly) return {status:'eligible'};
      jobs.push(payload.job);
      return {status:'added'};
    },readBoard:()=>async target=>{
      if(outcome==='error') throw Error();
      return {...target,title:outcome==='filtered'?'Manager':'Engineer'};
    }});
    await api.configure({autoScroll:true,include:'Engineer'},true);
    await api.start(7,'A');
    tab.windowId=7;
    const {id}= (await api.state(7)).run;
    const m={id,phase:'reading'};
    const batch=await api.scan(tab,{...m,discovery:{retry:true}});
    assert.deepEqual(batch.due,[]);
    await api.stop(7,id);
    const worker = {controller:new AbortController(), read:outcome==='error' ? async()=>{throw Error();} :
      async target=>({...target,title:outcome==='filtered'?'Manager':'Engineer'})};
    const result=await api.retryTarget({windowId:7,applicant:'A',scope:null,prefs:preferences({include:'Engineer'})},worker,retryLink,gh);
    assert.equal(jobs.length,outcome==='added'?1:0);
    assert.equal(updates.length,outcome==='error'?0:1);
    if(updates.length)assert.equal(updates[0].link,retryLink);
    assert.ok(outcome==='error'?result.error:outcome==='filtered'?result.filtered:result.status==='added');
  }
});

test('independent alarm drains existing backlog without a capture, persists progress and honors cooldown',async t=>{
  const {createRetryScheduler,retryAlarm}=await import('./extension/cafe-retry.mjs');
  t.mock.timers.enable({apis:['Date'],now:100000});
  const {options}=fixture();
  const origin=new URL(home).origin;
  const backlog={origin,applicant:'A',scope:null,dueAt:0};
  const alarms=new Map();
  let remaining=12, blocked=true, requests=0, enabled=true;
  const input={
    alarms:{get:async k=>alarms.get(k),create:async(k,v)=>alarms.set(k,{scheduledTime:v.when}),clear:async k=>alarms.delete(k)},
    storage:{...options.local,remove:async key=>options.local.set({[key]:{}})},
    config:async()=>({enabled,prefs:preferences()}),
    tabs:async()=>[{id:99,url:home,windowId:42,status:'complete'}],
    binding:async()=>null,
    request:async({applicant,discovery})=>{
      if(discovery.action==='backlogs')return {backlogs:remaining?[{...backlog,remaining}]:[]};
      assert.equal(applicant,'A');
      if(discovery.blocked)return {retryAt:Date.now()+300000};
      if(discovery.updates){
        assert.equal(discovery.updates[0].reason,'restricted');
        return {};
      }
      assert.ok(discovery.single && discovery.rendered);
      return {due:[origin+'/job/'+remaining]};
    },
    resolve:async()=>{
      requests++;
      return blocked?{blocked:'challenge'}:{target:gh};
    },
    process:async run=>{
      assert.equal(run.applicant,'A');
      assert.equal(run.windowId,42);
      remaining--;
      return {recovered:true,status:'added'};
    },
  };
  const first=createRetryScheduler(input);
  await Promise.all([first.tick(),first.tick()]);
  assert.equal(requests,1);
  assert.equal(alarms.get(retryAlarm).scheduledTime,400000);
  const next=createRetryScheduler(input);
  await next.ensure();
  assert.equal(requests,1);
  blocked=false;
  t.mock.timers.tick(300000);
  await next.ensure();
  assert.equal(remaining,7);
  t.mock.timers.tick(60000);
  await next.ensure();
  assert.equal(remaining,2);
  t.mock.timers.tick(60000);
  await next.ensure();
  assert.equal(remaining,0);
  const row=await next.status('A',null);
  assert.equal(row.attempts,13);
  assert.equal(row.added,12);
  assert.equal(row.remaining,0);
  assert.equal(await next.status('B',null),undefined);
  await next.stop();
  assert.equal(alarms.size,0);
  enabled=false;
  await next.tick();
  assert.equal(requests,13);
});

test('rendered resolver inspects only the saved posting and cleans up only its inactive tab', async t=>{
  const {renderPosting,selectPosting}=await import('./extension/cafe-render.mjs');
  const original=globalThis.chrome;
  t.after(()=>{globalThis.chrome=original;});
  const link='https://hiringcafe.com/job/example';
  let active=false, inspected=0;
  const removed=[];
  globalThis.chrome={tabs:{
    create:async args=>{assert.deepEqual(args,{windowId:7,active:false,url:link});return {id:40,windowId:7};},
    get:async()=>({url:link,active,windowId:7,status:'complete'}),
    remove:async id=>removed.push(id)
  },scripting:{executeScript:async args=>{
    assert.deepEqual(args.target,{tabId:40});
    inspected++;
    return [{result:{candidates:[gh]}}];
  }}};
  const source={windowId:7,url:home};
  const signal=new AbortController().signal;
  assert.deepEqual(await renderPosting(source,link,signal),{target:gh});
  active=true;
  assert.equal((await renderPosting(source,link,signal)).reason,'unavailable');
  assert.equal((await renderPosting(source,'https://evil.example/job/test',signal)).reason,'inaccessible');
  assert.deepEqual(removed,[40]);
  assert.equal(inspected,1);
  assert.equal(selectPosting({candidates:[gh,gh+'4']}).reason,'ambiguous');
  assert.equal(selectPosting({candidates:[]}).reason,'no_link');
});

test('outbound click accepts posting URLs, strips tracking and ignores unsafe destinations', async()=>{
  const {outboundResult}=await import('./extension/cafe-outbound.mjs');
  assert.equal(outboundResult(gh).target,gh);
  assert.equal(outboundResult('https://www.accenture.com/us-en/careers/jobdetails?id=123&utm_source=x&token=secret').employerUrl,
    'https://www.accenture.com/us-en/careers/jobdetails?id=123');
  for(const url of ['javascript:alert(1)','http://localhost/x','https://hiringcafe.com/job/test','https://evil.com/submit','https://a:b@example.com/job']){
    assert.equal(outboundResult(url).reason,'no_link');
  }
});

test('outbound navigation observes only the temporary tab and removes its listener',async t=>{
  const {captureOutbound}=await import('./extension/cafe-outbound.mjs');
  const original=globalThis.chrome;
  t.after(()=>{globalThis.chrome=original;});
  const link='https://hiringcafe.com/job/example';
  let handler;
  globalThis.chrome={tabs:{get:async()=>({active:false,windowId:7,url:link})},
    webNavigation:{onCommitted:{addListener(fn){handler=fn;},removeListener(fn){assert.equal(handler,fn);handler=null;}}},
    scripting:{executeScript:async args=>{
      assert.equal(args.world,'MAIN');
      assert.equal(args.target.tabId,5);
      handler({frameId:0,tabId:5,url:gh});
      handler({frameId:0,tabId:8,url:gh+'9'});
      handler({frameId:2,tabId:5,url:gh+'8'});
      throw Error('Document navigated');
    }}};
  const result=await captureOutbound(5,7,link,new AbortController().signal);
  assert.equal(result.target,gh);
  assert.equal(handler,null);
});
