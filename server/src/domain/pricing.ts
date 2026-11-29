export const MAX_POINTS = Number.MAX_SAFE_INTEGER;

export function capPoints(value: number): number {
  return Math.min(MAX_POINTS, value);
}

export function isValidStake(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function priceFromProbability(probability: number, margin: number, runs = 5000): number {
  const floored = Math.min(1, Math.max(probability, 0.5 / runs));
  const offered = Math.min(1000, Math.max(1.01, round2(1 / (floored * (1 + margin)))));
  return floored * offered <= 1 ? offered : fairCeiling(floored);
}

function fairCeiling(probability: number): number {
  const cents = Math.floor(100 / probability);
  const price = probability * (cents / 100) > 1 ? (cents - 1) / 100 : cents / 100;
  return Math.max(1, price);
}

function validOrder(win: Map<string, number>, order: readonly string[]): boolean {
  return order.length === 3 && new Set(order).size === 3 && order.every((id) => win.has(id));
}

export function harvilleProbability(win: Map<string, number>, order: readonly string[]): number {
  if (!validOrder(win, order)) return 0;
  const strength = (id: string) => {
    const p = win.get(id) ?? 0;
    return Number.isFinite(p) ? Math.max(0, p) : 0;
  };
  const placed = new Set<string>();
  let probability = 1;
  for (const id of order) {
    const remaining = [...win.keys()].filter((other) => !placed.has(other));
    const mass = remaining.reduce((sum, other) => sum + strength(other), 0);
    probability *= mass > 0 ? Math.min(1, strength(id) / mass) : 1 / remaining.length;
    placed.add(id);
  }
  return probability;
}

export function tricastProbability(
  win: Map<string, number>,
  order: readonly string[],
  joint: number | null = null,
): number {
  if (!validOrder(win, order)) return 0;
  return Math.max(harvilleProbability(win, order), Math.min(1, Math.max(0, joint ?? 0)));
}

export function tricastPrice(
  win: Map<string, number>,
  order: readonly string[],
  margin: number,
  joint: number | null = null,
): { price: number; probability: number } {
  const probability = tricastProbability(win, order, joint);
  return { price: priceFromProbability(probability, margin, 5000), probability };
}

export function product(values: readonly number[]): number {
  return values.reduce((acc, value) => acc * value, 1);
}

export function combinedPrice(prices: readonly number[]): number {
  return round4(product(prices));
}

export function payoutFor(stake: number, lockedPrice: number): number {
  return capPoints(Math.floor(stake * lockedPrice + 1e-9));
}

export function cashOutAmount(
  stake: number,
  lockedPrices: readonly number[],
  probabilitiesNow: readonly number[],
  margin: number,
): number {
  const fair = stake * product(lockedPrices) * product(probabilitiesNow);
  return capPoints(Math.max(0, Math.floor(fair * (1 - margin) + 1e-9)));
}
