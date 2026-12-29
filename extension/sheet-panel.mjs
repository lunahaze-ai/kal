import {detachedWindowId} from './panel-window.mjs';
import {managedSheetApplicant} from './sheet-bridge.mjs';

const root=document.querySelector('#sheet-panel');
const scrape=document.querySelector('#scrape-applicant');
const selector=scrape || document.querySelector('#applicant');
const categories={'one-page':'One-page',complex:'Other / Complex'};
const node=(tag,text='',parent=root)=>{
  const el=document.createElement(tag);
  el.textContent=text;
  parent.append(el);
  return el;
};
const summary=node('summary');
const status=node('p');
status.setAttribute('role','status');
const content=node('section');
const progress=document.getElementById('distribution-progress');
const local=document.getElementById('local-results');
const backlog=document.getElementById('distribution-backlog');
let current;
function mount(applicant) {
  const session=current={applicant};
  root.hidden=!managedSheetApplicant(applicant);
  content.replaceChildren();
  status.textContent='';
  if(progress) {
    progress.hidden=true;
    local.open=false;
  }
  summary.textContent=scrape?'OfferPath sheets':'Import from OfferPath sheets';
  if(root.hidden) return;
  const alive=()=>current===session && selector.value===applicant;
  const button=(title,fn,parent=content)=>{
    const b=node('button',title,parent);
    b.type='button';
    b.onclick=fn;
    return b;
  };
  function check(parent,label,value,checked) {
    const line=node('label','',parent);
    const input=node('input','',line);
    input.type='checkbox';
    input.value=value;
    input.checked=checked;
    if(label) node('span',label,line);
    return input;
  }
  const values=group=>Array.from(group.querySelectorAll('input:checked'),i=>Number(i.value));
  async function call(command,params={},silent=false) {
    if(!alive() || session.busy) return;
    session.busy=true;
    if(!silent) {
      content.inert=true;
      status.textContent=command==='reserve'?'Adding selected jobs…':'Checking OfferPath…';
    }
    try {
      const windowId=detachedWindowId() ?? (await chrome.windows.getCurrent()).id;
      const reply=await chrome.runtime.sendMessage({action:scrape?'scrape-sheets':'pilot-sheets',windowId,applicant,command,params});
      if(!reply?.ok) throw Error(reply?.error || 'OfferPath unavailable.');
      if(alive()) {
        if(!silent || session.offline) status.textContent='';
        session.offline=false;
        return reply.result;
      }
    } catch(e) {
      if(alive()) {
        session.offline=silent;
        if(progress && !progress.hidden) {
          const indicator=document.getElementById('distribution-state');
          indicator.textContent='Sync unavailable';
          indicator.dataset.tone='warning';
          backlog.textContent='Showing last known totals.';
        }
        status.textContent=e.message+(scrape?' Saved links stay local until sync succeeds.':'');
        if(!content.childElementCount || ['reserve','retry'].includes(command)) {
          content.replaceChildren();
          button('Refresh',()=>load());
        }
      }
    } finally {
      session.busy=false;
      if(alive()) content.inert=false;
      if(session.next) {
        const next=session.next;
        session.next=null;
        setTimeout(next,0);
      }
    }
  }
  async function load(command='list',params={},silent=false) {
    if(session.busy) {
      if(!silent && session.polling) session.next=()=>load(command,params);
      return;
    }
    session.polling=silent;
    const data=await call(command,params,silent);
    if(!data) {
      if(!silent && alive()) session.stamp=null;
      return;
    }
    const {tabs,settings,version,today,recipients=[]}=data;
    const also=settings.also || [];
    const others=recipients.filter(r=>also.includes(r.key) && r.categories.length);
    const label=t=>t.bidder+' · '+t.title;
    if(scrape) {
      summary.textContent='OfferPath sheets · '+(settings.enabled?(others.length?('Also for '+others.map(r=>r.name).join(', ')):'On'):'Local only');
      const recent=new Map((data.recent || []).map(r=>[r.sourceId,r]));
      for (const input of document.querySelectorAll('.scrape-job input[data-job-id]')) {
        const row=recent.get(input.dataset.jobId);
        const meta=input.closest('li').querySelector('.job-meta');
        meta?.querySelector('.sheet-result')?.remove();
        if (row && meta) {
          const tab=tabs.find(t=>t.id===row.tab);
          node('span',' · '+(tab?label(tab):row.status.replaceAll('_',' ')),meta).className='sheet-result';
        }
      }
      const sum=sent=>data.stats.reduce((n,r)=>n+((r.status==='distributed')===sent?r.total:0),0);
      if(progress) {
        progress.hidden=!settings.enabled;
        const lines=[sum(true)+' sent',sum(false)+' filtered'];
        document.getElementById('distribution-today').textContent='Today in Chicago \u00b7 '+lines.join(' \u00b7 ');
        const waiting=['pending','paused','review'].filter(k=>data.counts[k])
          .map(k=>data.counts[k]+' '+(k==='review'?'need review':k));
        const indicator=document.getElementById('distribution-state');
        const blocked=data.counts.review || data.counts.paused || others.length!==also.length;
        const pending=data.counts.pending;
        const total=Object.values(data.counts).reduce((a,b)=>a+b,0);
        const remaining=['pending','review','paused'].reduce((n,k)=>n+(data.counts[k]||0),0);
        indicator.textContent=blocked?'Needs review':pending?
          Math.floor(100*(total-remaining)/total)+'% processed':total?'Synced':'Ready';
        indicator.title='Processing includes sent and filtered links for this applicant on this PC.';
        indicator.dataset.tone=blocked?'warning':pending?'active':total?'done':'';
        const localOnly=Object.keys(categories).filter(k=>!settings[k].length);
        if(localOnly.length) waiting.push(categories[localOnly[0]]+' stays local');
        const text=waiting.join(' \u00b7 ');
        if(backlog.textContent!==text) backlog.textContent=text;
      }
      if(session.totals) session.totals.forEach(({k,id,count})=>{
        count.textContent=data.stats.find(r=>r.tab===id&&r.category===k&&r.status==='distributed')?.total||0;
      });
      const stamp=JSON.stringify([version,tabs,recipients,!!data.counts.paused]);
      if(silent && (session.dirty || session.stamp===stamp)) return;
      session.stamp=stamp;
    }
    session.dirty=false;
    content.replaceChildren();
    if(!scrape && data.retry) {
      node('p','An import was interrupted. Resume it before selecting more jobs.',content);
      button('Resume import',()=>submit('retry'));
      return;
    }
    if(!tabs.length) node('p','No active bidder sheets for this applicant.',content);
    function choices(title,selected) {
      const group=node('fieldset','',content);
      node('legend',title,group);
      for(const t of tabs) check(group,label(t),t.id,selected.includes(t.id));
      if(selected.some(id=>!tabs.some(t=>t.id===id))) node('small','An assignment expired. Save to remove it.',group);
      return group;
    }
    if(scrape) {
      const enabled=check(content,'Distribute new links','on',settings.enabled);
      const setup=node('div','',content);
      const matrix=node('div','',setup);
      matrix.className='sheet-grid';
      for(const title of ['Bidder sheet','One-page','Complex']) node('small',title,matrix);
      session.totals=[];
      for(const t of tabs) {
        const name=node('span',t.bidder,matrix);
        node('small',t.title,name);
        for(const k of Object.keys(categories)) {
          const input=check(matrix,'',t.id,settings[k].includes(t.id));
          input.setAttribute('aria-label',label(t)+' '+categories[k]);
          const count=node('small',data.stats.find(r=>r.tab===t.id&&r.category===k&&r.status==='distributed')?.total||0,input.parentElement);
          session.totals.push({k,id:t.id,input,count});
        }
      }
      node('small','Accepted links split evenly. Empty categories stay local.',setup);
      const extras=[];
      if(recipients.length) {
        const box=node('fieldset','',setup);
        node('legend','Also collect for',box);
        node('small','Each applicant uses their own filters and sheets for shared categories.',box);
        for(const r of recipients) {
          const input=check(box,r.name,r.key,others.includes(r));
          node('small',r.email+' \u00b7 '+(r.categories.map(k=>categories[k]).join(' + ')||'Set up sheets first'),input.nextElementSibling);
          input.disabled=!r.categories.length;
          extras.push(input);
        }
      }
      const expired=others.length!==also.length || Object.keys(categories).some(k=>settings[k].some(id=>!tabs.some(t=>t.id===id)));
      if(expired) node('small','Save to remove unavailable destinations.',content);
      function draft(){
        const result={enabled:enabled.checked,also:extras.filter(i=>i.checked).map(i=>i.value)};
        for(const k of Object.keys(categories)) result[k]=session.totals.filter(t=>t.k===k&&t.input.checked).map(t=>t.id);
        return result;
      }
      const save=button('Save changes',()=>load('save',{version,settings:draft()}));
      save.className='sheet-action';
      const reset=button('Refresh',()=>load());
      const resume=data.counts.paused && settings.enabled?button('Send paused links',()=>load('resume')):null;
      const original=JSON.stringify(draft());
      function update(){
        setup.hidden=!enabled.checked;
        session.dirty=expired || JSON.stringify(draft())!==original;
        const empty=enabled.checked&&!session.totals.some(t=>t.input.checked);
        save.hidden=!session.dirty;
        save.disabled=empty;
        reset.textContent=session.dirty?'Discard changes':'Refresh';
        if(resume) resume.disabled=session.dirty;
        if(command!=='save'||session.dirty) status.textContent=empty?'Choose a sheet for at least one category.':'';
      }
      content.onchange=update;
      update();
      if(command==='save') status.textContent='Changes saved.';
      return;
    }
    async function submit(command,params) {
      const result=await call(command,params);
      if(!result) return;
      content.replaceChildren();
      status.textContent=result.added+' added to queue · '+result.skipped+' skipped';
      button('Import more',()=>load());
    }
    const day=node('input','',node('label','Chicago date',content));
    day.type='date';
    day.value=today;
    const category=node('select','',node('label','Category',content));
    for(const [key,title] of Object.entries(categories)) node('option',title,category).value=key;
    let group=choices('Source sheets',settings[category.value]);
    const controls=node('div','',content);
    const results=node('div','',content);
    category.onchange=()=>{
      group.remove();
      group=choices('Source sheets',settings[category.value]);
      controls.before(group);
    };
    content.onchange=e=>{if(!results.contains(e.target)) results.replaceChildren();};
    button('Preview links',()=>preview(0),controls).className='sheet-action';
    button('Refresh',()=>load(),controls);
    async function preview(offset) {
      const base={day:day.value,category:category.value,tabs:values(group)};
      if(!base.tabs.length || !base.day) {status.textContent='Choose a date and at least one sheet.';return;}
      results.replaceChildren();
      const res=await call('preview',{...base,offset});
      if(!res) return;
      node('p',res.jobs.length+' eligible on this page · '+res.total+' sheet candidates',results);
      node('small',Object.entries(res.counts).filter(([,n])=>n).map(([key,n])=>n+' '+key).join(' · '),results);
      if(offset) button('Previous',()=>preview(offset-100),results);
      if(offset+res.scanned<res.total) button('Next',()=>preview(offset+100),results);
      if(!res.jobs.length) return;
      const list=node('fieldset','',results);
      const all=check(list,'Select all on page','',true);
      const rows=res.jobs.map(j=>{
        const input=check(list,j.title||j.company||'Job posting',j.id,true);
        node('small',[j.company,new URL(j.url).hostname].filter(Boolean).join(' \u00b7 '),input.nextElementSibling);
        input.parentElement.title=j.url;
        return [j,input];
      });
      const add=button('Add selected to queue',()=>{
        const selected=Object.fromEntries(rows.filter(([,i])=>i.checked).map(([j])=>[j.id,j.token]));
        if(Object.keys(selected).length) submit('reserve',{...base,selected});
      },results);
      add.className='sheet-action';
      function selection(){
        const n=rows.filter(([,input])=>input.checked).length;
        all.checked=n===rows.length;
        all.indeterminate=n>0 && n<rows.length;
        add.disabled=!n;
        add.textContent='Add '+n+(n===1?' job':' jobs')+' to queue';
      }
      all.onchange=()=>rows.forEach(([,input])=>input.checked=all.checked);
      list.onchange=selection;
      selection();
    }
  }
  session.refresh=()=>load('list',{},true);
  load();
}
function watch() {
  if(current?.applicant!==selector.value) mount(selector.value);
}
selector.addEventListener('change',watch);
watch();
setInterval(watch,750);
if(scrape) setInterval(()=>current?.refresh?.(),12000);
