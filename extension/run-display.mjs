export const finalStates = ['submitted', 'skipped', 'deferred'];
const activeStates = ['queued', 'opening', 'reading', 'ready', 'filling', 'filled', 'submitting', 'checking', 'manual-submitting'];
const preparingStates = ['queued', 'opening', 'reading', 'filling'];

export const needsAttention = job => !finalStates.includes(job.status)
  && (job.reviewRequested || ['attention', 'uncertain'].includes(job.status) || ['attention', 'uncertain'].includes(job.previousStatus));
export const activeJob = job => activeStates.includes(job.status) && !needsAttention(job);

export function selectRunApplication(jobs, focusId) {
  const visible = jobs.filter(job => !job.deferred);
  const focused = visible.find(job => job.id === focusId && job.status !== 'waiting');
  const active = visible.filter(activeJob).sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0)
    || Number(right === focused) - Number(left === focused))[0];
  const settled = visible.filter(job => needsAttention(job) || finalStates.includes(job.status));
  const latest = settled.sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0)
    || (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || Number(right === focused) - Number(left === focused))[0];
  return {active, current: active ?? latest};
}

export function runPreparation(job, progressByJob) {
  if (!job || !preparingStates.includes(job.status) || ['paused', 'stopped'].includes(job.run)) return {};
  const progress = progressByJob?.[job.id];
  return progress?.startedAt === (job.startedAt ?? null) ? progress : {stage: 'starting'};
}
