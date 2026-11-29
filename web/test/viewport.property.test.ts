import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { property, type Source } from '../../shared/testing/property.ts';
import { gridIndices, TrackPath } from '../src/lib/track.ts';
import type { Segment } from '../src/lib/types.ts';
import {
  canvasTouchAction,
  effectivePixelRatio,
  isSoftwareRenderer,
  MIN_PIXEL_RATIO,
  msaaSamples,
  readStoredTier,
  RESETTLE_SECONDS,
  SETTLE_SECONDS,
  SHARP_PIXEL_RATIO,
  SLOW_WINDOWS,
  SOFTWARE_TIER,
  TIER_MEMORY_MS,
  TierGovernor,
  TIERS,
  WINDOW_SECONDS,
  writeStoredTier,
  type TierStore,
} from '../src/race/viewport.ts';

type Venue = { id: string; segments: Segment[]; lapLength: number };

const venues: Venue[] = JSON.parse(readFileSync(new URL('../../shared/venues.json', import.meta.url), 'utf8'));

function loop(source: Source): Segment[] {
  const corners = source.int(2, 6);
  const direction = source.bool() ? 1 : -1;
  const segments: Segment[] = [];
  for (let corner = 0; corner < corners; corner += 1) {
    segments.push({ type: 'STRAIGHT', length: source.float(20, 300) });
    if (source.bool()) {
      const length = source.float(10, 80);
      const grade = source.float(0.01, 0.12);
      segments.push({ type: 'UPHILL', length, grade }, { type: 'DOWNHILL', length, grade });
    }
    segments.push({ type: 'CURVE', radius: source.float(25, 120), angle: (direction * 360) / corners });
  }
  return segments;
}

function track(source: Source): TrackPath {
  if (source.bool()) return new TrackPath(loop(source));
  const venue = source.pick(venues);
  const mirror = source.bool();
  const segments = venue.segments.map((item) =>
    mirror && item.type === 'CURVE' ? { ...item, angle: -(item.angle ?? 0) } : item,
  );
  return new TrackPath(segments, venue.lapLength);
}

void describe('track ribbons face up whichever way the track turns (07a50e7)', () => {
  void it('winds every ribbon triangle so its front face points at the sky', () => {
    property(
      'ribbon triangles face up',
      (source) => {
        const path = track(source);
        const columns = source.int(2, 5);
        let offset = source.float(-2, 2);
        const offsets = Array.from({ length: columns }, () => (offset += source.float(0.3, 6)));
        return { path, offsets, step: source.float(2, 12), lift: source.float(0, 0.2) };
      },
      ({ path, offsets, step, lift }) => {
        const positions: [number, number, number][] = [];
        const samples = path.samples(step);
        for (const s of samples)
          for (const offset of offsets) {
            const p = path.point(s, offset);
            positions.push([p.x, p.y + lift, p.z]);
          }
        const indices = gridIndices(samples.length, offsets.length, path.winding);
        assert.equal(indices.length, (samples.length - 1) * (offsets.length - 1) * 6);
        const vertex = (at: number | undefined): [number, number, number] => positions[at ?? -1] ?? [0, 0, 0];
        for (let index = 0; index < indices.length; index += 3) {
          const a = vertex(indices[index]);
          const b = vertex(indices[index + 1]);
          const c = vertex(indices[index + 2]);
          const ux = b[0] - a[0];
          const uz = b[2] - a[2];
          const vx = c[0] - a[0];
          const vz = c[2] - a[2];
          const ny = uz * vx - ux * vz;
          const area = Math.hypot(ux, uz) * Math.hypot(vx, vz);
          if (area < 1e-6) continue;
          assert.ok(ny > 0, `triangle ${index / 3} faces down on a winding ${path.winding} track (ny ${ny})`);
        }
      },
      { runs: 120 },
    );
  });
});

void describe('quality tiers step down on very slow frames (c46ed17)', () => {
  void it('reaches the lowest tier when every frame takes longer than a quarter second', () => {
    property(
      'very slow frames reach the lowest tier',
      (source) => ({
        level: source.int(0, 3),
        frames: Array.from({ length: 40 }, () => source.float(0.26, 6)),
      }),
      ({ level, frames }) => {
        const governor = new TierGovernor(level, 4);
        for (const dt of frames) governor.sample(dt);
        assert.equal(governor.level, 4, `stuck on tier ${governor.level} at ${frames[0]?.toFixed(2)} s per frame`);
      },
      { runs: 200 },
    );
  });

  void it('steps down on any sustained slow frame rate and never on a smooth one', () => {
    property(
      'sustained slow frames step down, smooth frames never do',
      (source) => {
        const slow = source.bool();
        return {
          slow,
          level: source.int(0, 3),
          frames: Array.from({ length: 1500 }, () => (slow ? source.float(1 / 40, 2) : source.float(0.001, 1 / 60))),
        };
      },
      ({ slow, level, frames }) => {
        const governor = new TierGovernor(level, 4);
        let previous = governor.level;
        for (const dt of frames) {
          const changed = governor.sample(dt);
          assert.equal(changed, governor.level !== previous);
          assert.ok(governor.level >= previous && governor.level <= 4);
          previous = governor.level;
        }
        if (slow) assert.equal(governor.level, 4, `slow frames left the pipeline on tier ${governor.level}`);
        else assert.equal(governor.level, level, 'smooth frames lowered the quality');
      },
      { runs: 120 },
    );
  });
});

void describe('the governor reacts within a couple of seconds and ignores hitches', () => {
  void it('reaches the lowest tier within a bounded time at any sustained slow rate', () => {
    property(
      'slow frame rates settle quickly',
      (source) => {
        const pace = source.pick([source.float(1 / 40, 0.05), source.float(0.05, 0.12), source.float(0.14, 1.5)]);
        return {
          level: source.int(0, 3),
          pace,
          frames: Array.from({ length: 400 }, () => pace * source.float(0.95, 1.05)),
        };
      },
      ({ level, pace, frames }) => {
        const governor = new TierGovernor(level, 4);
        const longest = pace * 1.05;
        const decision = SLOW_WINDOWS * Math.max(WINDOW_SECONDS + longest, 2 * longest);
        const steps = pace * 0.95 > 0.12 ? 1 : 4 - level;
        const limit = SETTLE_SECONDS + longest + steps * decision + (steps - 1) * (RESETTLE_SECONDS + longest);
        let elapsed = 0;
        for (const dt of frames) {
          if (governor.level === 4) break;
          elapsed += dt;
          governor.sample(dt);
        }
        assert.equal(governor.level, 4, `stuck on tier ${governor.level} at ${(pace * 1000).toFixed(0)} ms frames`);
        assert.ok(elapsed <= limit + 1e-9, `took ${elapsed.toFixed(2)} s, limit ${limit.toFixed(2)} s`);
        if (pace <= 0.05) assert.ok(elapsed <= 5, `took ${elapsed.toFixed(2)} s at ${(pace * 1000).toFixed(0)} ms`);
        if (pace * 0.95 > 0.12 && pace <= 0.25) assert.ok(elapsed <= 2.5, `took ${elapsed.toFixed(2)} s`);
      },
      { runs: 300 },
    );
  });

  void it('never lowers the tier for isolated hitches between smooth frames', () => {
    property(
      'isolated hitches are ignored',
      (source) => ({
        level: source.int(0, 3),
        smooth: source.float(0.004, 1 / 60),
        bursts: source.array(1, 12, (inner) => ({ gap: inner.int(90, 400), hitch: inner.float(0.03, 8) })),
      }),
      ({ level, smooth, bursts }) => {
        const governor = new TierGovernor(level, 4);
        for (const burst of bursts) {
          for (let frame = 0; frame < burst.gap; frame += 1) assert.equal(governor.sample(smooth), false);
          assert.equal(governor.sample(burst.hitch), false, `a ${burst.hitch.toFixed(2)} s hitch lowered the tier`);
        }
        for (let frame = 0; frame < 400; frame += 1) governor.sample(smooth);
        assert.equal(governor.level, level);
        assert.equal(governor.stable, true);
      },
      { runs: 300 },
    );
  });

  void it('ignores frames sampled while loading and only calls a smooth rate stable', () => {
    property(
      'loading frames are held, slow frames are never stable',
      (source) => ({
        level: source.int(0, 3),
        loading: Array.from({ length: source.int(1, 200) }, () => source.float(0.03, 4)),
        slow: Array.from({ length: 200 }, () => source.float(1 / 40, 0.5)),
      }),
      ({ level, loading, slow }) => {
        const governor = new TierGovernor(level, 4);
        for (const dt of loading) {
          governor.hold();
          assert.equal(governor.sample(dt), false);
        }
        assert.equal(governor.level, level, 'frames taken while loading lowered the tier');
        governor.hold();
        for (const dt of slow) {
          governor.sample(dt);
          assert.equal(governor.stable, false, 'a slow frame rate was called stable');
        }
        assert.equal(governor.level, 4);
      },
      { runs: 150 },
    );
  });
});

void describe('render resolution stays inside the tier, the display and the pixel budget', () => {
  void it('never renders more pixels than the budget unless the minimum ratio forces it', () => {
    property(
      'pixel ratio is capped three ways',
      (source) => ({
        tier: source.pick(TIERS),
        device: source.pick([1, 1.25, 1.5, 2, 2.625, 3, source.float(0.5, 4)]),
        width: source.int(1, 5120),
        height: source.int(1, 2880),
        maxSamples: source.pick([0, 2, 4, 8]),
      }),
      ({ tier, device, width, height, maxSamples }) => {
        const ratio = effectivePixelRatio(tier.pixelRatio, device, width, height, tier.budget);
        assert.ok(ratio > 0 && ratio <= tier.pixelRatio + 1e-9 && ratio <= device + 1e-9);
        const pixels = width * height * ratio * ratio;
        if (ratio > MIN_PIXEL_RATIO) assert.ok(pixels <= tier.budget * (1 + 1e-9), `${pixels} px over budget`);
        const samples = msaaSamples(device, tier.samples, maxSamples);
        assert.ok(samples >= 0 && samples <= tier.samples && samples <= maxSamples);
        if (ratio >= SHARP_PIXEL_RATIO || device >= SHARP_PIXEL_RATIO)
          assert.equal(samples, 0, 'multisampled a high-density target');
      },
      { runs: 500 },
    );
  });

  void it('keeps every runtime tier on the same shader set and makes each one cheaper', () => {
    assert.equal(SOFTWARE_TIER.direct, true);
    TIERS.forEach((tier, index) => {
      assert.ok(!tier.direct, `tier ${index} switches tone mapping`);
      assert.ok(tier.shadow > 0, `tier ${index} switches shadows off`);
      assert.ok(tier.shadow <= 1024 && tier.samples <= 2);
      const previous = TIERS[index - 1];
      if (!previous) return;
      assert.ok(tier.pixelRatio <= previous.pixelRatio && tier.budget < previous.budget);
      assert.ok(tier.samples <= previous.samples && tier.shadow <= previous.shadow && tier.detail < previous.detail);
      assert.ok(previous.bloom || !tier.bloom, `tier ${index} turns bloom back on`);
    });
  });
});

function memoryStore(): TierStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

void describe('the settled tier is remembered per GPU', () => {
  void it('returns what was stored for the same GPU until it expires', () => {
    property(
      'stored tiers round-trip per renderer',
      (source) => ({
        gpu: source.pick(HARDWARE),
        other: source.pick(HARDWARE),
        level: source.int(0, 4),
        at: source.int(0, 2_000_000_000_000),
        age: source.pick([source.int(0, TIER_MEMORY_MS), source.int(TIER_MEMORY_MS + 1, TIER_MEMORY_MS * 4)]),
      }),
      ({ gpu, other, level, at, age }) => {
        const store = memoryStore();
        writeStoredTier(store, gpu, level, at);
        const fresh = age <= TIER_MEMORY_MS;
        assert.equal(readStoredTier(store, gpu, 4, at + age), fresh ? level : null);
        assert.equal(readStoredTier(store, gpu, 4, at - 1), null);
        if (other !== gpu) assert.equal(readStoredTier(store, other, 4, at), null);
        assert.equal(readStoredTier(store, gpu, level - 1, at), null);
      },
      { runs: 300 },
    );
  });

  void it('ignores missing, broken or unusable storage', () => {
    const broken: TierStore = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    assert.equal(readStoredTier(null, 'Apple M2', 4, 0), null);
    assert.equal(readStoredTier(broken, 'Apple M2', 4, 0), null);
    assert.doesNotThrow(() => writeStoredTier(null, 'Apple M2', 2, 0));
    assert.doesNotThrow(() => writeStoredTier(broken, 'Apple M2', 2, 0));
    property(
      'garbage in storage is not a tier',
      (source) =>
        source.pick([
          '',
          '3',
          'null',
          '[]',
          '{',
          '{"level":2}',
          '{"level":"2","at":0}',
          '{"level":2.5,"at":0}',
          '{"level":-1,"at":0}',
          '{"level":9,"at":0}',
          '{"level":2,"at":null}',
          source.string(0, 12, '{}[]":,0123456789levat'),
        ]),
      (raw) => {
        const store = memoryStore();
        writeStoredTier(store, 'Apple M2', 2, 0);
        for (const key of store.data.keys()) store.data.set(key, raw);
        const level = readStoredTier(store, 'Apple M2', 4, 0);
        assert.ok(level === null || (Number.isInteger(level) && level >= 0 && level <= 4), raw);
        assert.equal(readStoredTier(store, '', 4, 0), null);
      },
      { runs: 200 },
    );
  });
});

const SOFTWARE = ['SwiftShader', 'llvmpipe', 'Software Rasterizer', 'Microsoft Basic Render Driver'];
const HARDWARE = [
  'NVIDIA GeForce RTX 4070',
  'Apple M2',
  'Adreno (TM) 740',
  'Mali-G78',
  'Intel(R) Iris(R) Xe',
  'AMD Radeon',
];

function recase(source: Source, text: string): string {
  return Array.from({ length: text.length }, (_, index) => {
    const char = text.charAt(index);
    return source.bool() ? char.toUpperCase() : char.toLowerCase();
  }).join('');
}

void describe('software renderers start on the minimal tier (c46ed17, 5339d88)', () => {
  void it('recognises software renderers however the driver spells them', () => {
    property(
      'software renderer names are detected',
      (source) => {
        const software = source.bool();
        const core = recase(source, source.pick(software ? SOFTWARE : HARDWARE));
        const wrap = source.bool();
        const name = wrap ? `ANGLE (${source.string(0, 8, 'abc ')}, ${core} ${source.string(0, 8, 'xyz09 ')})` : core;
        return { software, name };
      },
      ({ software, name }) => assert.equal(isSoftwareRenderer(name), software, name),
      { runs: 400 },
    );
  });

  void it('treats a missing renderer name as hardware', () => {
    property(
      'non-string renderer names are not software',
      (source) => source.pick<unknown>([null, undefined, source.int(0, 100), {}, []]),
      (name) => assert.equal(isSoftwareRenderer(name), false),
    );
  });
});

void describe('the 3D canvas only captures touch in orbit mode (47f74e7)', () => {
  void it('lets the page scroll vertically over the canvas outside overview', () => {
    property(
      'touch action follows the camera mode',
      (source) => source.pick(['follow', 'trackside', 'overview', source.string(0, 10, 'abcdefghijklmnopqrstuvwxyz')]),
      (mode) => assert.equal(canvasTouchAction(mode), mode === 'overview' ? 'none' : 'pan-y'),
    );
  });
});
