// Render the shipped panel against a deterministic, isolated companion fixture.
import {createServer} from 'node:http';
import {readFileSync, mkdtempSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';

const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const dir = mkdtempSync(join(tmpdir(), 'offerpath-cafe-'));
const out = process.env.CAFE_PREVIEWS || dir;
mkdirSync(out, {recursive:true});
function fixture(scenario) {
  const el = id=>document.getElementById(id);
  const delay = () => new Promise(r=>setTimeout(r, 60));
  const discovery = {enabled:true,onSource:scenario!=='jobright',prefs:{include:'AI Engineer,Full Stack',exclude:'Intern',
    ats:'all',skipApplied:true,onePage:false,remote:false,fullTime:false}};
  const base = {category:'one-page',company:'Example',applyUrl:'https://boards.greenhouse.io/example/jobs/123'};
  const jobs = [{...base,id:'a',title:'Platform Engineer',matchScore:92}];
  if (discovery.onSource) jobs.push({...base,id:'b',title:'Senior AI Engineer',discoverySource:'hiringcafe',matchScore:null},
    {...base,id:'c',title:'Full Stack Engineer',discoverySource:'hiringcafe',category:'complex'});
  const alias=scenario==='sheets'?'Demo \u00b7 0123456789abcdef':'Alex Morgan';
  const people = scenario==='jobright' ? [] : [{name:alias,readiness:'ready'}];
  const event = {addListener(){},removeListener(){}};
  window.chrome = {runtime:{getManifest:()=>({version:'0.5.287'}),sendMessage:async m=>{
    if(m.action==='scrape-sheets') return {ok:true,result:{version:'one',today:'2026-01-01',stats:[],counts:{},recipients:[{key:'second',name:'Sam',email:'sam@example.org',categories:['one-page']}],
      tabs:[{id:1,bidder:'Sam',title:'Demo'}],settings:m.params.settings||{enabled:false,'one-page':[],complex:[]}}};
    if(m.command==='review') return {ok:true,result:{links:[{link:'https://hiringcafe.com/job/example-engineer',reason:'restricted'}],total:1}};
    if(m.command==='start') discovery.run={id:'one',applicant:m.applicant,active:true,added:1,duplicates:1,filtered:0,failed:0,
      pending:0,message:'Already collected.'};
    if(m.command==='stop') discovery.run.active=false;
    if(m.command==='configure') discovery.prefs=m.prefs;
    const result = {'scrape-cafe':discovery,'scrape-applicants':people,'scrape-settings':{minimumMatchScore:0,refreshMinutes:10},
      'scrape-state':{discovery,applicant:m.applicant,jobs:m.applicant?jobs:[],running:false,platform:{bound:false}}}[m.action];
    return {ok:true,result:structuredClone(result)};
  }},windows:{getCurrent:async()=>({id:7})},storage:{onChanged:event},tabs:{onActivated:event}};
  const check = (ok,msg) => {if(!ok) throw Error(msg);};
  const change = (id,value) => {el(id).value=value;el(id).dispatchEvent(new Event('change'));};
  window.addEventListener('load',async()=>{
    try {
      await delay();
      if (scenario==='jobright') {
        check(el('scrape-applicant').value==='pilot:local-links','local default');
        check(!el('collector').disabled && !el('copy-links').disabled,'collect and copy');
        check(el('send-selected').hidden,'queue hidden');
      } else change('scrape-applicant',alias);
      await delay();
      if(scenario==='sheets'){
        const panel=el('sheet-panel');
        check(!panel.hidden,'managed destinations');
        panel.open=true;
        const inputs=panel.querySelectorAll('input');
        check(inputs.length===4,'two categories and a second applicant');
        inputs[0].click();
        check(panel.querySelector('.sheet-action').disabled,'empty destination guard');
        inputs[1].click();inputs[3].click();
        check(panel.scrollWidth<=panel.clientWidth+1,'sheet width');
        panel.querySelectorAll('button')[1].click();
        await delay();
        check(!panel.querySelector('input').checked,'discard settings');
        const reset=panel.querySelectorAll('input');
        reset[0].click();reset[1].click();reset[3].click();
        panel.querySelector('button').click();
        await delay();
        check(panel.querySelector('summary').textContent.includes('Also for Sam'),'second applicant saved');
        check(!el('distribution-progress').hidden,'progress stays visible');
        check(!panel.querySelectorAll('input')[2].checked,'independent complex settings');
      }
      const collected=el('local-results');
      const toggle=el('toggle-collected');
      check(!collected.open && !el('job-search').getClientRects().length,'all results closed initially');
      toggle.click();
      check(collected.open && el('job-search').getClientRects().length,'show collected controls');
      toggle.click();
      check(!collected.open && !el('job-results').getClientRects().length,'collapse entire list');
      toggle.click();
      check(el('scrape-title').textContent.includes(discovery.onSource?'HiringCafe':'JobRight'),'heading');
      if (discovery.onSource) {
        check(document.querySelectorAll('.job-score').length===1,'nullable score');
        change('discovery-filter','hiringcafe');
        check(el('one-page-count').textContent==='1','source filter');
        document.querySelector('[data-category="complex"]').click();
        check(el('job-results').textContent.includes('Full Stack'),'complex');
        document.querySelector('[data-category="one-page"]').click();
        change('discovery-filter','all');
        if (scenario==='settings') {
          document.querySelector('.settings-disclosure').open=true;
          el('include-tags').lastChild.click();
          check(el('include-tags').children.length===1,'remove keyword');
          el('cafe-settings').elements.autoScroll.click();
          el('cafe-settings').elements.refreshMinutes.value='2';
          el('cafe-settings').requestSubmit();
          await delay();
          check(discovery.prefs.include==='AI Engineer','saved keyword');
          check(discovery.prefs.autoScroll,'saved scan setting');
          check(discovery.prefs.refreshMinutes===2,'saved refresh interval');
        } else {
          el('collector').click();
          await delay();
          check(el('collector').textContent==='Stop Capture','start');
          check(el('capture-links').textContent==='1 link saved','saved count');
          check(el('capture-meter').value===0.5,'save rate');
          check(el('capture-summary').scrollWidth<=el('capture-summary').clientWidth+1,'summary width');
          if(scenario==='stopped'){
            el('collector').click();await delay();
            check(el('collector').textContent==='Start Capture','stop');
            discovery.onSource=false;
            window.dispatchEvent(new Event('focus'));await delay();
            check(el('scrape-title').textContent.includes('JobRight'),'switch');
            discovery.onSource=true;
            window.dispatchEvent(new Event('focus'));await delay();
          }
          if(scenario==='waiting'){
            Object.assign(discovery.run,{scan:'Waiting to refresh',pass:2,waiting:true,scanEnded:true,refreshAt:Date.now()+120000});
            window.dispatchEvent(new Event('focus'));await delay();
            check(el('collection-detail').textContent.includes('Scan 2 complete. Refresh in'),'countdown');
            check(!el('collector').disabled,'stop during countdown');
          }
          if(scenario==='background'){
            discovery.run.scan='Scanning in background';
            discovery.onSource=false;
            window.dispatchEvent(new Event('focus'));await delay();
            check(el('collection-status').textContent==='Scanning in background','background status');
            check(!el('collector').disabled,'stop available');
          }
          if(scenario==='limited'){
            discovery.retry={applicant:'Alex Morgan',status:'Background retries',remaining:49,attempts:7,resolved:4,added:1,nextAt:Date.now()+60000};
            discovery.run.scan='Direct links only';
            discovery.run.restriction='Access denied';
            Object.assign(discovery.run,{unresolved:2,page:3,pages:10,skipped:12,recovered:4,retryAt:Date.now()+300000});
            el('cafe-review').open=true;
            window.dispatchEvent(new Event('focus'));await delay();
            check(el('collection-detail').textContent.includes('Auto-scroll continues'),'direct guidance');
            check(el('collection-dot').dataset.state==='stopped','warning indicator');
            check(el('cafe-review-links').children.length===1,'saved link');
          }
          if(scenario==='error'){
            discovery.onSource=false;
            discovery.run.message='Posting closed or not listed.';
            discovery.run.failed=1;
            window.dispatchEvent(new Event('focus'));await delay();
            check(el('collection-detail').textContent.includes('closed'),'error feedback');
          }
        }
      }
      check([...document.querySelectorAll('.collection,.scrape-main,.scrape-results,.scrape-job,.scrape-actions')].every(e=>e.scrollWidth<=e.clientWidth+1),'overflow');
      document.body.dataset.report='passed';
    }catch(e){document.body.dataset.report=e.message;}
  });
}
async function scrollFixture() {
  const {scanCafeResults} = await import('/cafe-scroll.mjs');
  const list = document.querySelector('main');
  // Simulate switching away for the second run, including verification and direct-only fallback.
  Object.defineProperty(document,'hidden',{get:()=>blocked});
  const base = 'https://boards.greenhouse.io/example/jobs/';
  const submitted = [];
  let requests = 0;
  let blocked = false;
  let backpressure = true;
  window.fetch = async (url, options) => {
    requests++;
    if (blocked) return new Response('',{status:429,headers:{'Retry-After':'600'}});
    if (options.credentials !== 'same-origin') throw Error();
    return new Response('<a href="'+base+'2">Employer</a>',{headers:{'Content-Type':'text/html'}});
  };
  window.chrome = {runtime:{onMessage:{addListener(){},removeListener(){}},sendMessage:async message=>{
    if (document.body.dataset.report==='passed') return null;
    document.body.dataset.report=[message.phase,requests,list.scrollTop,submitted.length].join('-');
    if (message.discovery?.blocked) {
      if (message.discovery.retryAfter!==600) throw Error('Missing cooldown');
      return {restriction:'limited',retryAt:Date.now()+600000};
    }
    if (message.background !== blocked) throw Error('Wrong visibility state');
    if (message.url) {
      if (backpressure) {backpressure = false; return {space:0};}
      submitted.push(message.url);
    }
    if (message.phase==='done' && list.scrollTop>0 && requests===1 && submitted.join() === [base+'1',base+'2',base+'3'].join()) {
      blocked = true;
      list.innerHTML='<a href="/job/blocked">Restricted</a><a href="'+base+'4">Direct</a>' +
        '<a href="/job/other">Other</a><div style="height:250px"></div>';
      scanCafeResults('second',location.href);
    }
    if (message.phase==='limited' && !list.querySelector('footer') && list.scrollTop>0) {
      if (submitted.at(-1)!==base+'4' || message.unresolved!==2) return null;
      list.insertAdjacentHTML('beforeend','<footer><a href="/job/skipped">Skipped</a><a href="'+base+'5">Later</a></footer>');
      document.title='Just a moment...';
    }
    if (message.phase==='verification') {
      const top=list.scrollTop;
      setTimeout(()=>{
        if(list.scrollTop===top && submitted.at(-1)===base+'4') document.title='Results restored';
      },1500);
    }
    if (message.phase==='done' && requests===2 && list.scrollTop>0 && submitted.at(-1)===base+'5' &&
        message.unresolved===3 && document.title==='Results restored') {
      blocked=false;
      list.innerHTML='<div>Current page no longer has the saved link</div>';
      const result=await scanCafeResults('retry',location.href,'',0,location.origin+'/job/older');
      if(result.target===base+'2' && requests===3) document.body.dataset.report='passed';
    }
    return {space:1,accepted:message.index};
  }}};
  // Virtual-time Chrome does not reliably dispatch compositor scroll events.
  const lazy = setInterval(()=>{
    if (!list.scrollTop) return;
    clearInterval(lazy);
    list.insertAdjacentHTML('beforeend','<footer><a href="'+base+'3">More</a></footer>');
  },500);
  scanCafeResults('first',location.href);
}
async function pagesFixture() {
  const {scanCafeResults} = await import('/cafe-scroll.mjs');
  const base='https://boards.greenhouse.io/demo/jobs/';
  const visited=[], submitted=[], stored=[];
  let carousel=false;
  const row=document.querySelector('nav');
  const show = page => {
    visited.push(page);
    history.replaceState(null,'','?page='+page);
    row.replaceChildren();
    for(let n=1;n<=3;n++){
      const button=document.createElement('button');
      button.textContent=n;
      if(n===page) button.style.backgroundColor='hotpink';
      button.onclick=()=>show(n);
      row.append(button);
    }
    document.querySelector('main').innerHTML='<a href="'+base+page+'">Posting</a><a href="/job/item'+page+'">Detail</a>';
  };
  show(3);
  document.querySelector('aside').onclick=()=>{carousel=true;};
  window.chrome={runtime:{onMessage:{addListener(){},removeListener(){}},sendMessage:async m=>{
    if(m.discovery){
      stored.push(...(m.discovery.updates||[]));
      return {known:{[location.origin+'/job/item1']:base+'10'}};
    }
    if(m.url) submitted.push(m.url.slice(base.length));
    document.body.dataset.report=[m.phase,visited,submitted,stored.length].join('-');
    if(m.phase==='done' && !carousel && visited.join()==='3,1,2,3' &&
        submitted.join()==='1,10,2,3' && stored.length===2) document.body.dataset.report='passed';
    return {space:1,accepted:m.index};
  }}};
  scanCafeResults('scan',location.href,'limited');
}
async function renderedFixture() {
  const {inspectRenderedPosting, selectPosting}=await import('/cafe-render.mjs');
  const gh='https://boards.greenhouse.io/demo/jobs/123';
  const check=async (html,wait=0)=>{
    document.body.innerHTML=html;
    return selectPosting(await inspectRenderedPosting(location.href,wait));
  };
  let clicked=false;
  document.addEventListener('click',()=>{clicked=true;});
  setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<button data-apply-url="'+gh+'">Apply</button>'),400);
  const found=await check('<aside><a href="'+gh+'4">Apply</a></aside>',2200);
  if(found.target!==gh || clicked) throw Error('dynamic link');
  if((await check('<button>Apply</button>')).reason!=='no_link') throw Error('empty');
  if((await check('<a href="https://acme.wd1.myworkdayjobs.com/en-US/jobs/id">Apply</a>')).reason!=='unsupported') throw Error('unsupported');
  if((await check('<a href="'+gh+'">Apply</a><a href="'+gh+'4">Apply</a>')).reason!=='ambiguous') throw Error('ambiguous');
  if((await check('<div id="challenge-form"></div>')).blocked!=='challenge') throw Error('verification');
  document.body.dataset.report='passed';
}
const server=createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.searchParams.get('name')==='rendered'){
    res.setHeader('Content-Type','text/html');
    res.end('<body><script type="module">('+renderedFixture+')().catch(e=>document.body.dataset.report=e.message)</script></body>');
    return;
  }
  if(url.searchParams.get('name')==='pages'){
    res.setHeader('Content-Type','text/html');
    res.end('<aside><button>Next</button></aside><main></main><nav></nav><script type="module">('+pagesFixture+')()</script>');
    return;
  }
  if (url.searchParams.get('name')==='scroll') {
    res.setHeader('Content-Type','text/html');
    res.end('<main style="height:100px;overflow:auto"><a href="https://boards.greenhouse.io/example/jobs/1">First</a>' +
      '<a href="/job/example">Posting</a><a href="/job/example">Duplicate</a><div style="height:250px"></div></main>' +
      '<script type="module">('+scrollFixture+')()</script>');
    return;
  }
  const file=url.pathname.slice(1)||'scrape.html';
  if(!/^[\w-]+\.(html|mjs|css)$|^fonts\/[\w-]+\.woff2$/.test(file)){res.writeHead(404);res.end();return;}
  try{
    let data=readFileSync('extension/'+file);
    if(file==='scrape.html'){
      const width=Number(url.searchParams.get('width'));
      const name=url.searchParams.get('name');
      assert.match(name,/^[a-z]+$/);
      data=data.toString().replace('<head>','<head><style>html,body{width:'+width+'px}</style><script>('+fixture+')("'+name+'")</script>');
    }
    res.setHeader('Content-Type',({mjs:'text/javascript',html:'text/html',css:'text/css',woff2:'font/woff2'})[file.split('.').pop()]);
    res.end(data);
  }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
try{
  for(const [name,width] of [['sheets',310],['sheets',480],['jobright',340],['active',320],['settings',360],['stopped',400],['error',310],['limited',340],['background',320],['waiting',320],['rendered',340],['pages',340],['scroll',360]]){
    if(process.env.SCROLL_ONLY && !['pages','scroll','rendered'].includes(name)) continue;
    const child=spawn(chromePath,['--headless','--disable-background-networking','--no-first-run','--user-data-dir='+join(dir,name),
      '--window-size='+width+',875','--virtual-time-budget='+(name==='pages'?50000:name==='scroll'?55000:name==='rendered'?7000:1300),'--dump-dom','--screenshot='+resolve(['scroll','pages','rendered'].includes(name)?dir:out,name+'.png'),
      'http://127.0.0.1:'+server.address().port+'/?name='+name+'&width='+width],{windowsHide:true});
    let html='',errors='';
    child.stdout.on('data',b=>html+=b);
    child.stderr.on('data',b=>errors+=b);
    const code=await new Promise((r,reject)=>{child.on('exit',r);child.on('error',reject);});
    assert.equal(code,0,errors.slice(-200));
    assert.equal(html.match(/data-report="([^"]+)"/)?.[1],'passed',name+' '+html.match(/<body[^>]*>/)?.[0]);
    console.log(name,width,'passed');
  }
}finally{server.close();}

