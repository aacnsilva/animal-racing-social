import { friendlyCode } from './errors';
import { fmtPoints, fmtPrice, legPrice } from './format';
import type { Bet } from './types';

export type Outcome = {
  kind: 'placing' | 'pending' | 'accepted' | 'rejected' | 'error';
  message: string;
  code?: string;
  betId?: string;
};

export const betPrice = (bet: Bet) => bet.lockedPrice ?? bet.legs.reduce((p, leg) => p * legPrice(leg), 1);

export function betOutcome(bet: Bet, noun: string, voidKind: Outcome['kind']): Outcome {
  const price = betPrice(bet);
  const staked = `${fmtPoints(bet.stake)} pts at ${fmtPrice(price)}`;
  const outcomes: Record<Bet['status'], [Outcome['kind'], string]> = {
    PENDING: ['pending', 'waiting for confirmation…'],
    REJECTED: ['rejected', friendlyCode(bet.rejectReason)],
    WON: ['accepted', `paid ${fmtPoints(bet.payout)} pts`],
    LOST: ['rejected', staked],
    VOID: [voidKind, 'stake refunded'],
    CASHED_OUT: ['accepted', `${fmtPoints(bet.cashOutAmount ?? bet.payout)} pts returned`],
    ACCEPTED: ['accepted', `${staked} · returns ${fmtPoints(Math.floor(bet.stake * price))} pts`],
  };
  const [kind, detail] = outcomes[bet.status];
  const code = bet.status === 'REJECTED' ? (bet.rejectReason ?? undefined) : undefined;
  return { kind, betId: bet.id, code, message: `${noun} ${bet.status} · ${detail}` };
}

export function blockedOutcome(authed: boolean, stakeValid: boolean): Outcome | null {
  const code = !authed ? 'SIGN_IN_REQUIRED' : !stakeValid ? 'STAKE_OUT_OF_RANGE' : null;
  return code ? { kind: 'error', code, message: friendlyCode(code) } : null;
}

export function outcomeTone(kind: string): string {
  if (kind === 'accepted') return 'success';
  return kind === 'error' || kind === 'rejected' ? 'error' : 'info';
}
