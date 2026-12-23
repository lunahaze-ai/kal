export const claudeUsageUrl = 'https://claude.ai/settings/usage';
export const claudeUsagePermission = {origins: ['https://claude.ai/*']};

// Runs in the top frame of the signed-in Claude usage page.
export function readClaudeUsage() {
  if (location.origin !== 'https://claude.ai' || !/^\/settings\/usage\/?$/.test(location.pathname)) return [];
  const root = document.querySelector('main') ?? document.body;
  const normalize = value => value.trim().replace(/\s+/g, ' ').toLowerCase();
  const labels = ['current session', 'all models', 'this week'];
  const headings = [...root.querySelectorAll('*')].filter(node => !node.children.length
    && labels.includes(normalize(node.textContent)) && node.getClientRects().length);

  function read(heading, label) {
    for (let region = heading.parentElement; region && region !== root; region = region.parentElement) {
      if (headings.some(other => other !== heading && region.contains(other))) break;
      const content = region.innerText ?? '';
      const percentages = [...content.matchAll(/\b(\d+(?:\.\d+)?)\s*%\s*(used|remaining)\b/gi)];
      const bars = [...region.querySelectorAll('progress[value], [role="progressbar"][aria-valuenow]')]
        .filter(bar => bar.getClientRects().length);
      if (percentages.length > 1 || bars.length > 1) break;
      const raw = bars[0]?.getAttribute('aria-valuenow') ?? bars[0]?.getAttribute('value');
      const max = Number(bars[0]?.getAttribute('aria-valuemax') ?? bars[0]?.getAttribute('max') ?? 100);
      const match = percentages[0];
      const percent = match ? Number(match[1]) : raw == null ? NaN : Number(raw) / max * 100;
      if (percent < 0 || percent > 100 || !Number.isFinite(percent)) continue;
      const resetText = content.split('\n').map(line => line.trim())
        .find(line => /^Resets? (?:in|at|on)\b/i.test(line) && line.length <= 90);
      return {label, usedPercent: match?.[2].toLowerCase() === 'remaining' ? 100 - percent : percent, resetText};
    }
  }

  const session = headings.find(node => normalize(node.textContent) === 'current session');
  const weekly = headings.find(node => normalize(node.textContent) === 'all models')
    ?? headings.find(node => normalize(node.textContent) === 'this week');
  return [session && read(session, 'Current session'), weekly && read(weekly, 'Weekly · All models')].filter(Boolean);
}

export async function loadClaudeUsage(chrome, {refresh, windowId}) {
  if (!await chrome.permissions.contains(claudeUsagePermission)) {
    return {windows: [], status: 'Select Refresh usage to grant Chrome access to the Claude usage page.'};
  }
  const [existing] = await chrome.tabs.query({url: claudeUsageUrl + '*'});
  if (!existing && !refresh) {
    return {windows: [], status: 'Select Refresh usage to open Claude’s usage page.'};
  }
  const tab = existing ?? await chrome.tabs.create({url: claudeUsageUrl, active: false, windowId});
  if (existing && refresh) await chrome.tabs.reload(tab.id);
  const deadline = Date.now() + (refresh ? 8000 : 0);
  let windows = [];
  do {
    if (refresh) await new Promise(resolve => setTimeout(resolve, 300));
    try {
      const [{result}] = await chrome.scripting.executeScript({target: {tabId: tab.id}, func: readClaudeUsage});
      if (result.length > windows.length) windows = result;
      if (windows.length === 2) break;
    } catch {
      // The page may still be loading or may have redirected to sign-in.
    }
  } while (Date.now() < deadline);
  const status = ['Open Claude usage and sign in to the account you use with Claude Code, then refresh.',
    'Only one usage window is available on the Claude page.', ''][windows.length];
  return {windows, status};
}
