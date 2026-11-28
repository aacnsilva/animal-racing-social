export const WARM_FRAMES = 3;
export const WARM_LIMIT_MS = 12_000;
export const SLOW_FRAME_MS = 34;
export const MAX_REST_MS = 500;

export class LoadingGate {
  ready = false;
  private warm = 0;
  private readonly began: number;

  constructor(began: number) {
    this.began = began;
  }

  frame(now: number, pending: number): boolean {
    if (this.ready) return false;
    if (pending === 0) this.warm += 1;
    if (this.warm <= WARM_FRAMES && now - this.began <= WARM_LIMIT_MS) return false;
    this.ready = true;
    return true;
  }

  holdsClock(sharedStart: boolean): boolean {
    return !this.ready && !sharedStart;
  }
}

export function restAfterFrame(costMs: number, software: boolean): number {
  return software && costMs > SLOW_FRAME_MS ? Math.min(MAX_REST_MS, costMs * 1.5) : 0;
}
