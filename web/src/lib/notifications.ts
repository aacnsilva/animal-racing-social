import { friendlyCode } from './errors';
import { fmtPoints, titleCase } from './format';
import type { Notification } from './types';

export const NOTIFICATIONS: Record<string, { label: string; icon: string }> = {
  RACE_STARTING: { label: 'Race starting soon', icon: '⏱' },
  BET_WON: { label: 'Bet won', icon: '★' },
  BET_LOST: { label: 'Bet lost', icon: '✕' },
  BET_VOID: { label: 'Bet voided', icon: '↺' },
  BET_REJECTED: { label: 'Bet rejected', icon: '!' },
  CASHOUT_DONE: { label: 'Cash-out completed', icon: '⇣' },
  CASHOUT_REJECTED: { label: 'Cash-out rejected', icon: '!' },
  DAILY_REWARD_READY: { label: 'Daily reward ready', icon: '◎' },
  LEADERBOARD_MOVE: { label: 'Leaderboard moves', icon: '↑' },
  SEASON_ENDING: { label: 'Season ending', icon: '⌛' },
  SEASON_RESULT: { label: 'Season results', icon: '♛' },
  POINTS_BONUS: { label: 'Bonus points', icon: '+' },
  POINTS_PENALTY: { label: 'Penalties', icon: '⚑' },
};

export const str = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
};

export function notificationText(n: Notification): string {
  const p = n.payload ?? {};
  const where = p.venueName ? ` at ${str(p.venueName)}` : '';
  switch (n.type) {
    case 'RACE_STARTING':
      return `A race you backed${where} starts in about 2 minutes.`;
    case 'BET_WON':
      return `Your bet${where} won ${fmtPoints(Number(p.payout ?? 0))} pts.`;
    case 'BET_LOST':
      return `Your bet${where} lost (stake ${fmtPoints(Number(p.stake ?? 0))} pts).`;
    case 'BET_VOID':
      return `Your bet${where} was voided and refunded.`;
    case 'BET_REJECTED':
      return `Your bet${where} was rejected: ${friendlyCode(str(p.reason))}`;
    case 'CASHOUT_DONE':
      return `Cashed out${where} for ${fmtPoints(Number(p.amount ?? 0))} pts.`;
    case 'CASHOUT_REJECTED':
      return `Cash-out rejected: ${friendlyCode(str(p.reason))}`;
    case 'DAILY_REWARD_READY':
      return `Your daily reward of ${fmtPoints(Number(p.amount ?? 50))} pts is ready to claim.`;
    case 'LEADERBOARD_MOVE':
      return p.entered
        ? `You entered the top ${str(p.threshold)} on the ${titleCase(str(p.board))} board (rank ${str(p.toRank)}).`
        : `You dropped out of the top ${str(p.threshold)} on the ${titleCase(str(p.board))} board.`;
    case 'SEASON_ENDING':
      return 'The season ends in 24 hours. Last chance to climb the boards.';
    case 'SEASON_RESULT':
      return `${str(p.seasonName) || 'The season'} is over: you finished #${str(p.rank)} of ${str(p.participants)} with ${fmtPoints(Number(p.score ?? 0))} pts.${PODIUM_FRAME[Number(p.rank)] ? ` You earned the ${PODIUM_FRAME[Number(p.rank)]} avatar frame!` : ''}`;
    case 'POINTS_BONUS':
      return `You received a bonus of ${fmtPoints(Number(p.amount ?? 0))} pts${p.reason ? `: ${str(p.reason)}` : '.'}`;
    case 'POINTS_PENALTY':
      return `A penalty of ${fmtPoints(Number(p.amount ?? 0))} pts was applied for breaking the rules${p.reason ? `: ${str(p.reason)}` : '.'}`;
    default:
      return titleCase(n.type);
  }
}

const PODIUM_FRAME: Record<number, string> = { 1: 'gold', 2: 'silver', 3: 'bronze' };

export function notificationLink(n: Notification): string | null {
  const p = n.payload ?? {};
  if (p.raceId) return `/races/${str(p.raceId)}`;
  if (n.type === 'DAILY_REWARD_READY' || n.type === 'POINTS_BONUS' || n.type === 'POINTS_PENALTY') return '/wallet';
  if (n.type === 'SEASON_RESULT' && PODIUM_FRAME[Number(p.rank)]) return '/me';
  if (n.type === 'LEADERBOARD_MOVE' || n.type === 'SEASON_RESULT') return '/leaderboards';
  return null;
}
