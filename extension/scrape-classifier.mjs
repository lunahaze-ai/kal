import {canonicalPostingUrl, greenhouseEmbedUrl, readForm} from './form.mjs';
import {inspectEmbeddedApplication, securePostingPage} from './embedded-application.mjs';
import {closeInspectionTab, trackInspectionTab} from './inspection-tabs.mjs';

const wait = delay => new Promise(resolve => setTimeout(resolve, delay));
const hostedDomains = new Set(['job-boards.greenhouse.io', 'boards.greenhouse.io', 'jobs.ashbyhq.com', 'jobs.lever.co', 'jobs.eu.lever.co']);
const isExpectedHostedPosting = (url, canonical) => canonicalPostingUrl(url) === canonical
  && hostedDomains.has(new URL(url).hostname);

// Injected into the top document. Keep this probe read-only and self-contained.
function inspectApplicationLayout() {
  const url = new URL(location.href);
  const ashby = url.hostname === 'jobs.ashbyhq.com';
  const lever = ['jobs.lever.co', 'jobs.eu.lever.co'].includes(url.hostname);
  const visible = element => element?.getClientRects().length && getComputedStyle(element).visibility === 'visible'
    && !element.closest('[hidden], [inert], [aria-hidden="true"]');
  const label = node => (node.innerText || node.getAttribute('aria-label') || node.value || '').replace(/\s+/g, ' ').trim();
  const result = (reason, blocked = false) => ({url: url.href, reason, blocked});
  const heading = document.querySelector('main h1, h1');
  const headings = [document.title, visible(heading) ? label(heading) : ''];
  const verification = /^(?:verify (?:your identity|your email|you are (?:a )?human)|human verification|just a moment|security check)\b/i;
  const blocker = 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"][title*="challenge" i], '
    + 'input[autocomplete="one-time-code"], [role="dialog"]';
  if (headings.some(text => verification.test(text)) || [...document.querySelectorAll(blocker)]
      .some(node => visible(node) && (!node.matches('[role="dialog"]') || verification.test(label(node))))) {
    return result('The page requires a verification step.', true);
  }
  if (headings.some(text => /^(?:sign in|log in|create an account|access denied|forbidden|request blocked)\b/i.test(text))) {
    return result('The page requires sign-in or is blocking access.', true);
  }
  if (headings.some(text => /^(?:job not found|this job is no longer available|this position is closed|page not found|404\b)/i.test(text))) {
    return result('The job or application page is unavailable.', true);
  }

  const candidates = ashby ? document.querySelectorAll('.ashby-application-form-container') : document.forms;
  const forms = [...candidates].filter(form => visible(form) && (ashby
    ? form.querySelector('input#_systemfield_email, input#_systemfield_resume')
    : lever ? form.id === 'application-form'
    : form.querySelector('input[type="file"], [name="first_name"], [name="firstName"], #first_name')));
  if (forms.length !== 1) return result(forms.length > 1
    ? 'More than one application form is visible.' : 'No supported application form was visible.');

  const [form] = forms;
  const ashbyPanel = ashby && form.parentElement?.matches('#form[role="tabpanel"][aria-labelledby="job-application-form"]')
    ? form.parentElement : null;
  const controls = [...form.querySelectorAll('button, input[type="button"], input[type="submit"], a[href], [role="button"]')];
  if (ashbyPanel) controls.push(...ashbyPanel.querySelectorAll(':scope > button'));
  const visibleControls = controls.filter(visible);
  if (visibleControls.some(node => /^(?:next|continue|next step|continue application|review application|save and continue)(?:\s*[→›>])?$/i.test(label(node)))) {
    return result('The form has an additional application step.');
  }
  const submit = visibleControls.filter(node => /^(?:submit(?: (?:my |your )?application)?|send application)$/i.test(label(node))
    && (ashby ? node.matches('.ashby-application-form-submit-button') : node.type === 'submit' && (!node.form || node.form === form)));
  if (submit.length !== 1) return result('A single explicit application Submit control could not be confirmed.');
  if ([...form.querySelectorAll('iframe[title*="application" i], iframe[src*="/embed/job_app"], iframe[src*="/application"]')].some(visible)) {
    return result('The form includes an embedded application step.');
  }
  return {url: url.href, ready: true, reason: 'A single hosted application form has an explicit Submit control.'};
}

export async function classifyScrapedLink(url, {windowId, signal} = {}) {
  let canonical = canonicalPostingUrl(url);
  const complex = (reason, retryable = false) => ({category: 'complex', reason, ...(canonical && {canonical}),
    ...(retryable && {retryable: true})});
  const requested = securePostingPage(url);
  const linkedIn = page => page && /(^|\.)(linkedin\.com|lnkd\.in)\.?$/i.test(page.hostname);
  const excluded = {category: 'complex', reason: 'linkedin-excluded'};
  if (linkedIn(requested)) return excluded;
  if (!canonical && !requested) {
    return complex(String(url ?? '').trim() ? 'Unsupported application destination.' : 'Missing external application link.');
  }

  let tabId;
  let discoveredForm;
  try {
    let inspectionUrl = canonical ? greenhouseEmbedUrl(canonical, url) ?? canonical : url;
    const tab = await chrome.tabs.create({url: inspectionUrl, active: false, ...(Number.isInteger(windowId) && {windowId})});
    tabId = tab?.id;
    if (!Number.isInteger(tabId)) return complex('The application inspection tab could not be opened.');
    await trackInspectionTab(tab, windowId);
    let previous;
    let reason = 'The application page did not finish loading.';
    let retryable = true;
    for (let attempt = 0; attempt < 16; ++attempt) {
      if (signal?.aborted) return complex('Inspection stopped.');
      const current = await chrome.tabs.get(tabId);
      const loadedUrl = current.status === 'complete' && (current.url
        || (await chrome.webNavigation?.getFrame?.({tabId, frameId: 0}).catch(() => null))?.url);
      const loaded = securePostingPage(loadedUrl);
      if (linkedIn(loaded)) return excluded;
      if (!canonical && current.status === 'complete') {
        const hosted = loaded && hostedDomains.has(loaded.hostname) && canonicalPostingUrl(loaded.href);
        if (hosted && new URL(hosted).hostname === 'job-boards.greenhouse.io') {
          const ids = requested.searchParams.getAll('gh_jid');
          if (ids.length && (ids.length !== 1 || ids[0] !== new URL(hosted).pathname.split('/').at(-1))) {
            return complex('The application redirected to a different Greenhouse posting.');
          }
        }
        const target = hosted ? {canonical: hosted, formUrl: greenhouseEmbedUrl(hosted, loaded.href) ?? hosted}
          : await inspectEmbeddedApplication(tabId, url);
        if (target.canonical) {
          canonical = target.canonical;
          inspectionUrl = discoveredForm = target.formUrl;
          if (current.url !== inspectionUrl) await chrome.tabs.update(tabId, {url: inspectionUrl});
          continue;
        }
        reason = 'The employer uses an application page that OfferPath could not verify as one-page.';
        retryable = false;
      } else if (canonical && current.status === 'complete' && current.url && current.url !== 'about:blank') {
        if (inspectionUrl !== canonical && new URL(current.url).pathname === '/embed/job_board') {
          return complex('Greenhouse no longer shows the application form for this posting.');
        }
        if (!isExpectedHostedPosting(current.url, canonical)) return complex('The application redirected outside the expected hosted posting.');
        try {
          const [layout] = await chrome.scripting.executeScript({target: {tabId}, func: inspectApplicationLayout});
          const probe = layout?.result;
          if (!probe || layout.frameId !== 0 || !layout.documentId) throw new Error('Missing top document');
          if (!isExpectedHostedPosting(probe.url, canonical)) return complex('The expected hosted posting changed during inspection.');
          if (!probe.ready) {
            reason = probe.reason;
            retryable = !probe.blocked;
            previous = undefined;
            if (probe.blocked) break;
          } else {
            const [snapshot] = await chrome.scripting.executeScript({target: {tabId, documentIds: [layout.documentId]}, func: readForm});
            const observation = snapshot?.documentId === layout.documentId && snapshot.frameId === 0 ? snapshot.result : null;
            if (observation && !isExpectedHostedPosting(observation.posting?.url, canonical)) {
              return complex('The observed form belongs to a different posting.');
            }
            if (observation?.challenge) return complex('The form requires a verification step.');
            if (observation?.multiPage) return complex('The form has an additional application step.');
            if (observation?.assessment) return complex('The form requires a separate assessment before submitting.');
            if (observation?.automationRestricted || observation?.employerProhibitsAutomation) {
              return complex('The employer restricts application automation.');
            }
            if (observation?.fields?.length) {
              const key = JSON.stringify([layout.documentId, observation.formKey, observation.signatures]);
              if (previous === key) return {category: 'one-page', reason: probe.reason, canonical,
                ...(discoveredForm && {formUrl: discoveredForm})};
              previous = key;
              reason = 'The application form did not finish loading consistently.';
              retryable = true;
            } else {
              previous = undefined;
              reason = 'The application fields could not be confirmed.';
              retryable = true;
            }
          }
        } catch (error) {
          previous = undefined;
          const forbidden = /permission|cannot access|host grant/i.test(error.message);
          reason = forbidden ? 'Chrome site access is required to inspect the application page.' : 'The application page could not be inspected.';
          retryable = !forbidden;
        }
      } else {
        previous = undefined;
        if (current.status === 'complete' && !current.url) {
          reason = 'The page redirected to a destination that could not be inspected.';
          retryable = false;
        }
      }
      if (attempt < 15) await wait(400);
    }
    return complex(reason, retryable);
  } catch {
    return complex(tabId === undefined ? 'The application inspection tab could not be opened.' : 'The application inspection tab became unavailable.');
  } finally {
    if (Number.isInteger(tabId)) await closeInspectionTab(tabId);
  }
}
