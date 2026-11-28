import * as THREE from 'three';
import type { Vec3 } from '../kit';
import { smooth, type NamedLoftOptions, type NamedRing, type NamedWeights, type RigBuilder } from './rig';

export function chainWeights(first: string, joints: [number, string][], t: number, soft = 1): Record<string, number> {
  const out: Record<string, number> = {};
  let carried = 1;
  let name = first;
  for (let k = 0; k < joints.length; k += 1) {
    const at = joints[k][0];
    const before = k > 0 ? at - joints[k - 1][0] : k + 1 < joints.length ? joints[k + 1][0] - at : 1;
    const after = k + 1 < joints.length ? joints[k + 1][0] - at : before;
    const half = Math.max(1e-4, 0.5 * soft * Math.min(before, after));
    const passed = smooth(at - half, at + half, t);
    const weight = carried * (1 - passed);
    if (weight > 1e-4) out[name] = weight;
    carried *= passed;
    name = joints[k][1];
  }
  if (carried > 1e-4) out[name] = carried;
  return out;
}

export type Section = { z: number; y: number; rx: number; ry: number; down?: number };

const catmull = (a: number, b: number, c: number, d: number, t: number) =>
  0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t);

const clampTo = (value: number, x: number, y: number) => Math.max(Math.min(x, y), Math.min(Math.max(x, y), value));

export class Profile {
  constructor(readonly sections: Section[]) {}

  at(z: number): Required<Section> {
    const s = this.sections;
    const n = s.length;
    let i = 0;
    while (i < n - 2 && z > s[i + 1].z) i += 1;
    const t = Math.max(0, Math.min(1, (z - s[i].z) / (s[i + 1].z - s[i].z)));
    const a = s[Math.max(0, i - 1)];
    const b = s[i];
    const c = s[i + 1];
    const d = s[Math.min(n - 1, i + 2)];
    return {
      z,
      y: catmull(a.y, b.y, c.y, d.y, t),
      rx: clampTo(catmull(a.rx, b.rx, c.rx, d.rx, t), b.rx, c.rx),
      ry: clampTo(catmull(a.ry, b.ry, c.ry, d.ry, t), b.ry, c.ry),
      down: clampTo(
        catmull(a.down ?? a.ry, b.down ?? b.ry, c.down ?? c.ry, d.down ?? d.ry, t),
        b.down ?? b.ry,
        c.down ?? c.ry,
      ),
    };
  }

  top(z: number): number {
    const s = this.at(z);
    return s.y + s.ry;
  }

  point(z: number, angle: number, inflate = 0): Vec3 {
    const s = this.at(z);
    const sin = Math.sin(angle);
    return [(s.rx + inflate) * Math.cos(angle), s.y + ((sin >= 0 ? s.ry : s.down) + inflate) * sin, z];
  }

  ring(z: number, inflate: number, w?: NamedWeights): NamedRing {
    const s = this.at(z);
    return { p: [0, s.y, z], rx: s.rx + inflate, ry: s.ry + inflate, down: s.down + inflate, w };
  }
}

export type FoilStation = { p: Vec3; chord: number; thick: number; w?: NamedWeights; c?: THREE.ColorRepresentation };

export function foil(
  builder: RigBuilder,
  stations: FoilStation[],
  options: NamedLoftOptions = {},
): THREE.BufferGeometry {
  return builder.loft(
    stations.map((s) => ({ p: s.p, rx: s.chord / 2, ry: s.thick / 2, w: s.w, c: s.c })),
    { segments: 8, sub: 3, ...options },
  );
}

export function revise(
  geometry: THREE.BufferGeometry,
  visit: (position: THREE.Vector3, color: THREE.Color, detail: number) => number,
): THREE.BufferGeometry {
  const position = geometry.getAttribute('position');
  const color = geometry.getAttribute('color');
  const detail = geometry.getAttribute('detail');
  const p = new THREE.Vector3();
  const c = new THREE.Color();
  for (let i = 0; i < position.count; i += 1) {
    p.fromBufferAttribute(position, i);
    c.fromBufferAttribute(color, i);
    detail.setX(i, visit(p, c, detail.getX(i)));
    color.setXYZ(i, c.r, c.g, c.b);
  }
  return geometry;
}

export function quatAbout(out: THREE.Quaternion, x: number, y: number, z: number, angle: number): THREE.Quaternion {
  const half = angle / 2;
  const s = Math.sin(half);
  return out.set(x * s, y * s, z * s, Math.cos(half));
}
