import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { property, type Source } from '../../shared/testing/property.ts';
import { gridIndices, TrackPath } from '../src/lib/track.ts';
import type { Segment } from '../src/lib/types.ts';
import { canvasTouchAction, isSoftwareRenderer, TierGovernor } from '../src/race/viewport.ts';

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
