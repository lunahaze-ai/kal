// A colon cannot occur in a Windows applicant filename.
export const localInbox = 'pilot:local-links';
export const defaultScrapeSettings = Object.freeze({minimumMatchScore: 0, refreshMinutes: 10});

export function validScrapeSettings(value) {
  const {minimumMatchScore, refreshMinutes} = value ?? {};
  return Number.isInteger(minimumMatchScore) && minimumMatchScore >= 0 && minimumMatchScore <= 100
    && (refreshMinutes === 0.25 || refreshMinutes === 0.5
      || Number.isInteger(refreshMinutes) && refreshMinutes >= 1 && refreshMinutes <= 10);
}
