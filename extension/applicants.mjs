import {send} from './browser.mjs';
const el=id=>document.getElementById(id);
const form=el('editor');
const personal=['name','email','phone','address','linkedin','github','portfolio','website'];
const keys={
 authorized:'Authorized to work in the U.S.', unrestricted:'All U.S. employers, full time',
 sponsor:'Needs U.S. visa sponsorship now or later',salary:'Desired annual compensation · USD',
 notice:'Notice period and earliest start',languages:'Spoken languages',english:'English proficiency',
 remote:'Open to remote work',hybrid:'Open to hybrid work',onsite:'Open to onsite work',relocation:'Relocate within the U.S.'
};
let current={},shared,upload={},globalMode=false,dirty=false,busy=false;
async function call(operation,data={}){
 const reply=await send({operation,...data});
 if(!reply.ok)throw Error(reply.error||'Companion request failed.');
 return reply;
}
function changed(){dirty=true;el('confirm').checked=false;}
async function run(fn){
 if(busy)return;
 busy=true;el('message').textContent='';
 form.inert=true;
 try{await fn();}
 catch(e){el('message').textContent=e.message;el('message').scrollIntoView({block:'center'});}
 finally{busy=false;form.inert=false;}
}
function addRow(q='',a=''){
 const row=document.createElement('div');row.className='pair';
 for(const [hint,value] of [['Exact question',q],['Answer',a]]){
  const input=document.createElement('input');input.value=value;input.required=true;input.maxLength=240;
  input.placeholder=hint;input.setAttribute('aria-label',hint);row.append(input);
 }
 const remove=document.createElement('button');remove.type='button';remove.textContent='Remove';
 remove.onclick=()=>{row.remove();changed();};row.append(remove);el('extra').append(row);
}
function settings(){
 el('settings').replaceChildren();
 for(const [key,title] of Object.entries(keys)){
  const row=document.createElement('div');row.className='setting';
  const label=document.createElement('label');label.textContent=title;
  const text=['salary','languages','english'].includes(key);
  const control=document.createElement(text?'input':'select');control.id=key;
  if(!text){
   const options=key==='notice'?['1 week','2 weeks','3 weeks','4 weeks']:['Yes','No'];
   control.add(new Option('Review manually',''));
   options.forEach(v=>control.add(new Option(v,v)));
  }
  const enabled=globalMode||current.overrides?.includes(key);
  control.value=enabled&&!globalMode?current[key]:shared.values[key];
  control.disabled=!enabled;
  label.append(control);row.append(label);
  if(!globalMode){
   const box=document.createElement('input');box.type='checkbox';box.checked=!!enabled;
   box.id='override-'+key;
   box.onchange=()=>{control.disabled=!box.checked;if(!box.checked)control.value=shared.values[key];};
   const toggle=document.createElement('label');toggle.className='check';toggle.append(box,'Override');row.append(toggle);
  }
  el('settings').append(row);
 }
 el('extra').replaceChildren();
 for(const [q,a] of Object.entries((globalMode?shared:current).extra||{}))addRow(q,a);
}
function summary(){
 const details=[el('name').value,el('email').value,el('phone').value].filter(Boolean);
 el('contact').querySelector('summary').textContent=details.join(' · ')||'Review contact details';
 el('contact').open=!el('name').value||!el('email').value;
}
function display(data={},global=false){
 globalMode=global;current=data;upload={};dirty=false;form.reset();
 form.hidden=false;el('done').hidden=true;
 el('individual').hidden=global;el('approval').hidden=!global;
 el('confirm').required=global;
 for(const key of personal){el(key).disabled=global;el(key).value=data[key]||'';}
 el('name').readOnly=!!data.version;
 el('file').disabled=global;
 el('filename').textContent=data.filename||'Choose résumé PDF';
 el('heading').textContent=global?'Global Answers':data.version?'Edit '+data.name:'Add an applicant';
 el('intro').textContent=global?'Confirm once for this workspace. Changes apply to new previews across connected browsers. The lower end of the annual range is used for a single expected amount.':'Review inherited answers for accuracy. Expand below to change only this applicant.';
 if(!global){
  const v=data.version?data:shared.values;
  const brief=document.createElement('p');brief.className='inherited';
  brief.textContent=['U.S. work authorization '+(v.authorized||'manual'),'Sponsorship '+(v.sponsor||'manual'),v.salary||'Salary manual',v.notice||'Notice manual'].join(' · ');
  el('intro').append(brief);
 }
 el('defaults').open=global;
 el('summary').textContent=global?'Shared defaults':'Global Answers · '+(data.overrides?.length||0)+' overrides';
 el('help').textContent=global?'Start dates use calendar weeks from the application date. Leave uncertain answers blank for review.':'Select Override to use a different value. Clear it to follow future global changes.';
 el('links').open=false;summary();el('contact').open=false;
 el('next').textContent=global?'Confirm Global Answers':data.version?'Save changes':'Save applicant';
 el('global').classList.toggle('selected',global);
 for(const b of el('list').children)b.classList.toggle('selected',b.dataset.name===data.name);
 el('conflicts').replaceChildren();
 if(global&&shared.conflicts?.length){
  const heading=document.createElement('h2');heading.textContent='Superseded salary memories';el('conflicts').append(heading);
  for(const c of shared.conflicts){const p=document.createElement('p');p.textContent=c.name+' · '+c.old+' → '+c.current;el('conflicts').append(p);}
 }
 settings();
}
async function refresh(){
 shared=await call('global-load');
 const {applicants}=await call('applicants');
 el('health').textContent='● Companion connected';el('list').replaceChildren();
 for(const {name,readiness} of applicants){
  const b=document.createElement('button');b.dataset.name=name;b.textContent=name+(readiness==='ready'?'':' · Needs setup');
  b.onclick=()=>openEditor(name);el('list').append(b);
 }
}
function openEditor(name='',global=false){
 if(dirty&&!confirm('Discard unsaved changes?'))return;
 run(async()=>{
  await refresh();
  if(global||!shared.version){display({},true);return;}
  const data=name?(await call('profile-load',{applicant:name})).fields:{};
  if(data.version&&data.globalVersion!==shared.version)throw Error('Global Answers changed. Reopen this applicant.');
  display(data);
 });
}
el('file').onchange=()=>run(async()=>{
 const file=el('file').files[0];if(!file)return;
 el('file').value='';upload={};el('filename').textContent=current.filename||'Choose résumé PDF';
 if(file.size>10*1024*1024)throw Error('Choose a PDF up to 10 MiB.');
 el('message').textContent='Reading résumé locally…';
 const pdf=await new Promise((resolve,reject)=>{
  const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);
  reader.onerror=()=>reject(Error('Cannot read this file.'));reader.readAsDataURL(file);
 });
 const {fields}=await call('profile-extract',{pdf,filename:file.name});
 upload={pdf,filename:file.name};
 for(const key of personal){
  if(key==='address'||(key==='name'&&current.version))continue;
  if(!current.version||!el(key).value||key==='email'&&fields.email)el(key).value=fields[key]||'';
 }
 summary();el('links').open=!!(fields.linkedin||fields.github);
 el('filename').textContent=file.name;el('message').textContent='';changed();
});
el('global').onclick=()=>openEditor('',true);
el('new').onclick=()=>openEditor();
el('edit').onclick=()=>openEditor(current.name);
el('add').onclick=()=>{addRow();changed();};
form.oninput=e=>{if(e.target!==el('confirm'))changed();};
form.addEventListener('invalid',e=>{const details=e.target.closest('details');if(details)details.open=true;},true);
form.onsubmit=e=>{
 e.preventDefault();
 run(async()=>{
  const extra=[...el('extra').children].map(row=>[...row.querySelectorAll('input')].map(i=>i.value));
  const values=Object.fromEntries(Object.keys(keys).map(k=>[k,el(k).value]));
  const globalVersion=shared.version;
  if(globalMode){
   if(!el('confirm').checked)throw Error('Review and confirm shared answers first.');
   await call('global-save',{values,globalVersion,extra});dirty=false;await refresh();
   display({},!!globalVersion);el('message').textContent='Global Answers saved for connected browsers.';return;
  }
  if(!upload.pdf&&!current.version)throw Error('Choose a résumé first.');
  const fields={...values,same:true};
  for(const key of personal)fields[key]=el(key).value;
  const overrides=Object.keys(keys).filter(k=>el('override-'+k).checked);
  const saved=await call('profile-save',{fields,overrides,extra,globalVersion,version:current.version,...upload});
  current=saved.fields;dirty=false;upload={};form.hidden=true;el('done').hidden=false;
  el('result').textContent=current.name+(saved.applicant.readiness==='ready'?' is ready':' needs setup');
  el('details').textContent=saved.applicant.setup_issues.join(' ')||'Approved résumé · '+current.filename;
  await refresh();
 });
};
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue='';}});
window.addEventListener('focus',async()=>{
 if(!shared||busy||form.hidden||transfer.open)return;
 try{
  const latest=await call('global-load');
  if(latest.version!==shared.version){
   if(dirty)el('message').textContent='Global Answers changed in another browser. Reopen this page to review the changes before saving.';
   else openEditor(current.name,globalMode);
  }
 }catch(e){el('message').textContent=e.message;}
});
openEditor('',location.hash==='#global');

import {pack,unpack,collectProfiles,importRequest} from './transfer.mjs';
const transfer=el('transfer'), picker=el('transfer-file'), password=el('transfer-password');
const submitTransfer=el('transfer-submit'), selection=el('transfer-list');
let mode, incoming, working=false;
const report=text=>{el('transfer-status').textContent=text;};
function choosePeople(names,existing=new Set()){
 selection.replaceChildren();
 names.forEach((name,i)=>{
  const row=document.createElement('label'),box=document.createElement('input');
  box.type='checkbox';box.value=i;box.disabled=existing.has(name.toLowerCase());
  box.checked=!box.disabled&&(mode==='review'||current.name===name||names.length===1);
  row.append(box,document.createTextNode(name+(box.disabled?' · Already here':'')));
  selection.append(row);
 });
}
function beginTransfer(action){
 if(busy||working)return;
 if(dirty){el('message').textContent='Save your changes before backing up or restoring profiles.';return;}
 mode=action;
 const exporting=action==='export';
 el('transfer-form').reset();
 selection.replaceChildren();
 report('');
 el('password-label').hidden=password.disabled=false;
 el('repeat-label').hidden=el('transfer-repeat').disabled=!exporting;
 el('transfer-title').textContent=exporting?'Backup Applicants':'Restore Applicants';
 el('transfer-info').textContent=exporting?
  'Choose profiles for your personal backup. It includes PDFs, contact details, links, Global Answers and individual answers. Use a unique password of at least 12 characters. Store it separately. Pilot cannot recover it.':
  'Use a .pilot backup you created on this laptop or another laptop you own. Enter your password to review the profiles. Existing profiles will be skipped.';
 submitTransfer.textContent=exporting?'Download encrypted backup':'Review backup';
 submitTransfer.hidden=false;
 el('transfer-cancel').textContent='Cancel';
 if(exporting){
  const names=[...el('list').children].map(b=>b.dataset.name);
  choosePeople(names);
  if(!names.length||!shared?.version){
   report('Confirm Global Answers and save at least one applicant before creating a backup.');
   submitTransfer.hidden=true;
  }
 }
 transfer.showModal();
}
el('export-profiles').onclick=()=>beginTransfer('export');
el('import-profiles').onclick=()=>{picker.value='';picker.click();};
picker.onchange=()=>{if(picker.files.length)beginTransfer('import');};
el('transfer-cancel').onclick=()=>transfer.close();
transfer.oncancel=e=>{if(working)e.preventDefault();};
transfer.onclose=()=>{
 incoming=null;picker.value='';selection.replaceChildren();el('transfer-form').reset();
};
el('transfer-form').onsubmit=async e=>{
 e.preventDefault();
 if(working)return;
 working=true;submitTransfer.disabled=el('transfer-cancel').disabled=true;selection.inert=true;
 try{
  const indices=[...selection.querySelectorAll('input:checked')].map(b=>Number(b.value));
  if(mode!=='import'&&!indices.length)throw Error(mode==='export'?'Choose at least one profile to back up.':'Choose at least one profile to restore.');
  if(mode==='export'){
   if(password.value!==el('transfer-repeat').value)throw Error('Passwords do not match.');
   const names=indices.map(i=>el('list').children[i].dataset.name);
   const data=await collectProfiles(call,names,shared,report);
   report('Encrypting…');
   const url=URL.createObjectURL(await pack(data,password.value));
   const a=document.createElement('a');a.href=url;a.download='Pilot-backup-'+new Date().toISOString().slice(0,10)+'.pilot';
   a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
   transfer.close();el('message').textContent='Encrypted backup download started for '+names.length+' profile(s). Keep your password separate from your backup.';
  }else if(mode==='import'){
   report('Opening backup…');
   incoming=await unpack(picker.files[0],password.value);
   await refresh();
   password.value='';el('password-label').hidden=password.disabled=true;
   mode='review';
   const existing=new Set([...el('list').children].map(b=>b.dataset.name.toLowerCase()));
   choosePeople(incoming.people.map(p=>p.fields.name),existing);
   el('transfer-info').textContent=shared.version?
    'Existing applicants and Global Answers stay unchanged. Different answers become individual overrides. Review each profile before using Auto.':
    'Review the Global Answers from your backup. Restoring will confirm them for this workspace.';
   report(shared.version?'':Object.entries(keys).map(([k,label])=>label+' — '+(incoming.values[k]||'Manual')).concat(Object.entries(incoming.extra).map(row=>row.join(' — '))).join('\n'));
   submitTransfer.textContent=shared.version?'Restore selected':'Confirm answers and restore';
   if(!selection.querySelector('input:checked')){submitTransfer.hidden=true;report('All applicants already exist on this laptop.');}
  }else{
   if(!shared.version){
    await call('global-save',{globalVersion:'',values:incoming.values,extra:Object.entries(incoming.extra)});
    await refresh();
   }
   const results=[];
   let first;
   for(const i of indices){
    const person=incoming.people[i], name=person.fields.name;
    report('Restoring '+name+'…');
    try{
     const saved=await call('profile-save',importRequest(person,incoming,shared));
     first??=saved.fields;
     results.push(name+(saved.applicant.readiness==='ready'?' · Restored':' · Needs setup'));
    }catch(error){results.push(name+' · '+error.message);}
   }
   submitTransfer.hidden=true;el('transfer-cancel').textContent='Done';
   selection.replaceChildren();el('transfer-title').textContent='Restore results';
   el('transfer-info').textContent='Check the résumé and confirmed answers in Single mode before using Auto.';
   report(results.join('\n'));
   await refresh();display(first||{});
  }
 }catch(error){report(error.message);}
 finally{working=false;submitTransfer.disabled=el('transfer-cancel').disabled=false;selection.inert=false;}
};
