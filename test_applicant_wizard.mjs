import {readFileSync, writeFileSync, mkdtempSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const dir=mkdtempSync(join(tmpdir(),'pilot-wizard-'));
const page=join(dir,'index.html');
const html=readFileSync(new URL('extension/applicants.html',import.meta.url),'utf8');
const script=readFileSync(new URL('extension/applicants.mjs',import.meta.url),'utf8');
const fixture=String.raw`
let payload;
let config={version:'',values:{sponsor:'No',notice:'1 week',salary:'170000 – 230000'}};
async function send(msg) {
  if(msg.operation==='global-load')return {ok:true,...config};
  if(msg.operation==='global-save'){config={values:msg.values,version:'one'};return {ok:true};}
  if(msg.operation==='applicants') return {ok:true,applicants:payload?[{name:payload.fields.name,readiness:'ready'}]:[]};
  if(msg.operation==='profile-extract') return {ok:true,fields:{name:'Test Person',email:'demo@example.org'}};
  if(msg.operation==='profile-save') {
    payload=msg;
    return {ok:true,fields:{...msg.fields,filename:msg.filename,extra:Object.fromEntries(msg.extra),version:'1'},applicant:{readiness:'ready',setup_issues:[]}};
  }
  if(msg.operation==='profile-load')return {ok:true,fields:{...payload.fields,filename:payload.filename,extra:Object.fromEntries(payload.extra),version:'1',globalVersion:'one',overrides:payload.overrides}};
  throw Error('unexpected operation');
}
`;
const test=String.raw`
async function waitFor(check) {
  for(let i=0;i<100;i++) {if(check())return;await new Promise(r=>setTimeout(r,10));}
  throw Error(el('message').textContent||'timed out');
}
try{
  await waitFor(()=>!busy && !form.hidden);
  if(!globalMode)throw Error('First run should confirm defaults');
  el('confirm').click();el('next').click();
  await waitFor(()=>!busy && !globalMode);
  const transfer=new DataTransfer();
  transfer.items.add(new File(['sample'],'test.pdf',{type:'application/pdf'}));
  el('file').files=transfer.files;el('file').dispatchEvent(new Event('change'));
  await waitFor(()=>!busy && upload.pdf);
  if(el('name').value!=='Test Person'||!el('sponsor').disabled)throw Error('profile not populated');
  el('address').value='123 Example St, Austin, TX 78701';
  el('override-sponsor').click();
  el('sponsor').value='Yes';
  el('add').click();
  const [q,a]=el('extra').querySelectorAll('input');
  q.value='How soon?';a.value='Two weeks';
  el('next').click();
  await waitFor(()=>!busy&&!el('done').hidden);
  if(!payload.fields.same||payload.fields.sponsor!=='Yes'||!payload.pdf||payload.extra[0][1]!=='Two weeks')throw Error('Missing values');
  el('edit').click();await waitFor(()=>!busy&&!form.hidden);
  if(!el('name').readOnly||el('sponsor').value!=='Yes'||el('extra').children.length!==1)throw Error('edit failed');
  if(el('export-profiles').textContent!=='Backup Applicants'||el('import-profiles').textContent!=='Restore Applicants')throw Error('backup labels');
  el('export-profiles').click();
  if(el('transfer-title').textContent!=='Backup Applicants'||el('transfer-submit').textContent!=='Download encrypted backup')throw Error('backup dialog');
  if(!el('transfer').open||!el('transfer-list').querySelector('input:checked'))throw Error('export selection');
  el('transfer-cancel').click();
  await new Promise(r=>setTimeout(r,30));
  beginTransfer('import');
  if(!el('transfer').open||el('transfer-title').textContent!=='Restore Applicants'||el('transfer-submit').textContent!=='Review backup')throw Error('restore dialog');
  el('transfer-cancel').click();
  document.body.textContent='WIZARD_OK';
}catch(error){document.body.textContent='FAIL '+error.message;}
`;
writeFileSync(page,html.replace(/<script.*<\/script>/,'').replace('</body>',()=>'<script type="module">'+fixture+readFileSync('extension/transfer.mjs','utf8').replaceAll('export ','')+script.replace(/^import .*$/gm,'')+test+'</script></body>'));
const chrome=process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe';
const result=spawnSync(chrome,['--headless','--no-first-run','--disable-background-networking',
 '--user-data-dir='+join(dir,'profile'),'--virtual-time-budget=4000','--dump-dom',pathToFileURL(page).href],{encoding:'utf8',timeout:20000});
assert.equal(result.status,0,result.stderr);
assert.match(result.stdout,/<body>WIZARD_OK<\/body>/);
console.log('Applicant creation, PDF intake, confirmation and editing passed.');
