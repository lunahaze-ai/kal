const origin = 'https://app.offerpath.bid';
const signIn = 'Open app.offerpath.bid in this profile and sign in as an admin.';

async function request(path, body, expected) {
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
      const {role, workspace_id, user_id, must_change_password} = await session.json();
      const scope = JSON.stringify([workspace_id,user_id]);
      if (!role) return {state:'signed-out'};
      if (role !== 'admin' || !workspace_id || !user_id || must_change_password) return {state:'denied'};
      if (expected && expected !== scope) return {state:'changed'};
      const headers = {'X-OfferPath-Workspace':workspace_id,'Content-Type':'application/json'};
      const response = await fetch('/api/pilot/'+path, {...options, headers,
        ...(body ? {method:'POST',body:JSON.stringify(body)} : {})});
      if (!response.ok) return {state:response.status===401?'signed-out':response.status===403?'denied':'server'};
      return {scope, workspace_id, data:await response.json()};
    },
  }).catch(() => []);
  if (!frame?.result || frame.result.state) throw Object.assign(Error(signIn),{state:frame?.result?.state || 'offline'});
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
        const {data} = await request('profiles/'+a.id,null,a.scope);
        if (data.revision !== a.revision || data.defaults.version !== a.version) throw Error('Refresh Pilot profiles.');
        result = await native('pilot-sync',{...args,profile:data});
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

export async function receipt(job, result) {
  if (result !== true && result !== 'blocked:challenge') return;
  const key = 'pilotWait:'+job.id;
  const saved = (await chrome.storage.session.get(key))[key];
  if (result === true) {
    if (saved) await request('waits',{attempt:saved.attempt,done:true},saved.scope);
    await chrome.storage.session.remove([key,'pilotRun:'+job.id+':'+(job.startedAt ?? 0)]);
    return;
  }
  if (saved || !job.tabId) return;
  const [frame] = await chrome.scripting.executeScript({target:{tabId:job.tabId},func:()=>
    Array.from(document.querySelectorAll('input[autocomplete="one-time-code"],input[name="verification_code"],input[name="security_code"],input[id*="verification-code"],input[id*="security-code"]'))
      .some(el=>el.getClientRects().length>0) && !document.querySelector('input[type=password]')});
  if (!frame?.result) return;
  const a = await authorize(job);
  const attempt = await hash([a.scope,job.id,job.startedAt],36);
  const employer = String(job.company || job.preview?.observation?.posting?.company || '').trim().slice(0,120);
  await request('waits',{attempt,account:a.id,revision:a.revision,employer},a.scope);
  await chrome.storage.session.set({[key]:{attempt,scope:a.scope}});
}
