import {directory, request} from './offerpath.mjs';
import {canonicalPostingUrl} from './form.mjs';

export const managedSheetApplicant = name => / · [0-9a-f]{16}$/.test(name || '');
export function createSheetBridge(native, syncQueue) {
  const running = new Map();
  const local = (applicant,command,extras={}) => native('scrape-sheets',{applicant,command,...extras});
  async function identity(name) {
    const a = (await directory()).find(a=>a.alias===name);
    if (!a) throw Error('Refresh the OfferPath applicant list.');
    return a;
  }
  async function api(a,action,extra={}) {
    const {data} = await request('sheets/'+a.id,{...extra,action,email:a.email,revision:a.revision},a.scope);
    return data;
  }
  async function transfer(name,command='list',data={}) {
    const a=await identity(name);
    const config=await api(a,command==='save'?'save':'list',command==='save'?{version:data.version,settings:data.settings}:{});
    let out=await local(name,'bind',{version:config.version,settings:config.settings,resume:command==='resume'});
    let sent=false;
    for (let i=0;i<4 && out.pending.length;i++) {
      const jobs=out.pending.map(job=>{
        const canonical=canonicalPostingUrl(job.canonical);
        return job.category==='one-page' && canonical && !canonicalPostingUrl(job.url)
          ? {...job,url:canonical} : job;
      });
      const versions=Object.fromEntries(jobs.map(job=>[job.operation,job.version]));
      const {results}=await api(a,'deliver',{jobs});
      out=await local(name,'ack',{results,versions});
      sent=true;
    }
    return {...(sent?await api(a,'list'):config),counts:out.counts,recent:out.recent};
  }
  function run(name, command='list', data={}) {
    if (!managedSheetApplicant(name)) return Promise.resolve(null);
    const prior=running.get(name);
    if (prior && command==='list') return prior;
    const task=(prior || Promise.resolve()).catch(()=>{}).then(()=>transfer(name,command,data))
      .finally(()=>{if (running.get(name)===task) running.delete(name);});
    running.set(name,task);
    return task;
  }
  async function retry() {
    const entries=await directory();
    for (const a of entries) {
      const {pending}=await local(a.alias,'pending').catch(()=>({pending:[]}));
      if (pending.length) await run(a.alias).catch(()=>{});
    }
  }
  function supported(jobs) {
    return jobs.flatMap(job=>{
      const canonical=canonicalPostingUrl(job.canonical || job.url);
      return canonical && job.url.length<=2048 ? [{...job,canonical,url:canonicalPostingUrl(job.url)===canonical?job.url:canonical}] : [];
    });
  }
  async function apply({windowId,applicant:name,command,params}) {
    const a=await identity(name);
    const key='pilotImport:'+a.scope+':'+a.key;
    const pending=(await chrome.storage.local.get(key))[key];
    if (command==='list') return {...await api(a,'list'),retry:Boolean(pending)};
    if (command==='preview') {
      const preview=await api(a,'preview',params);
      const jobs=supported(preview.jobs);
      const {counts,available}=await local(name,'check',{jobs});
      return {jobs:jobs.filter(j=>available.includes(j.id)).slice(0,100),total:preview.total,
        scanned:preview.jobs.length,counts:{...preview.counts,...counts,unsupported:preview.jobs.length-jobs.length}};
    }
    if (command!=='reserve' && command!=='retry') throw Error('Unknown sheet operation.');
    if (pending && command!=='retry') throw Error('Finish the previous queue import first.');
    const body=command==='retry'?pending:{...params,operation:crypto.randomUUID()};
    if (!body) throw Error('Refresh the available links.');
    await chrome.storage.local.set({[key]:body});
    let response;
    try { response=await api(a,'reserve',body); }
    catch(error) {
      if (error.state==='conflict') await chrome.storage.local.remove(key);
      throw error;
    }
    const jobs=supported(response.jobs);
    if (jobs.length!==response.jobs.length) throw Error('Unsupported application link. Check your sheet.');
    const result=await local(name,'import',{jobs});
    await chrome.storage.local.remove(key);
    await syncQueue(windowId,name);
    return {added:result.available.length,skipped:jobs.length-result.available.length};
  }
  const importing=new Set();
  async function guardedApply(message) {
    const name=message.applicant;
    if (!['reserve','retry'].includes(message.command)) return apply(message);
    if (importing.has(name)) throw Error('An import is already running for this applicant.');
    importing.add(name);
    try { return await apply(message); }
    finally { importing.delete(name); }
  }
  return {run,retry,apply:guardedApply};
}
