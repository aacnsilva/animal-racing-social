export type ClosesRule = { at?: unknown } | null | undefined;

export type LockAction = 'CLOSE' | 'SUSPEND' | 'KEEP_OPEN';

export function canCreateMarkets(raceStatus: string | null | undefined): boolean {
  return raceStatus !== null && raceStatus !== undefined && raceStatus !== 'CANCELLED';
}

export function closesAtLock(closesRule: ClosesRule): boolean {
  return closesRule?.at === 'LOCK';
}

export function lockAction(closesRule: ClosesRule, raceStatus: string | null): LockAction {
  if (closesAtLock(closesRule)) return 'CLOSE';
  return raceStatus === 'LOCKED' ? 'SUSPEND' : 'KEEP_OPEN';
}

export function pendingAtStart(closesRule: ClosesRule): 'CLOSE' | 'OPEN' {
  return closesAtLock(closesRule) ? 'CLOSE' : 'OPEN';
}
