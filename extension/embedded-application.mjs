import {canonicalPostingUrl, greenhouseEmbedPosting, greenhouseEmbedUrl} from './form.mjs';

export function securePostingPage(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

export async function inspectEmbeddedApplication(tabId, requestedUrl) {
  const frames = await chrome.webNavigation?.getAllFrames({tabId}).catch(() => null);
  const top = frames?.find(frame => frame.frameId === 0);
  const page = securePostingPage(top?.url);
  if (!page || top.errorOccurred) return {};
  const requested = securePostingPage(requestedUrl);
  if (requested && requested.hostname.replace(/^www\./, '') !== page.hostname.replace(/^www\./, '')) return {};
  const canonical = canonicalPostingUrl(page.href);
  if (canonical) return {pageUrl: page.href, canonical, formUrl: greenhouseEmbedUrl(canonical, page.href) ?? canonical};

  const pageIds = page.searchParams.getAll('gh_jid');
  const requestedIds = requested?.searchParams.getAll('gh_jid') ?? [];
  const requisitions = new Set([...pageIds, ...requestedIds]);
  if (pageIds.length > 1 || requestedIds.length > 1 || requisitions.size > 1) return {pageUrl: page.href};
  const postings = new Set(frames.filter(frame => frame.parentFrameId === 0 && !frame.errorOccurred)
    .map(frame => greenhouseEmbedPosting(frame.url)).filter(Boolean));
  if (postings.size !== 1) return {pageUrl: page.href};
  const [posting] = postings;
  if (requisitions.size && !requisitions.has(new URL(posting).pathname.split('/').at(-1))) return {pageUrl: page.href};
  return {pageUrl: page.href, canonical: posting, formUrl: greenhouseEmbedUrl(posting, undefined, true)};
}
