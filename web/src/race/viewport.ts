export const SLOW_FRAME_SECONDS = 1 / 48;
export const STEP_DOWN_AFTER_SECONDS = 1.5;
export const SETTLE_SECONDS = 2;
export const VERY_SLOW_FRAME_SECONDS = 0.12;

export function canvasTouchAction(mode: string): 'none' | 'pan-y' {
  return mode === 'overview' ? 'none' : 'pan-y';
}

export function isSoftwareRenderer(name: unknown): boolean {
  return typeof name === 'string' && /swiftshader|llvmpipe|software|basic render/i.test(name);
}

export class TierGovernor {
  level: number;
  readonly lowest: number;
  private slow = 0;
  private average = 1 / 60;
  private settle = 0;

  constructor(level: number, lowest: number) {
    this.lowest = lowest;
    this.level = Math.min(level, lowest);
  }

  sample(dt: number): boolean {
    if (dt <= 0 || this.level >= this.lowest) return false;
    this.settle += Math.min(dt, 0.5);
    if (this.settle < SETTLE_SECONDS) return false;
    const sample = Math.min(dt, 1);
    this.average += (sample - this.average) * (sample > 0.1 ? 0.3 : 0.05);
    if (this.average > SLOW_FRAME_SECONDS) this.slow += Math.min(dt, 0.5);
    else this.slow = Math.max(0, this.slow - dt * 0.5);
    if (this.slow <= STEP_DOWN_AFTER_SECONDS) return false;
    this.level = this.average > VERY_SLOW_FRAME_SECONDS ? this.lowest : this.level + 1;
    this.slow = 0;
    this.settle = 0.5;
    this.average = 1 / 60;
    return true;
  }
}
