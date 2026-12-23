import {isCafe, preferences, publicBoardReader} from './hiringcafe.mjs';

export const retryAlarm = 'offerpath-cafe-backlog';
const statusKey = 'offerPathCafeRetryProgress';
const minute = 60000;
const identity = ({applicant, scope, origin}) => JSON.stringify([applicant,scope,origin]);

// A persistent alarm and a single in-flight batch per browser. SQLite reserves one
// link at a time across profiles. A worker crash leaves at most one reservation to expire.
export function createRetryScheduler({alarms, storage, config, tabs, request, binding, resolve, process, cancel}) {
  let running;
  let controller;
  let currentTab;
  const progress = async () => (await storage.get(statusKey))[statusKey] || {};
  async function status(applicant, scope) {
    return Object.values(await progress()).filter(row => row.applicant === applicant && row.scope === scope)
      .sort((a,b) => b.updated - a.updated)[0];
  }
  async function save(row, label, nextAt = null) {
    Object.assign(row,{status:label,nextAt,updated:Date.now()});
    await storage.set({[statusKey]:{...await progress(),[identity(row)]:row}});
  }
  async function stop(clearStatus = true) {
    controller?.abort();
    if (currentTab) await cancel(currentTab);
    await running?.catch(()=>{});
    await alarms.clear(retryAlarm);
    if (clearStatus) await storage.remove(statusKey);
  }
  async function batch() {
    const settings = await config();
    if (!settings.enabled || settings.prefs.retrySaved === false) return;
    const available = (await tabs()).filter(tab => isCafe(tab.url) && tab.status === 'complete' && !tab.discarded && !tab.incognito);
    if (!available.length) return;
    const {backlogs} = await request({discovery:{action:'backlogs'}});
    const saved = await progress();
    let next = Infinity;
    for (const item of backlogs) {
      const candidates = available.filter(t => new URL(t.url).origin === item.origin);
      const tab = candidates.find(t => t.active) || candidates[0];
      if (!tab || controller.signal.aborted) continue;
      const row = {attempts:0,resolved:0,added:0,...saved[identity(item)],...item};
      const {applicant, scope, origin} = item;
      const discovery = data => request({applicant,scope,discovery:{origin,...data}});
      if (row.dueAt > Date.now()) {
        await save(row,'Waiting for eligible links',row.dueAt);
        next = Math.min(next,row.dueAt,Date.now()+minute);
        continue;
      }
      try {
        if (await binding(applicant) !== scope) continue;
      } catch {
        await save(row,'Workspace unavailable',Date.now()+minute);
        next = Math.min(next,Date.now()+minute);
        continue;
      }
      currentTab = tab.id;
      const worker = {controller,read:publicBoardReader()};
      const run = {applicant,scope,windowId:tab.windowId,prefs:preferences(settings.prefs)};
      let delay = minute;
      try {
        for (let i=0; i<5 && !controller.signal.aborted; i++) {
          const claim = await discovery({retry:true,single:true,rendered:true,outbound:true});
          if (claim.retryAt) {
            delay = Math.max(minute,claim.retryAt-Date.now());
            await save(row,'Access cooldown',claim.retryAt);
            break;
          }
          const link = claim.due?.[0];
          if (!link) {
            await save(row,'Waiting for eligible links',Date.now()+minute);
            break;
          }
          controller.signal.throwIfAborted();
          row.attempts++;
          await save(row,'Retrying saved links');
          controller.signal.throwIfAborted();
          const reply = await resolve(tab,link,controller.signal);
          controller.signal.throwIfAborted();
          if (reply.blocked) {
            const block = await discovery({blocked:reply.blocked,retryAfter:reply.retryAfter || 0});
            await discovery({updates:[{link,reason:'restricted'}]});
            delay = Math.max(minute,block.retryAt-Date.now());
            await save(row,reply.blocked === 'challenge' ? 'Site verification required' : 'Access cooldown',block.retryAt);
            break;
          }
          const result = reply.target ? await process(run,worker,link,reply.target) : null;
          controller.signal.throwIfAborted();
          if (result?.recovered) {
            row.resolved++;
            row.remaining--;
            if (result.status === 'added') row.added++;
          } else {
            const reason = reply.reason || (reply.unavailable ? 'unavailable' : result?.unsupported ? 'no_link' : 'unavailable');
            const employerUrl = reply.employerUrl || (reply.target ? new URL(reply.target).origin + new URL(reply.target).pathname : null);
            await discovery({updates:[{link,reason:reason === 'no_link' ? 'button_missing' : reason,employerUrl}]});
          }
          await save(row,row.remaining ? 'Background retries' : 'Retries complete',row.remaining ? Date.now()+minute : null);
          if (!row.remaining) break;
        }
      } catch {
        if (!controller.signal.aborted) await save(row,'Retry interrupted',Date.now()+minute);
      } finally { currentTab = null; }
      if (row.remaining) next = Math.min(next,Date.now()+delay);
    }
    if (!controller.signal.aborted && Number.isFinite(next)) await alarms.create(retryAlarm,{when:next});
  }
  function tick() {
    if (!running) {
      controller = new AbortController();
      running = batch().finally(()=>{running=null;});
    }
    return running;
  }
  async function ensure() {
    const alarm = await alarms.get(retryAlarm);
    if (!alarm || alarm.scheduledTime <= Date.now()) await tick();
  }
  return {tick,ensure,stop,status};
}
