import {canonicalPostingUrl} from './form.mjs';
const origin = 'https://app.offerpath.bid';
const signIn = 'Open app.offerpath.bid in this profile and sign in as an admin.';

let companion;
export function useCompanion(native) { companion=native; }

function failure(state) {
  const messages={
    'edge-blocked':'Cloudflare blocked the companion (1010). Update Pilot and retry.',
    'device-forbidden':'The server refused device access. Check Connected devices in OfferPath.',
    'pair-origin':'Open https://app.offerpath.bid directly and retry pairing.',
    'pair-denied':'OfferPath refused the pairing request. Refresh the admin tab and retry.',
    revoked:'Device access expired or was revoked. Forget this PC and reconnect in OfferPath sync.',
    denied:'An OfferPath admin account is required.',
    changed:'Workspace changed. Review the connected account.',
    conflict:'Sheet or profile changed. Reload and try again.',
    server:'OfferPath could not complete the request. Check the server version.',
    offline:'Cannot verify admin access. Check the companion and OfferPath connection.',
    oversize:'The sync response is too large. Reduce the batch size.',
  };
  return Object.assign(Error(messages[state] || signIn),{state});
}

export async function device(command,expected) {
  if (command==='status' || command==='forget') return companion('pilot-device',{command});
  if (command==='inspect') {
    const {scope,account}=await browserRequest('directory');
    return {scope,account};
  }
  if (command!=='connect' || !expected) throw failure('changed');
  const pending=await companion('pilot-device',{command:'start'});
  if(pending.state!=='pending') throw failure(pending.state==='paired'?'changed':pending.state);
  const {data}=await browserRequest('devices',{action:'pair',confirm:true,digest:pending.digest,name:pending.name},expected);
  if(JSON.stringify([data.workspace,data.user])!==expected) throw failure('changed');
  const result=await companion('pilot-device',{command:'finish',digest:pending.digest,
    workspace:data.workspace,user:data.user,id:data.id});
  if(result.state!=='paired') throw failure(result.state);
  return result;
}

export async function request(path,body,expected,profile={}) {
  if(companion) {
    const result=await companion('pilot-device',{command:'fetch',path,body,expected,...profile});
    if(result.state==='connected') return {...result,device:true};
    if(result.state!=='unpaired') throw failure(result.state);
  }
  return browserRequest(path,body,expected);
}

async function browserRequest(path, body, expected) {
  const tab = (await chrome.tabs.query({url: origin+'/*'})).find(t => !t.discarded);
  if (!tab) throw Object.assign(Error(signIn),{state:'closed'});
  const [frame] = await chrome.scripting.executeScript({
    target: {tabId: tab.id},
    args: [path, body ?? null, expected ?? null],
    func: async (path, body, expected) => {
      if (location.origin !== 'https://app.offerpath.bid') return null;
      const options = {credentials:'same-origin', cache:'no-store', redirect:'error'};
      options.signal = AbortSignal.timeout(15000);
      const session = await fetch('/api/auth/session', options);
      if (!session.ok) return {state:session.status===401?'signed-out':'offline'};
      const {role, workspace_id, user_id, must_change_password,username,workspace_name} = await session.json();
      const scope = JSON.stringify([workspace_id,user_id]);
      if (!role) return {state:'signed-out'};
      if (role !== 'admin' || !workspace_id || !user_id || must_change_password) return {state:'denied'};
      if (expected && expected !== scope) return {state:'changed'};
      const headers = {'X-OfferPath-Workspace':workspace_id,'Content-Type':'application/json'};
      const response = await fetch('/api/pilot/'+path, {...options, headers,
        ...(body ? {method:'POST',body:JSON.stringify(body)} : {})});
      if (response.status===403 && path==='devices') {
        const text=await response.text();
        return {state:text.includes('error code: 1010')?'edge-blocked':
          /origin/i.test(text)?'pair-origin':'pair-denied'};
      }
      if (!response.ok) return {state:response.status===401?'signed-out':response.status===403?'denied':[409,422].includes(response.status)?'conflict':'server'};
      return {scope, workspace_id, account:[username,workspace_name||workspace_id].join(' / '),data:await response.json()};
    },
  }).catch(() => []);
  if (frame?.result?.state==='conflict') throw Object.assign(Error('Sheet or profile changed. Reload and try again.'),{state:'conflict'});
  if (!frame?.result || frame.result.state) throw failure(frame?.result?.state || 'offline');
  return frame.result;
}

async function hash(parts, length) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(bytes), x=>x.toString(16).padStart(2,'0')).join('').slice(0,length);
}

export async function directory(response) {
  const {data,scope,workspace_id} = response ?? await request('directory');
  return Promise.all(data.accounts.filter(a=>a.revision).map(async a=>{
    const key = await hash([workspace_id,a.id,a.email,a.generation],16);
    const revision = await hash(['profile-v2',a.revision,data.defaults.version],20);
    return {...a, scope, key, version:data.defaults.version, stamp:revision, alias:a.fields.name+' · '+key};
  }));
}

export async function sync(native, entries) {
  const applicants = [];
  for (const a of entries ?? await directory()) {
    const binding = 'pilot:'+a.alias;
    const display = a.fields.name+' · '+a.email;
    try {
      const args = {name:a.fields.name,key:a.key,revision:a.stamp};
      let result = await native('pilot-sync',args);
      if (result.missing) {
        const {data,device} = await request('profiles/'+a.id,null,a.scope,{args,revision:a.revision,version:a.version});
        if(device) result=data;
        else {
          if (data.revision !== a.revision || data.defaults.version !== a.version) throw Error('Refresh Pilot profiles.');
          result = await native('pilot-sync',{...args,profile:data});
        }
      }
      if (result.applicant.name !== a.alias) throw Error('Profile mismatch.');
      if (result.applicant.readiness === 'needs_setup') throw Error('Check the profile and PDF in OfferPath.');
      await chrome.storage.session.set({[binding]:[a.scope,a.stamp]});
      applicants.push({...result.applicant,display});
    } catch (error) {
      await chrome.storage.session.remove(binding);
      if (error.state) throw error;
      applicants.push({name:a.alias,display,readiness:'needs_setup',setup_issues:[error.message]});
    }
  }
  return applicants;
}

// Store only a timestamp per admin/workspace. Readiness always comes from live revisions.
export async function dashboard(native, refresh = false) {
  try {
    const response = await request('directory');
    const entries = await directory(response);
    const key = 'pilotLastSync:'+await hash([response.scope],32);
    const applicants = refresh ? await sync(native,entries) : undefined;
    const bindings = await chrome.storage.session.get(entries.map(a=>'pilot:'+a.alias));
    let synced = 0;
    for (const a of entries) {
      const binding = bindings['pilot:'+a.alias];
      if (binding?.[0] !== a.scope || binding?.[1] !== a.stamp) continue;
      const current = await native('pilot-current',{key:a.key,revision:a.stamp,name:a.fields.name}).catch(()=>null);
      if (current?.current) synced++;
    }
    if (refresh) {
      const latest = await request('directory',null,response.scope);
      if (JSON.stringify(latest.data)!==JSON.stringify(response.data)) return {state:'changed'};
    }
    const total = entries.length;
    const saved = Boolean(response.data.defaults.version?.replace(/^shared-only-/, ''));
    const complete = total>0 && synced===total;
    if (refresh && complete) await chrome.storage.local.set({[key]:Date.now()});
    return {state:'connected',synced,total,applicants,
      globals:!saved?'Not configured':!total?'No applicants':complete?'Synced':'Pending',
      last:(await chrome.storage.local.get(key))[key] || null};
  } catch (error) {
    return {state:error.state || 'offline'};
  }
}

export async function authorize(job, native) {
  const a = (await directory()).find(a=>a.alias===job.applicant);
  const key = 'pilot:'+job.applicant;
  const attempt = 'pilotRun:'+job.id+':'+(job.startedAt ?? 0);
  const stored = await chrome.storage.session.get([key,attempt]);
  if (!a || stored[key]?.[0] !== a.scope || stored[key]?.[1] !== a.stamp ||
      stored[attempt] && stored[attempt] !== a.stamp) {
    throw Error('Profile changed or unavailable. Refresh Pilot and prepare a new application.');
  }
  if (native) {
    const result = await native('pilot-current',{key:a.key,revision:a.stamp,name:a.fields.name});
    if (result.current !== true) throw Error('Profile changed on this laptop. Refresh Pilot.');
  }
  await chrome.storage.session.set({[attempt]:a.stamp});
  return a;
}

// Inspect only the displayed destination and posting. Never read code inputs.
export function verificationPrompt() {
  const text = (document.body?.innerText || '').replace(/\s+/g,' ');
  const recipients = [...text.matchAll(/\b(?:verification|security) code (?:was |has been )?sent to\s+([^\s@]+@[a-z0-9.-]+\.[a-z]{2,})(?=[.,\s]|$)/gi)];
  const controls = document.querySelectorAll('input[autocomplete="one-time-code"],input[name="verification_code" i],input[name="security_code" i],input[id*="verification-code" i],input[id*="security-code" i],input[maxlength="1"]');
  if (document.querySelector('input[type=password]') || !Array.from(controls).some(el=>el.getClientRects().length>0)) return null;
  if (!/(?:verification|security) code/i.test(text)) return null;
  return {recipient:recipients.length === 1 ? recipients[0][1] : '', url:location.href};
}

async function promptFor(job) {
  const [frame] = await chrome.scripting.executeScript({target:{tabId:job.tabId},func:verificationPrompt});
  if (!frame?.result) return null;
  const canonical = canonicalPostingUrl(job.canonical || job.url);
  const page = new URL(frame.result.url);
  const valid = canonical && canonicalPostingUrl(page.href) === canonical;
  return {canonical:valid ? canonical : null,recipient:frame.result.recipient?.toLowerCase()};
}

const waitKey = job => 'pilotWait:'+job.id+':'+(job.startedAt ?? 0);
const inFlight = new Map();
export function receipt(job, result) {
  if (result !== true && result !== 'blocked:challenge') return Promise.resolve();
  const key = waitKey(job);
  // Order registration and completion per attempt without serializing parallel jobs.
  const task = (inFlight.get(key) || Promise.resolve()).catch(()=>{}).then(()=>updateWait(job,result,key));
  inFlight.set(key,task);
  return task.finally(()=>{ if (inFlight.get(key)===task) inFlight.delete(key); });
}

async function updateWait(job,result,key) {
  const saved = (await chrome.storage.session.get(key))[key];
  const close = async () => {
    if (saved?.attempt) await request('waits',{attempt:saved.attempt,done:true},saved.scope);
  };
  if (result === true) {
    try { await close(); }
    finally { await chrome.storage.session.remove([key,'pilotRun:'+job.id+':'+(job.startedAt ?? 0)]); }
    return;
  }
  if (!job.tabId) return;
  const prompt = await promptFor(job);
  if (!prompt) return;
  if (saved?.attempt && saved.tabId===job.tabId && saved.alias===job.applicant &&
      prompt.canonical && saved.canonical===prompt.canonical && saved.email.toLowerCase()===prompt.recipient) return;
  const a = await authorize(job);
  const binding = {account:a.id,scope:a.scope,tabId:job.tabId,alias:job.applicant,email:a.email};
  if (!prompt.canonical || prompt.recipient !== a.email.toLowerCase()) {
    await chrome.storage.session.set({[key]:{...binding,status:'review'}});
    await close();
    return;
  }
  const link = new URL(prompt.canonical);
  const provider = link.hostname.endsWith('.greenhouse.io') ? 'greenhouse'
    : link.hostname==='jobs.ashbyhq.com' ? 'ashby' : 'lever';
  const posting = link.pathname.replace(/\/(apply|application)\/?$/,'').split('/').pop();
  const attempt = await hash([a.scope,a.key,a.stamp,job.id,job.startedAt,job.tabId,prompt.canonical],36);
  const source = job.preview?.posting || job.preview?.observation?.posting || {};
  const employer = String(source.employer || source.company || job.preview?.job?.employer || job.company || '').trim().slice(0,120);
  const title = String(source.role || source.title || job.preview?.job?.role || job.title || '').trim().slice(0,200);
  if (!employer) {
    await chrome.storage.session.set({[key]:{...binding,status:'review'}});
    return;
  }
  await request('waits',{attempt,account:a.id,revision:a.revision,employer,title,provider,posting},a.scope);
  await chrome.storage.session.set({[key]:{...binding,attempt,canonical:prompt.canonical}});
}

export async function verificationStatuses(jobs) {
  const active = jobs.filter(j=>j.tabId!=null && ['attention','filled','uncertain','submitting','manual-submitting'].includes(j.status));
  if (!active.length) return [];
  const stored = await chrome.storage.session.get(active.map(waitKey));
  const waiting = active.map(job=>[job,stored[waitKey(job)]]).filter(([j,s])=>s && s.tabId===j.tabId && s.alias===j.applicant);
  if (!waiting.length) return [];
  const response = await request('waits');
  if (!Array.isArray(response.data)) return [];
  const results = await Promise.all(waiting.map(async ([job,s])=>{
    if (s.scope!==response.scope) return [];
    const row = response.data.find(r=>s.attempt && r.attempt===s.attempt && r.email===s.email && r.account===s.account);
    const prompt = await promptFor(job).catch(()=>null);
    if (!prompt) return [];
    const ready = row?.ready && Number.isSafeInteger(row.messageId) && prompt.canonical &&
      prompt.canonical===s.canonical && prompt.recipient===s.email.toLowerCase();
    return [{id:job.id,startedAt:job.startedAt,tabId:job.tabId,email:s.email,
      status:ready?'ready':row?.status==='waiting'?'waiting':'review',
      url:ready?origin+'/api/pilot/waits/'+s.attempt+'/message/'+row.messageId:null}];
  }));
  return results.flat();
}
