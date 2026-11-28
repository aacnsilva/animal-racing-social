export type RelistReason = 'ENGINE_RETIRED' | 'MARKETS_OUTDATED';

export type RelistCandidate = {
  raceEngine: string;
  activeEngine: string;
  oldestMarketTemplate: number | null;
  activeTemplate: number | null;
};

export function engineRelease(version: string): string {
  return version.split('+', 1)[0] ?? version;
}

export function relistReason(candidate: RelistCandidate): RelistReason | null {
  if (engineRelease(candidate.raceEngine) !== engineRelease(candidate.activeEngine)) return 'ENGINE_RETIRED';
  if (
    candidate.oldestMarketTemplate !== null &&
    candidate.activeTemplate !== null &&
    candidate.oldestMarketTemplate < candidate.activeTemplate
  )
    return 'MARKETS_OUTDATED';
  return null;
}
