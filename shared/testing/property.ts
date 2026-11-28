const DEFAULT_SEED = 0x2026_1128;
const MAX_SHRINK_RUNS = 2000;
const TWO_32 = 2 ** 32;

function mix32(state: number): number {
  let z = (state + 0x9e3779b9) | 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  return (z ^ (z >>> 16)) >>> 0;
}

class Random {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    return mix32(this.state);
  }
}

export class Source {
  readonly tape: number[];
  position = 0;
  private readonly random: Random | null;

  private constructor(tape: number[], random: Random | null) {
    this.tape = tape;
    this.random = random;
  }

  static random(seed: number): Source {
    return new Source([], new Random(seed));
  }

  static replay(tape: readonly number[]): Source {
    return new Source([...tape], null);
  }

  bounded(span: number): number {
    if (!Number.isInteger(span) || span < 1 || span > 2 ** 53) throw new RangeError(`bad span ${span}`);
    let value: number;
    if (this.random) {
      value =
        span <= TWO_32
          ? this.random.next() % span
          : ((this.random.next() & 0x1fffff) * TWO_32 + this.random.next()) % span;
      this.tape.push(value);
    } else {
      value = (this.tape[this.position] ?? 0) % span;
    }
    this.position += 1;
    return value;
  }

  int(min: number, max: number): number {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max)
      throw new RangeError(`bad integer range ${min}..${max}`);
    return min + this.bounded(max - min + 1);
  }

  unit(): number {
    return this.bounded(TWO_32) / TWO_32;
  }

  float(min: number, max: number): number {
    return min + (max - min) * this.unit();
  }

  bool(): boolean {
    return this.bounded(2) === 1;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new RangeError('pick from an empty array');
    return items[this.int(0, items.length - 1)];
  }

  array<T>(min: number, max: number, element: (source: Source) => T): T[] {
    const items: T[] = [];
    while (items.length < min) items.push(element(this));
    while (items.length < max && this.bounded(4) !== 0) items.push(element(this));
    return items;
  }

  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const pick = this.int(0, index);
      [copy[index], copy[pick]] = [copy[pick], copy[index]];
    }
    return copy;
  }

  subset<T>(items: readonly T[]): T[] {
    return items.filter(() => this.bool());
  }

  string(min: number, max: number, alphabet: string): string {
    return this.array(min, max, (source) => alphabet.charAt(source.int(0, alphabet.length - 1))).join('');
  }
}

export type PropertyOptions = { runs?: number; seed?: number };

type Failure = { tape: number[]; error: unknown };

function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hashName(name: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index += 1) hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193);
  return hash >>> 0;
}

function describe(value: unknown): string {
  try {
    return JSON.stringify(
      value,
      (_key, item: unknown) => {
        if (typeof item === 'bigint') return `${item}n`;
        if (item instanceof Map) return { map: [...item.entries()] };
        if (item instanceof Set) return { set: [...item.values()] };
        if (typeof item === 'number' && !Number.isFinite(item)) return String(item);
        return item;
      },
      2,
    );
  } catch {
    return String(value);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function* shrinker(start: Failure): Generator<number[], Failure, Failure | null> {
  let best = start;
  const budget = { left: MAX_SHRINK_RUNS };
  const attempt = function* (candidate: number[]): Generator<number[], boolean, Failure | null> {
    budget.left -= 1;
    const result = yield candidate;
    if (result && result.tape.length <= best.tape.length) {
      best = result;
      return true;
    }
    return false;
  };
  let improved = true;
  while (improved && budget.left > 0) {
    improved = false;
    for (const size of [8, 4, 2, 1]) {
      let at = 0;
      while (at + size <= best.tape.length && budget.left > 0) {
        const candidate = [...best.tape.slice(0, at), ...best.tape.slice(at + size)];
        if (yield* attempt(candidate)) improved = true;
        else at += 1;
      }
    }
    for (let index = 0; index < best.tape.length && budget.left > 0; index += 1) {
      let low = 0;
      let high = best.tape[index] ?? 0;
      while (low < high && budget.left > 0) {
        const middle = low + Math.floor((high - low) / 2);
        const length = best.tape.length;
        const candidate = best.tape.map((value, at) => (at === index ? middle : value));
        if (yield* attempt(candidate)) {
          improved = true;
          if (best.tape.length !== length) break;
          high = middle;
        } else low = middle + 1;
      }
    }
  }
  return best;
}

function settings(name: string, options: PropertyOptions): { runs: number; base: number; seed: number } {
  const seed = options.seed ?? envNumber('ARS_PROP_SEED') ?? DEFAULT_SEED;
  const scale = Math.max(1, Math.floor(envNumber('ARS_PROP_SCALE') ?? 1));
  return { runs: (options.runs ?? 100) * scale, base: (seed ^ hashName(name)) >>> 0, seed };
}

function report(
  name: string,
  run: number,
  seed: number,
  generate: (source: Source) => unknown,
  failure: Failure,
): Error {
  const minimal = generate(Source.replay(failure.tape));
  const error = new Error(
    `property '${name}' failed on run ${run} (ARS_PROP_SEED=${seed})\nminimal input: ${describe(minimal)}\nfailure: ${messageOf(failure.error)}`,
  );
  error.cause = failure.error;
  return error;
}

function syncEvaluator<T>(
  generate: (source: Source) => T,
  check: (value: T) => unknown,
): (tape: readonly number[] | null, seed: number) => Failure | null {
  return (tape, seed) => {
    const source = tape ? Source.replay(tape) : Source.random(seed);
    try {
      const value = generate(source);
      if (check(value) === false) throw new Error('property returned false');
      return null;
    } catch (error) {
      return { tape: source.tape.slice(0, Math.min(source.position, source.tape.length)), error };
    }
  };
}

export function property<T>(
  name: string,
  generate: (source: Source) => T,
  check: (value: T) => unknown,
  options: PropertyOptions = {},
): void {
  const { runs, base, seed } = settings(name, options);
  const evaluate = syncEvaluator(generate, check);
  for (let run = 0; run < runs; run += 1) {
    const found = evaluate(null, (base + Math.imul(run, 0x9e3779b9)) >>> 0);
    if (!found) continue;
    const shrinking = shrinker(found);
    let step = shrinking.next();
    while (!step.done) step = shrinking.next(evaluate(step.value, 0));
    const failure = step.value;
    throw report(name, run, seed, generate, failure);
  }
}

export async function asyncProperty<T>(
  name: string,
  generate: (source: Source) => T,
  check: (value: T) => Promise<unknown>,
  options: PropertyOptions = {},
): Promise<void> {
  const { runs, base, seed } = settings(name, options);
  const evaluate = async (tape: readonly number[] | null, at: number): Promise<Failure | null> => {
    const source = tape ? Source.replay(tape) : Source.random(at);
    try {
      const value = generate(source);
      if ((await check(value)) === false) throw new Error('property returned false');
      return null;
    } catch (error) {
      return { tape: source.tape.slice(0, Math.min(source.position, source.tape.length)), error };
    }
  };
  for (let run = 0; run < runs; run += 1) {
    const found = await evaluate(null, (base + Math.imul(run, 0x9e3779b9)) >>> 0);
    if (!found) continue;
    const shrinking = shrinker(found);
    let step = shrinking.next();
    while (!step.done) step = shrinking.next(await evaluate(step.value, 0));
    const failure = step.value;
    throw report(name, run, seed, generate, failure);
  }
}
