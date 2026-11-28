import type { BetLeg, BetStatus } from './types';

export function visibleRaceBets<T extends { status: BetStatus }>(bets: readonly T[]): T[] {
  return bets.filter((bet) => bet.status !== 'REJECTED');
}

export function isDeadBet(status: BetStatus): boolean {
  return status === 'LOST' || status === 'REJECTED';
}

export function legDotStatus(betStatus: BetStatus, legStatus: BetLeg['status']): BetLeg['status'] {
  return isDeadBet(betStatus) && legStatus === 'OPEN' ? 'LOST' : legStatus;
}

export function ledgerTone(amount: number): 'green' | 'red' {
  return amount > 0 ? 'green' : 'red';
}
