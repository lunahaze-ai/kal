// Two real tabs, an isolated Chrome profile and a loopback page. No external requests.
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {employerButton} from './extension/cafe-outbound.mjs';
import {scanCafeResults} from './extension/cafe-scroll.mjs';

const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = mkdtempSync(join(tmpdir(), 'offerpath-hidden-'));
const result = Promise.withResolvers();
let switched = false;
const server = createServer((req,res)=>{
  res.setHeader('Content-Type','text/html');
  if(req.url==='/other') return res.end('<title>Other tab</title>');
  if(req.url==='/ready' && !switched) {
    switched=true;
  }
  if(req.url==='/passed') result.resolve();
  if(req.url!=='/') return res.end();
  res.setHeader('Cache-Control','no-store');
  res.end(`<!doctype html><title>Search</title>
    <main style="height:120px;overflow:auto"><a href="https://boards.greenhouse.io/example/jobs/1">First</a>
    <div style="height:600px"></div></main>
    <script>
    const list=document.querySelector('main');
    let revealed=false, firstHiddenTop;
    const second=performance.getEntriesByType('navigation')[0].type==='reload';
    if(second) list.insertAdjacentHTML('afterbegin','<a href="https://boards.greenhouse.io/example/jobs/3">New</a>');
    window.chrome={runtime:{onMessage:{addListener(){},removeListener(){}},sendMessage:async m=>{
      if(document.hidden) firstHiddenTop ??= list.scrollTop;
      if(!second && m.url && m.url.endsWith('/1')) { await fetch('/ready'); window.open('/other','_blank'); }
      if(document.hidden && m.background && list.scrollTop>firstHiddenTop && !revealed){
        revealed=true;
        list.insertAdjacentHTML('beforeend','<a href="https://boards.greenhouse.io/example/jobs/2">Next</a>');
      }
      if(document.hidden && m.background && m.url?.endsWith('/2')) sessionStorage.setItem('found','yes');
      // Stand in for the tested alarm and tabs.reload adapter on this loopback page.
      if(!second && m.phase==='done' && sessionStorage.getItem('found')) location.reload();
      if(second && document.hidden && m.background && m.url?.endsWith('/3')){
        history.replaceState(null,'','/job/example');
        const expected=location.href;
        const testButton=(${employerButton});
        const label="Apply directly on employer's site";
        let clicks=0, submits=0;
        const form=document.createElement('form');
        form.onsubmit=e=>{e.preventDefault();submits++;};
        const button=document.createElement('button');
        button.textContent=label;
        button.onclick=()=>{clicks++;window.open('https://boards.greenhouse.io/demo/jobs/123','_blank');};
        form.append(button);
        document.body.append(form);
        await testButton(expected);
        if(clicks || submits) throw Error('Touched form');
        document.body.append(button);
        button.textContent='Apply now';
        await testButton(expected);
        if(clicks) throw Error('Touched generic apply');
        button.textContent=label;
        const original=window.open;
        const hit=await testButton(expected);
        if(clicks===1 && !submits && hit.url==='https://boards.greenhouse.io/demo/jobs/123' &&
            document.hidden && original===window.open) await fetch('/passed');
      }
      return {space:1,accepted:m.index};
    }}};
    (${scanCafeResults})('test',location.href);
    </script>`);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
function launch(path) {
  const child=spawn(chromePath,['--headless','--disable-popup-blocking','--disable-background-networking','--no-first-run',
    '--user-data-dir='+profile,'http://127.0.0.1:'+server.address().port+path],{windowsHide:true,stdio:'ignore'});
  child.on('error',result.reject);
  return child;
}
const browser=launch('/');
const timer=setTimeout(()=>result.reject(Error('Hidden-tab scroll timed out. Tab switch requested: '+switched)),55000);
try {
  await result.promise;
  console.log('Verified hidden reload and employer-site click with no form submit or generic Apply click.');
} finally {
  clearTimeout(timer);
  browser.kill();
  server.closeAllConnections();
  server.close();
}
