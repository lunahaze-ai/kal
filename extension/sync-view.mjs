import {hostName,isNewerVersion} from './update.mjs';

const updates = {
  staged:'Downloaded · close Pilot panels and wait for idle',
  development:'Development build',
  checking:'Checking GitHub…',
  current:'No newer stable release',
  pending:'Check scheduled',
  retry:'Check failed · will retry',
  manual:'Installer required',
};

export function describeSync(report) {
  const {state,total,synced,globals,last} = report;
  const online = state==='connected';
  const messages = {
    'edge-blocked':'Cloudflare blocked the companion (1010). Update Pilot and retry.',
    'device-forbidden':'OfferPath refused the device request. Check the connection in Settings.',
    revoked:'Device access ended. Forget this PC and connect again.',
    conflict:'Refresh after reviewing the latest sheet or profile changes.',
    closed:'Sign in to OfferPath here, then choose Connect this PC to sync without a tab.',
    denied:'An admin account with a current password is required.',
    'signed-out':'Sign in to OfferPath as an admin.',
    server:'The Pilot API is unavailable. Check the OfferPath server version.',
    changed:'The workspace or profiles changed. Sync again.',
    offline:'Could not reach OfferPath. Check your connection and companion.',
  };
  const complete = online && total>0 && synced===total && globals==='Synced';
  const reached = online || ['denied','signed-out','changed','server'].includes(state);
  return {
    healthy:complete,
    summary:complete ? synced+'/'+total+' synced' : online ? (total ? 'Review sync' : 'Set up') :
      state==='signed-out' ? 'Sign in' : state==='denied' ? 'Admin required' : 'Unavailable',
    connection:online?'Connected':state==='closed'?'Tab closed':reached?'Site reachable':'Offline',
    admin:online || state==='server'?'Authenticated':state==='denied'?'Access denied':state==='signed-out'?'Signed out':'Unverified',
    count:online?synced+' of '+total+' synced':'—',
    global:online?globals:'—',
    time:online?(last?new Date(last).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'Never'):'—',
    guide:messages[state] || (!total?'Set up an applicant in OfferPath.':synced!==total?'Sync again or review the profile issues below.':
      globals!=='Synced'?'Save Global answers in OfferPath, then sync again.':''),
  };
}

export function createSyncView(element,request) {
  const panel = element('pilot-sync');
  const version = chrome.runtime.getManifest().version;
  element('sync-version').textContent = 'v'+version;
  const button = element('refresh-profiles');
  let active;
  const updateButton=element('update-now');
  let updateSequence=0;
  async function updateStatus(manual=false) {
    if(updateButton.disabled && updateButton.dataset.busy) return;
    const sequence=++updateSequence;
    if(manual) {
      updateButton.disabled=true;
      updateButton.dataset.busy='true';
      element('sync-update').textContent='Checking GitHub and downloading any update...';
    }
    const id = crypto.randomUUID();
    try {
      if(manual) {
        const token=crypto.randomUUID();
        const download=await chrome.runtime.sendNativeMessage(hostName,{operation:'update-fetch',manual:true,message_id:token});
        if(!download?.ok || download.message_id!==token) throw Error();
      }
      const reply = await chrome.runtime.sendNativeMessage(hostName,{operation:'extension-version',status:true,message_id:id});
      if(sequence!==updateSequence) return;
      if (!reply?.ok || reply.message_id!==id) throw Error();
      updateButton.disabled=['development','staged','checking'].includes(reply.update) ||
        isNewerVersion(reply.version,version);
      element('sync-update').textContent = isNewerVersion(version,reply.version)
        ? 'Companion v'+reply.version+' · update required'
        : isNewerVersion(reply.version,version)
        ? 'v'+reply.version+' installed · close panels to reload'
        : updates[reply.update] || 'Update status unavailable';
    } catch {
      if(sequence===updateSequence) {
        updateButton.disabled=false;
        element('sync-update').textContent = 'Companion unavailable. Try again.';
      }
    } finally {
      if(manual) delete updateButton.dataset.busy;
    }
  }
  updateButton.addEventListener('click',()=>updateStatus(true));
  function paint(report) {
    const info = describeSync(report);
    panel.dataset.state = info.healthy?'ok':'attention';
    for (const key of ['summary','connection','admin','count','global','time','guide']) {
      element('sync-'+key).textContent=info[key];
    }
    element('sync-guide').hidden=!info.guide;
  }
  async function read(refresh) {
    if (active) {
      if (!refresh || active.refresh) return active.task;
      await active.task.catch(()=>{});
      return read(true);
    }
    if (refresh) {
      button.disabled=true;
      button.textContent='Syncing…';
      element('sync-summary').textContent='Syncing…';
      panel.dataset.state='loading';
    }
    const task = request('pilot-dashboard',{refresh}).then(report=>{
      paint(report);
      if (report.state!=='connected') throw Error('app.offerpath.bid · '+describeSync(report).guide);
      return report.applicants;
    },error=>{paint({state:'offline'});throw error;}).finally(()=>{
      active=null;
      button.disabled=false;
      button.textContent='Sync now';
    });
    active={refresh,task};
    return task;
  }
  const action=element('device-action');
  const info=element('device-info');
  const label=element('device-label');
  let pairing,paired=false;
  async function manage(clicked=false) {
    if(!clicked && pairing) return;
    action.disabled=true;
    try {
      if(clicked && !pairing) {
        pairing=paired?{forget:true}:await request('pilot-device',{command:'inspect'});
        info.hidden=false;
        info.textContent=paired?'Stop shared sync for all browsers here. Revoke this device in OfferPath settings to invalidate the grant.':
          'Connect '+pairing.account+' for one year? All Pilot browsers on this Windows account can sync applicant data, sheets and verification status after sign-out. Use only on a trusted account.';
        action.textContent=paired?'Confirm forget':'Confirm connection';
        return;
      }
      const command=clicked?(pairing.forget?'forget':'connect'):'status';
      const result=await request('pilot-device',{command,expected:pairing?.scope});
      if(!['paired','unpaired'].includes(result.state)) throw Error('Check the Windows companion.');
      pairing=null;
      paired=result.state==='paired';
      label.textContent=paired?'This PC / '+result.workspace+' / '+result.id.slice(-6):'Browser session';
      action.textContent=paired?'Forget this PC':'Connect this PC';
      info.hidden=true;
      if(clicked) button.click();
    } catch(error) {
      pairing=null;
      info.hidden=false;
      info.textContent=error.message;
      action.textContent=paired?'Forget this PC':'Connect this PC';
    } finally {action.disabled=false;}
  }
  action.addEventListener('click',()=>manage(true));
  panel.addEventListener('toggle',()=>{
    if(panel.open) {updateStatus();manage();}
    else {pairing=null;info.hidden=true;}
  });
  if(panel.open) manage();
  element('show-sync').addEventListener('click',()=>{
    element('settings-dialog').close();
    panel.open=true;
    button.focus();
  });
  updateStatus();
  return {read,updateStatus,paint};
}
