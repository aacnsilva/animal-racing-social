export const SLOW_FRAME_SECONDS = 1 / 48;
export const VERY_SLOW_FRAME_SECONDS = 0.12;
export const SETTLE_SECONDS = 0.6;
export const RESETTLE_SECONDS = 0.3;
export const WINDOW_SECONDS = 0.35;
export const SLOW_WINDOWS = 2;
export const STABLE_WINDOWS = 4;
export const STEP_GAIN = 1.7;
export const SHARP_PIXEL_RATIO = 1.5;
export const MIN_PIXEL_RATIO = 0.5;
export const TIER_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;

const TIER_KEY = 'ars.gfx-tier.v1:';

export type Tier = {
  pixelRatio: number;
  budget: number;
  samples: number;
  bloom: boolean;
  shadow: number;
  detail: number;
  direct?: boolean;
};

export const TIERS: Tier[] = [
  { pixelRatio: 2, budget: 3_000_000, samples: 2, bloom: true, shadow: 1024, detail: 1 },
  { pixelRatio: 1.5, budget: 2_400_000, samples: 2, bloom: true, shadow: 1024, detail: 0.6 },
  { pixelRatio: 1.25, budget: 1_800_000, samples: 0, bloom: false, shadow: 512, detail: 0.3 },
  { pixelRatio: 1, budget: 1_200_000, samples: 0, bloom: false, shadow: 512, detail: 0 },
  { pixelRatio: 0.75, budget: 700_000, samples: 0, bloom: false, shadow: 512, detail: -1 },
];

export const SOFTWARE_TIER: Tier = {
  pixelRatio: 0.5,
  budget: Infinity,
  samples: 0,
  bloom: false,
  shadow: 0,
  detail: -1,
  direct: true,
};

export function canvasTouchAction(mode: string): 'none' | 'pan-y' {
  return mode === 'overview' ? 'none' : 'pan-y';
}

export function isSoftwareRenderer(name: unknown): boolean {
  return typeof name === 'string' && /swiftshader|llvmpipe|software|basic render/i.test(name);
}

export function effectivePixelRatio(
  tierRatio: number,
  deviceRatio: number,
  width: number,
  height: number,
  budget: number,
): number {
  const area = Math.max(1, width) * Math.max(1, height);
  const device = deviceRatio > 0 ? deviceRatio : 1;
  return Math.min(tierRatio, device, Math.max(MIN_PIXEL_RATIO, Math.sqrt(budget / area)));
}

export function msaaSamples(deviceRatio: number, tierSamples: number, maxSamples: number): number {
  if (deviceRatio >= SHARP_PIXEL_RATIO) return 0;
  return Math.max(0, Math.min(tierSamples, maxSamples));
}

export type TierStore = Pick<Storage, 'getItem' | 'setItem'>;

export function tierStore(): TierStore | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredTier(store: TierStore | null, gpu: string, lowest: number, now: number): number | null {
  if (!store || !gpu) return null;
  try {
    const raw = store.getItem(TIER_KEY + gpu);
    if (!raw) return null;
    const saved: unknown = JSON.parse(raw);
    if (typeof saved !== 'object' || saved === null || !('level' in saved) || !('at' in saved)) return null;
    const { level, at } = saved;
    if (typeof level !== 'number' || typeof at !== 'number') return null;
    if (!Number.isInteger(level) || level < 0 || level > lowest) return null;
    if (!(now - at >= 0 && now - at <= TIER_MEMORY_MS)) return null;
    return level;
  } catch {
    return null;
  }
}

export function writeStoredTier(store: TierStore | null, gpu: string, level: number, now: number): void {
  if (!store || !gpu) return;
  try {
    store.setItem(TIER_KEY + gpu, JSON.stringify({ level, at: now }));
  } catch {
    return;
  }
}

export class TierGovernor {
  level: number;
  readonly lowest: number;
  stable = false;
  private settle = SETTLE_SECONDS;
  private time = 0;
  private frames = 0;
  private worst = 0;
  private slow = 0;
  private smooth = 0;
  private pace = 0;

  constructor(level: number, lowest: number) {
    this.lowest = lowest;
    this.level = Math.min(level, lowest);
  }

  hold(): void {
    this.settle = SETTLE_SECONDS;
    this.time = 0;
    this.frames = 0;
    this.worst = 0;
    this.slow = 0;
    this.smooth = 0;
  }

  sample(dt: number): boolean {
    if (!(dt > 0)) return false;
    if (this.settle > 0) {
      this.settle -= dt;
      return false;
    }
    this.time += dt;
    this.frames += 1;
    if (dt > this.worst) this.worst = dt;
    if (this.time < WINDOW_SECONDS || this.frames < 2) return false;
    const mean = (this.time - this.worst) / (this.frames - 1);
    this.time = 0;
    this.frames = 0;
    this.worst = 0;
    if (mean <= SLOW_FRAME_SECONDS) {
      this.slow = 0;
      this.smooth += 1;
      if (this.smooth >= STABLE_WINDOWS) this.stable = true;
      return false;
    }
    this.smooth = 0;
    this.stable = false;
    this.pace = this.slow === 0 ? mean : Math.min(this.pace, mean);
    this.slow += 1;
    if (this.slow < SLOW_WINDOWS) return false;
    this.slow = 0;
    if (this.level >= this.lowest) return false;
    const steps =
      this.pace > VERY_SLOW_FRAME_SECONDS
        ? this.lowest
        : Math.max(1, Math.ceil(Math.log(this.pace / SLOW_FRAME_SECONDS) / Math.log(STEP_GAIN)));
    this.level = Math.min(this.lowest, this.level + steps);
    this.settle = RESETTLE_SECONDS;
    return true;
  }
}
