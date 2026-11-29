import * as THREE from 'three';
import { gridIndices, type TrackPath } from '../lib/track';
import { acacia, broadleaf, bush, cactus, conifer, grassTuft, palm, rock, swayMaterial } from './foliage';
import { bufferGeometry, extendShader, fbm2, noise2 } from './kit';
import { addMacroVariation, surfaceMaterial, surfaceTextures } from './textures';

export type LandVenue = {
  group: THREE.Group;
  update: (time: number) => void;
  setDetail: (detail: number) => void;
};

type Theme = {
  ground: string;
  track: string;
  trackTint: string;
  groundTint: string;
  farTint: string;
  rockTint: string;
  peakTint: string;
  rolling: number;
  mountains: number;
  ridged: number;
  terrace: number;
  peakLine: number;
  lake: string | null;
  lakeRoughness: number;
  shoreTint: string;
  tufts: number;
  tuftHeight: number;
  tuftLight: string;
  tuftDark: string;
  stripes: number;
  lineOpacity: number;
};

const BASE = {
  ground: 'GRASS',
  trackTint: '#ffffff',
  groundTint: '#ffffff',
  terrace: 0,
  lake: null,
  tufts: 0,
  tuftHeight: 0.2,
  tuftLight: '#ffffff',
  tuftDark: '#ffffff',
  stripes: 0,
  lineOpacity: 0.5,
};

const THEMES: Record<string, Omit<Theme, keyof typeof BASE> & Partial<Theme>> = {
  GRASS: {
    track: 'TURF',
    groundTint: '#f2f4ea',
    farTint: '#b9cfa0',
    rockTint: '#b7a892',
    peakTint: '#c9c4b6',
    rolling: 16,
    mountains: 85,
    ridged: 0.25,
    peakLine: 0.82,
    lake: '#3c6f86',
    lakeRoughness: 0.05,
    shoreTint: '#d8cfa0',
    tufts: 14000,
    tuftLight: '#5c9238',
    tuftDark: '#234a1b',
    stripes: 0.085,
    lineOpacity: 0.42,
  },
  SAND: {
    ground: 'SAND',
    track: 'SAND',
    trackTint: '#d2c4ae',
    farTint: '#f0d9b0',
    rockTint: '#b06a44',
    peakTint: '#a85a3a',
    rolling: 9,
    mountains: 60,
    ridged: 0.1,
    terrace: 0.8,
    peakLine: 0.5,
    lake: '#2f8fa0',
    lakeRoughness: 0.04,
    shoreTint: '#8fae62',
  },
  DIRT: {
    track: 'DIRT',
    groundTint: '#e9cf9a',
    farTint: '#d9b98a',
    rockTint: '#c98a5c',
    peakTint: '#b86f48',
    rolling: 12,
    mountains: 95,
    ridged: 0.3,
    terrace: 1,
    peakLine: 0.45,
    lakeRoughness: 0.1,
    shoreTint: '#c9a878',
    tufts: 6000,
    tuftLight: '#8f9448',
    tuftDark: '#4a5226',
  },
  MUD: {
    track: 'MUD',
    groundTint: '#b9cfa2',
    farTint: '#8fb08a',
    rockTint: '#6f7a5c',
    peakTint: '#5f7a5a',
    rolling: 10,
    mountains: 55,
    ridged: 0.15,
    peakLine: 0.9,
    lake: '#4f5a3c',
    lakeRoughness: 0.08,
    shoreTint: '#6a5a40',
    tufts: 9000,
    tuftHeight: 0.36,
    tuftLight: '#6f9a40',
    tuftDark: '#2a4a1c',
    lineOpacity: 0.28,
  },
  ICE: {
    ground: 'SNOW',
    track: 'ICE',
    farTint: '#eef4fa',
    rockTint: '#6f7480',
    peakTint: '#ffffff',
    rolling: 7,
    mountains: 140,
    ridged: 0.75,
    peakLine: 0.3,
    lake: '#9fc6dc',
    lakeRoughness: 0.12,
    shoreTint: '#e6f0f6',
    lineOpacity: 0.6,
  },
};

type Scenery = [(seed: number) => THREE.BufferGeometry, [number, number] | null, number][];

const SCENERY: Record<string, Scenery> = {
  SAND: [
    [palm, [0.02, 2], 1],
    [acacia, [0.012, 2.5], 1],
    [cactus, null, 0.9],
    [(seed) => rock(seed, '#c9a27a'), null, 1.6],
  ],
  ICE: [
    [(seed) => conifer(seed, '#3f6a4c', '#1c3a2c', 0.85), [0.008, 2], 1],
    [(seed) => conifer(seed, '#4a7556', '#20402f', 0.6), [0.008, 2], 0.8],
    [(seed) => rock(seed, '#dfe8ef'), null, 1.8],
    [(seed) => rock(seed, '#8d94a0'), null, 1.4],
  ],
  DIRT: [
    [acacia, [0.012, 2.5], 1.1],
    [(seed) => conifer(seed, '#5f7a3c', '#33482a', 0), [0.008, 2], 0.85],
    [(seed) => bush(seed, '#9a9a4c', '#55602c'), [0.01, 0.3], 1],
    [(seed) => rock(seed, '#b98a62'), null, 1.9],
  ],
  MUD: [
    [(seed) => broadleaf(seed, '#4f8a35', '#1d3f1a'), [0.014, 2], 1.25],
    [palm, [0.02, 2], 1],
    [(seed) => bush(seed, '#5f9a3a', '#234a1c'), [0.012, 0.3], 1.3],
    [(seed) => rock(seed, '#6f7566'), null, 1.5],
  ],
  GRASS: [
    [(seed) => broadleaf(seed, '#5a8f36', '#1b3a17'), [0.014, 2], 1.1],
    [(seed) => conifer(seed, '#3f6f35', '#16301b', 0), [0.008, 2], 0.9],
    [(seed) => bush(seed, '#5f9038', '#234a1c'), [0.012, 0.3], 1],
    [(seed) => rock(seed, '#9c9a92'), null, 1.3],
  ],
};

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function ribbon(
  track: TrackPath,
  offsets: number[],
  lifts: number[],
  step: number,
  tile: number,
  paint?: (out: THREE.Color, s: number, column: number) => void,
): THREE.BufferGeometry {
  const position: number[] = [];
  const uv: number[] = [];
  const colors: number[] = [];
  const columns = offsets.length;
  const p = { x: 0, y: 0, z: 0 };
  const color = new THREE.Color();
  const samples = track.samples(step);
  samples.forEach((s) => {
    offsets.forEach((offset, c) => {
      track.point(s, offset, p);
      position.push(p.x, p.y + lifts[c], p.z);
      uv.push(offset / tile, s / tile);
      color.setRGB(1, 1, 1);
      paint?.(color, s, c);
      colors.push(color.r, color.g, color.b);
    });
  });
  const geometry = bufferGeometry({ position, uv, color: colors }, gridIndices(samples.length, columns, track.winding));
  geometry.computeVertexNormals();
  return geometry;
}

export type TrackLocation = { distance: number; edge: number; lateral: number; inside: boolean; y: number };

const SHADOW_REACH = 30;
const TUFT_CHUNK = 50;
const TUFT_SCALE = 1.12;
const LEAF = 8;
const BLEND_EXACT = 48;

export class TrackLocator {
  private readonly n: number;
  private readonly elevated: boolean;
  private readonly mid: number;
  private readonly half: number;
  private readonly xs: Float64Array;
  private readonly ys: Float64Array;
  private readonly zs: Float64Array;
  private readonly nxs: Float64Array;
  private readonly nzs: Float64Array;
  private readonly leaves: number;
  private readonly minX: Float64Array;
  private readonly maxX: Float64Array;
  private readonly minZ: Float64Array;
  private readonly maxZ: Float64Array;
  private readonly centreX: Float64Array;
  private readonly centreZ: Float64Array;
  private readonly meanY: Float64Array;
  private readonly counts: Float64Array;
  private readonly groups: number;
  private readonly groupMinX: Float64Array;
  private readonly groupMaxX: Float64Array;
  private readonly groupMinZ: Float64Array;
  private readonly groupMaxZ: Float64Array;
  private readonly lowX: number;
  private readonly highX: number;
  private readonly lowZ: number;
  private readonly highZ: number;
  private readonly rows: number;
  private readonly rowStarts: Int32Array;
  private readonly rowLeaves: Int32Array;
  private readonly slack: number;
  private last = 0;

  constructor(track: TrackPath) {
    this.elevated = track.maxY > 0.05;
    const samples = track.samples(2);
    const n = samples.length;
    this.n = n;
    this.xs = new Float64Array(n + 1);
    this.ys = new Float64Array(n + 1);
    this.zs = new Float64Array(n + 1);
    this.nxs = new Float64Array(n);
    this.nzs = new Float64Array(n);
    const { xs, ys, zs } = this;
    samples.forEach((s, i) => {
      const f = track.frame(s);
      xs[i] = f.x;
      ys[i] = f.y;
      zs[i] = f.z;
      this.nxs[i] = f.nx;
      this.nzs[i] = f.nz;
    });
    xs[n] = xs[0];
    ys[n] = ys[0];
    zs[n] = zs[0];
    this.mid = (track.innerOffset() + track.outerOffset()) / 2;
    this.half = (track.outerOffset() - track.innerOffset()) / 2;
    this.slack = 1e-6 * (1 + Math.max(Math.abs(track.minX), Math.abs(track.maxX)));

    const leaves = Math.ceil(n / LEAF);
    this.leaves = leaves;
    const minX = new Float64Array(leaves).fill(Infinity);
    const maxX = new Float64Array(leaves).fill(-Infinity);
    const minZ = new Float64Array(leaves).fill(Infinity);
    const maxZ = new Float64Array(leaves).fill(-Infinity);
    const centreX = new Float64Array(leaves);
    const centreZ = new Float64Array(leaves);
    const meanY = new Float64Array(leaves);
    const counts = new Float64Array(leaves);
    this.minX = minX;
    this.maxX = maxX;
    this.minZ = minZ;
    this.maxZ = maxZ;
    this.centreX = centreX;
    this.centreZ = centreZ;
    this.meanY = meanY;
    this.counts = counts;
    for (let l = 0; l < leaves; l += 1) {
      const from = l * LEAF;
      const to = Math.min(n, from + LEAF);
      for (let k = from; k <= to; k += 1) {
        minX[l] = Math.min(minX[l], xs[k]);
        maxX[l] = Math.max(maxX[l], xs[k]);
        minZ[l] = Math.min(minZ[l], zs[k]);
        maxZ[l] = Math.max(maxZ[l], zs[k]);
      }
      counts[l] = to - from;
      for (let k = from; k < to; k += 1) {
        centreX[l] += xs[k] / counts[l];
        centreZ[l] += zs[k] / counts[l];
        meanY[l] += ys[k] / counts[l];
      }
    }

    const groups = Math.ceil(leaves / LEAF);
    this.groups = groups;
    this.groupMinX = new Float64Array(groups).fill(Infinity);
    this.groupMaxX = new Float64Array(groups).fill(-Infinity);
    this.groupMinZ = new Float64Array(groups).fill(Infinity);
    this.groupMaxZ = new Float64Array(groups).fill(-Infinity);
    for (let l = 0; l < leaves; l += 1) {
      const g = Math.floor(l / LEAF);
      this.groupMinX[g] = Math.min(this.groupMinX[g], minX[l]);
      this.groupMaxX[g] = Math.max(this.groupMaxX[g], maxX[l]);
      this.groupMinZ[g] = Math.min(this.groupMinZ[g], minZ[l]);
      this.groupMaxZ[g] = Math.max(this.groupMaxZ[g], maxZ[l]);
    }
    this.lowX = Math.min(...this.groupMinX);
    this.highX = Math.max(...this.groupMaxX);
    this.lowZ = Math.min(...this.groupMinZ);
    this.highZ = Math.max(...this.groupMaxZ);
    this.rows = Math.max(1, Math.min(64, Math.ceil((this.highZ - this.lowZ) / 8)));
    this.rowStarts = new Int32Array(this.rows + 1);
    const rowLeaves: number[] = [];
    for (let r = 0; r < this.rows; r += 1) {
      for (let l = 0; l < leaves; l += 1) if (this.row(minZ[l]) <= r && this.row(maxZ[l]) >= r) rowLeaves.push(l);
      this.rowStarts[r + 1] = rowLeaves.length;
    }
    this.rowLeaves = Int32Array.from(rowLeaves);
  }

  private row(z: number): number {
    const span = this.highZ - this.lowZ || 1;
    return Math.min(this.rows - 1, Math.max(0, Math.floor(((z - this.lowZ) / span) * this.rows)));
  }

  private blend(x: number, z: number): number {
    const { xs, ys, zs, centreX, centreZ, meanY, counts } = this;
    const exact = BLEND_EXACT * BLEND_EXACT;
    let weight = 0;
    let weighted = 0;
    for (let l = 0; l < this.leaves; l += 1) {
      const gx = x - centreX[l];
      const gz = z - centreZ[l];
      const dc = gx * gx + gz * gz;
      if (dc > exact) {
        const w = counts[l] / (dc * dc + 1);
        weight += w;
        weighted += w * meanY[l];
        continue;
      }
      const to = Math.min(this.n, l * LEAF + LEAF);
      for (let k = l * LEAF; k < to; k += 1) {
        const dx = x - xs[k];
        const dz = z - zs[k];
        const d = dx * dx + dz * dz;
        const w = 1 / (d * d + 1);
        weight += w;
        weighted += w * ys[k];
      }
    }
    return weighted / weight;
  }

  private nearest(x: number, z: number): number {
    const { xs, zs, minX, maxX, minZ, maxZ, groupMinX, groupMaxX, groupMinZ, groupMaxZ } = this;
    let nearest = this.last;
    let best = (x - xs[nearest]) ** 2 + (z - zs[nearest]) ** 2;
    for (let g = 0; g < this.groups; g += 1) {
      const hx = Math.max(groupMinX[g] - x, 0, x - groupMaxX[g]);
      const hz = Math.max(groupMinZ[g] - z, 0, z - groupMaxZ[g]);
      if (hx * hx + hz * hz > best) continue;
      const end = Math.min(this.leaves, g * LEAF + LEAF);
      for (let l = g * LEAF; l < end; l += 1) {
        const gx = Math.max(minX[l] - x, 0, x - maxX[l]);
        const gz = Math.max(minZ[l] - z, 0, z - maxZ[l]);
        if (gx * gx + gz * gz > best) continue;
        const to = Math.min(this.n, l * LEAF + LEAF);
        for (let k = l * LEAF; k < to; k += 1) {
          const dx = x - xs[k];
          const dz = z - zs[k];
          const d = dx * dx + dz * dz;
          if (d < best || (d === best && k < nearest)) {
            best = d;
            nearest = k;
          }
        }
      }
    }
    this.last = nearest;
    return nearest;
  }

  private crossings(x: number, z: number): number {
    const { xs, zs, minX, maxX, minZ, maxZ, rowStarts, rowLeaves, slack } = this;
    if (x < this.lowX - slack || x > this.highX + slack || z < this.lowZ || z >= this.highZ) return 0;
    const r = this.row(z);
    let crossings = 0;
    for (let c = rowStarts[r]; c < rowStarts[r + 1]; c += 1) {
      const l = rowLeaves[c];
      if (z < minZ[l] || z >= maxZ[l] || x > maxX[l] + slack) continue;
      const left = x < minX[l] - slack;
      const to = Math.min(this.n, l * LEAF + LEAF);
      for (let k = l * LEAF; k < to; k += 1) {
        if (zs[k] > z === zs[k + 1] > z) continue;
        if (left || x < ((xs[k + 1] - xs[k]) * (z - zs[k])) / (zs[k + 1] - zs[k]) + xs[k]) crossings += 1;
      }
    }
    return crossings;
  }

  locate(x: number, z: number): TrackLocation {
    const k = this.nearest(x, z);
    const dx = x - this.xs[k];
    const dz = z - this.zs[k];
    const lateral = dx * this.nxs[k] + dz * this.nzs[k];
    return {
      distance: Math.sqrt(dx * dx + dz * dz),
      edge: Math.max(0, Math.abs(lateral - this.mid) - this.half),
      lateral,
      inside: this.crossings(x, z) % 2 === 1,
      y: this.elevated ? this.blend(x, z) : this.ys[k],
    };
  }
}

export function trackLocator(track: TrackPath): (x: number, z: number) => TrackLocation {
  const locator = new TrackLocator(track);
  return (x, z) => locator.locate(x, z);
}

type Placement = { x: number; y: number; z: number; scale: number; rot: number; near: boolean };

function place<T extends THREE.Object3D>(parent: THREE.Object3D, object: T, cast = false, receive = true): T {
  object.castShadow = cast;
  object.receiveShadow = receive;
  parent.add(object);
  return object;
}

function bound(mesh: THREE.InstancedMesh, pad: number): void {
  mesh.computeBoundingSphere();
  if (mesh.boundingSphere) mesh.boundingSphere.radius += pad;
}

function chunked(
  group: THREE.Group,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  keys: string[],
  matrices: Float32Array,
  colors: Float32Array,
  cast: (key: string) => boolean,
): THREE.InstancedMesh[] {
  const lists = new Map<string, number[]>();
  keys.forEach((key, i) => {
    const list = lists.get(key);
    if (list) list.push(i);
    else lists.set(key, [i]);
  });
  const color = new THREE.Color();
  return [...lists].map(([key, list]) => {
    const mesh = new THREE.InstancedMesh(geometry, material, list.length);
    list.forEach((source, i) => {
      mesh.instanceMatrix.array.set(matrices.subarray(source * 16, source * 16 + 16), i * 16);
      mesh.setColorAt(i, color.fromArray(colors, source * 3));
    });
    bound(mesh, 1);
    return place(group, mesh, cast(key));
  });
}

function scatterInstances(
  group: THREE.Group,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  placements: Placement[],
  random: () => number,
  jitter: number,
  chunk: (placement: Placement) => string,
): THREE.InstancedMesh[] {
  if (!placements.length) {
    geometry.dispose();
    return [];
  }
  const matrices = new Float32Array(placements.length * 16);
  const colors = new Float32Array(placements.length * 3);
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const color = new THREE.Color();
  placements.forEach((placement, i) => {
    euler.set((random() - 0.5) * 0.08, placement.rot, (random() - 0.5) * 0.08);
    quaternion.setFromEuler(euler);
    position.set(placement.x, placement.y, placement.z);
    scale.set(placement.scale, placement.scale * (0.9 + random() * 0.25), placement.scale);
    matrix.compose(position, quaternion, scale).toArray(matrices, i * 16);
    const v = 1 - jitter + random() * jitter * 2;
    color.setRGB(v * (1 + (random() - 0.5) * jitter), v, v * (1 + (random() - 0.5) * jitter)).toArray(colors, i * 3);
  });
  const keys = placements.map(chunk);
  return chunked(group, geometry, material, keys, matrices, colors, (key) => key.startsWith('near'));
}

export function buildLandVenue(track: TrackPath, surface: string, random: () => number, seedText: string): LandVenue {
  const theme: Theme = { ...BASE, ...(THEMES[surface] ?? THEMES.GRASS) };
  const group = new THREE.Group();
  const time = { value: 0 };
  const size = track.size;
  const cx = track.centerX;
  const cz = track.centerZ;
  let seed = 0;
  for (const char of seedText) seed = (seed * 31 + char.charCodeAt(0)) % 100000;
  const elevated = track.maxY > 0.05;
  const bed = elevated ? -0.5 : -0.12;

  const inner = track.innerOffset();
  const outer = track.outerOffset();
  const locate = trackLocator(track);

  let lake: { x: number; z: number; rx: number; rz: number; rot: number } | null = null;
  if (theme.lake) {
    let best = { x: 0, z: 0, d: 0 };
    for (let i = 0; i < 60; i += 1) {
      const x = track.minX + (track.maxX - track.minX) * (0.2 + 0.6 * random());
      const z = track.minZ + (track.maxZ - track.minZ) * (0.2 + 0.6 * random());
      const info = locate(x, z);
      if (info.inside && info.distance > best.d) best = { x, z, d: info.distance };
    }
    const radius = Math.min(46, best.d - 26);
    if (radius > 12 && !elevated)
      lake = { x: best.x, z: best.z, rx: radius * 1.35, rz: radius * 0.8, rot: random() * Math.PI };
  }
  const lakeDepth = (x: number, z: number) => {
    if (!lake) return 0;
    const c = Math.cos(lake.rot);
    const s = Math.sin(lake.rot);
    const dx = x - lake.x;
    const dz = z - lake.z;
    const u = (dx * c + dz * s) / lake.rx;
    const v = (-dx * s + dz * c) / lake.rz;
    const wobble = 1 + (noise2(x * 0.08, z * 0.08, seed) - 0.5) * 0.35;
    return Math.sqrt(u * u + v * v) / wobble;
  };

  const hills = (x: number, z: number, away: number) => {
    const rolling = (fbm2(x / 210 + seed, z / 210, 4, seed) - 0.35) * theme.rolling * smooth(30, 170, away);
    const r = Math.hypot(x - cx, z - cz);
    const raw = fbm2(x / 520 + 9, z / 520 + seed, 5, seed + 5);
    const ridge = 1 - Math.abs(fbm2(x / 380 + 31, z / 380, 5, seed + 9) * 2 - 1);
    let m = raw * (1 - theme.ridged) + ridge * ridge * theme.ridged;
    if (theme.terrace) {
      const steps = m * 5;
      const whole = Math.floor(steps);
      m = (whole + smooth(0.55, 0.85, steps - whole) * theme.terrace + (steps - whole) * (1 - theme.terrace)) / 5;
    }
    const ring = smooth(size * 0.95, size * 2.3, r) * smooth(60, 260, away);
    return rolling + m * theme.mountains * ring;
  };

  const heightAt = (x: number, z: number) => {
    const info = locate(x, z);
    const away = info.inside ? 0 : info.edge;
    let h = info.y + bed + hills(x, z, away);
    if (info.inside) h += (fbm2(x / 60, z / 60, 3, seed + 77) - 0.5) * 1.6 * smooth(10, 40, info.edge);
    if (lake) h -= smooth(0.86, 0.5, lakeDepth(x, z)) * 2.2;
    return h;
  };

  const groundTint = new THREE.Color(theme.groundTint);
  const farTint = new THREE.Color(theme.farTint);
  const rockTint = new THREE.Color(theme.rockTint);
  const peakTint = new THREE.Color(theme.peakTint);
  const shoreTint = new THREE.Color(theme.shoreTint);
  const groundKind = surfaceTextures(theme.ground);
  const cells = 230;
  const extent = size * 2.7;
  const ground = new THREE.PlaneGeometry(2, 2, cells, cells);
  ground.rotateX(-Math.PI / 2);
  const gp = ground.getAttribute('position');
  const guv = ground.getAttribute('uv');
  const heights = new Float32Array(gp.count);
  for (let i = 0; i < gp.count; i += 1) {
    const u = gp.getX(i);
    const v = gp.getZ(i);
    const x = cx + Math.sign(u) * Math.abs(u) ** 1.6 * extent;
    const z = cz + Math.sign(v) * Math.abs(v) ** 1.6 * extent;
    const h = heightAt(x, z);
    heights[i] = h;
    gp.setXYZ(i, x, h, z);
    guv.setXY(i, x / groundKind.tile, z / groundKind.tile);
  }
  ground.computeVertexNormals();
  const gn = ground.getAttribute('normal');
  const gcolors = new Float32Array(gp.count * 3);
  const color = new THREE.Color();
  for (let i = 0; i < gp.count; i += 1) {
    const x = gp.getX(i);
    const z = gp.getZ(i);
    const h = heights[i];
    const steep = 1 - gn.getY(i);
    const r = Math.hypot(x - cx, z - cz);
    color.copy(groundTint).lerp(farTint, smooth(size * 0.6, size * 2, r));
    const patch = fbm2(x / 45, z / 45, 3, seed + 21);
    color.multiplyScalar(0.86 + patch * 0.3);
    const height01 = h / Math.max(1, theme.mountains);
    color.lerp(rockTint, smooth(0.12, 0.34, steep + (patch - 0.5) * 0.1));
    color.lerp(
      peakTint,
      smooth(theme.peakLine, theme.peakLine + 0.25, height01 + (patch - 0.5) * 0.2) *
        (1 - smooth(0.3, 0.55, steep) * 0.6),
    );
    if (lake) color.lerp(shoreTint, smooth(1.45, 1.1, lakeDepth(x, z)) * 0.6);
    gcolors.set([color.r, color.g, color.b], i * 3);
  }
  ground.setAttribute('color', new THREE.BufferAttribute(gcolors, 3));
  const groundMaterial = surfaceMaterial(theme.ground, { vertexColors: true });
  addMacroVariation(groundMaterial);
  place(group, new THREE.Mesh(ground, groundMaterial));

  if (lake) {
    const basin = lake;
    const contour = (level: number, y: number) => {
      const points: THREE.Vector3[] = [];
      const c = Math.cos(basin.rot);
      const s = Math.sin(basin.rot);
      for (let i = 0; i < 72; i += 1) {
        const a = (i / 72) * Math.PI * 2;
        let radius = level;
        for (let k = 0; k < 4; k += 1) {
          const u = Math.cos(a) * radius * basin.rx;
          const v = Math.sin(a) * radius * basin.rz;
          const x = basin.x + u * c - v * s;
          const z = basin.z + u * s + v * c;
          radius = level * (1 + (noise2(x * 0.08, z * 0.08, seed) - 0.5) * 0.35);
        }
        const u = Math.cos(a) * radius * basin.rx;
        const v = Math.sin(a) * radius * basin.rz;
        points.push(new THREE.Vector3(basin.x + u * c - v * s, y, basin.z + u * s + v * c));
      }
      return points;
    };
    const fan = (rings: THREE.Vector3[][], fill: boolean) => {
      const position = rings.flat().flatMap((point) => [point.x, point.y, point.z]);
      const index: number[] = [];
      const n = rings[0].length;
      for (let r = 0; r < rings.length - 1; r += 1) {
        for (let i = 0; i < n; i += 1) {
          const a = r * n + i;
          const b = r * n + ((i + 1) % n);
          index.push(a, b, a + n, b, b + n, a + n);
        }
      }
      if (fill) {
        const centre = position.length / 3;
        position.push(basin.x, rings[rings.length - 1][0].y, basin.z);
        const base = (rings.length - 1) * n;
        for (let i = 0; i < n; i += 1) index.push(base + i, base + ((i + 1) % n), centre);
      }
      const uv = position.filter((_, i) => i % 3 !== 1).map((v) => v / 4);
      const geometry = bufferGeometry({ position, uv }, index);
      geometry.computeVertexNormals();
      const normal = geometry.getAttribute('normal');
      if (normal.getY(0) < 0) geometry.setIndex(index.map((_, i) => index[i - (i % 3) + [0, 2, 1][i % 3]]));
      geometry.computeVertexNormals();
      return geometry;
    };
    const shore = fan([contour(1.16, bed + 0.02), contour(1.02, bed + 0.05), contour(0.9, bed - 0.14)], false);
    place(
      group,
      new THREE.Mesh(shore, surfaceMaterial(surface === 'ICE' ? 'SNOW' : 'SAND', { color: theme.shoreTint })),
    );
    const water = new THREE.Mesh(
      fan([contour(0.97, bed - 0.03)], true),
      new THREE.MeshPhysicalMaterial({
        color: theme.lake ?? '#3c6f86',
        roughness: theme.lakeRoughness,
        metalness: 0,
        envMapIntensity: 1.4,
        normalMap: surfaceTextures('PLAIN').normalMap,
        normalScale: new THREE.Vector2(0.12, 0.12),
      }),
    );
    place(group, water);
  }

  const vergeMaterial = surfaceMaterial(theme.ground, { vertexColors: true });
  addMacroVariation(vergeMaterial);
  const vergePaint = (out: THREE.Color, s: number, column: number) => {
    out.copy(groundTint).multiplyScalar(0.92 + noise2(s / 9, column * 3.1, seed) * 0.16);
  };
  const drop = elevated ? -1 : -0.4;
  const verge = (offsets: number[], lifts: number[]) =>
    place(group, new THREE.Mesh(ribbon(track, offsets, lifts, 2, groundKind.tile, vergePaint), vergeMaterial));
  verge([outer, outer + 2, outer + 6, outer + 11], [0.035, 0.03, 0, drop]);
  verge([inner - 9, inner - 5, inner - 2, inner], [drop, 0, 0.03, 0.035]);

  const trackKind = surfaceTextures(theme.track);
  const trackTint = new THREE.Color(theme.trackTint);
  const columns = 9;
  const offsets = Array.from({ length: columns }, (_, i) => inner + ((outer - inner) * i) / (columns - 1));
  const trackGeometry = ribbon(
    track,
    offsets,
    offsets.map(() => 0.04),
    1,
    trackKind.tile,
    (out, s, column) => {
      out.copy(trackTint);
      if (theme.stripes) out.multiplyScalar(1 + (Math.floor(s / 9) % 2 ? theme.stripes : -theme.stripes));
      const wear = noise2(s / 14, column * 0.9, seed + 3);
      out.multiplyScalar(0.93 + wear * 0.14 - (column < 3 ? 0.04 : 0));
    },
  );
  const trackMaterial = surfaceMaterial(theme.track, {
    vertexColors: true,
    envMapIntensity: surface === 'ICE' ? 1.2 : surface === 'MUD' ? 0.55 : 1,
  });
  addMacroVariation(trackMaterial, 0.05, 0.5);
  place(group, new THREE.Mesh(trackGeometry, trackMaterial));

  const lineMaterial = new THREE.MeshStandardMaterial({
    color: surface === 'ICE' ? '#2f5f9a' : '#f6f4ec',
    roughness: 0.9,
    transparent: true,
    opacity: theme.lineOpacity,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  for (let lane = 1; lane < track.lanes; lane += 1) {
    const offset = track.laneOffset(lane) + 0.7;
    place(group, new THREE.Mesh(ribbon(track, [offset - 0.045, offset + 0.045], [0.05, 0.05], 1.5, 1), lineMaterial));
  }

  const railMaterial = new THREE.MeshStandardMaterial({ color: '#f4f3ee', roughness: 0.35, metalness: 0 });
  const railSamples = track.samples(2.5).slice(0, -1);
  const p = { x: 0, y: 0, z: 0 };
  const up = new THREE.Vector3(0, 1, 0);
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const direction = new THREE.Vector3();
  const position = new THREE.Vector3();
  const unit = new THREE.Vector3(1, 1, 1);
  for (const [lateral, away] of [
    [inner - 0.35, -1],
    [outer + 0.35, 1],
  ]) {
    const points = railSamples.map((s) => {
      track.point(s, lateral, p);
      return new THREE.Vector3(p.x, p.y + 1.02, p.z);
    });
    const curve = new THREE.CatmullRomCurve3(points, true, 'centripetal');
    place(
      group,
      new THREE.Mesh(new THREE.TubeGeometry(curve, points.length * 2, 0.05, 6, true), railMaterial),
      true,
      false,
    );
    const postSamples = track.samples(3.2).slice(0, -1);
    const posts = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.028, 0.034, 1.12, 6),
      railMaterial,
      postSamples.length,
    );
    postSamples.forEach((s, i) => {
      const f = track.frame(s);
      const topX = f.x + f.nx * lateral;
      const topZ = f.z + f.nz * lateral;
      const footX = f.x + f.nx * (lateral + away * 0.42);
      const footZ = f.z + f.nz * (lateral + away * 0.42);
      direction.set(topX - footX, 1.0, topZ - footZ).normalize();
      quaternion.setFromUnitVectors(up, direction);
      position.set((topX + footX) / 2, f.y + 0.5, (topZ + footZ) / 2);
      matrix.compose(position, quaternion, unit);
      posts.setMatrixAt(i, matrix);
    });
    place(group, posts, true, false);
  }

  const straights = track.ranges.filter((range) => range.type !== 'CURVE');
  const longest = straights.toSorted((a, b) => b.end - b.start - (a.end - a.start))[0] ?? track.ranges[0];
  let stand: { x: number; z: number; radius: number } | null = null;
  let crowd: { bodies: THREE.InstancedMesh; heads: THREE.InstancedMesh; total: number } | null = null;
  if (longest) {
    const length = Math.min(96, (longest.end - longest.start) * 0.8);
    const frame = track.frame((longest.start + longest.end) / 2);
    const base = outer + 9;
    const tiers = 9;
    const tierDepth = 1.25;
    const tierHeight = 0.62;
    const depth = tiers * tierDepth;
    const standGroup = new THREE.Group();
    standGroup.position.set(frame.x, frame.y + bed, frame.z);
    standGroup.rotation.y = Math.atan2(frame.tx, frame.tz);
    standGroup.scale.x = track.winding;
    const centre = base + depth / 2;
    stand = {
      x: frame.x + frame.nx * centre,
      z: frame.z + frame.nz * centre,
      radius: Math.hypot(length / 2, depth) + 8,
    };

    const profile = new THREE.Shape();
    profile.moveTo(base, 0);
    for (let i = 0; i < tiers; i += 1) {
      profile.lineTo(base + i * tierDepth, (i + 1) * tierHeight + 0.6);
      profile.lineTo(base + (i + 1) * tierDepth, (i + 1) * tierHeight + 0.6);
    }
    const top = tiers * tierHeight + 0.6;
    profile.lineTo(base + depth + 3, top);
    profile.lineTo(base + depth + 3, 0);
    profile.closePath();
    const concrete = surfaceMaterial('PLAIN', { color: '#c9c8c2', roughness: 0.85 });
    const terrace = new THREE.ExtrudeGeometry(profile, { depth: length, bevelEnabled: false, steps: 1 });
    place(standGroup, new THREE.Mesh(terrace, concrete), true).position.z = -length / 2;

    const seatMaterial = new THREE.MeshStandardMaterial({ color: '#1f5a4c', roughness: 0.6 });
    const seats = new THREE.InstancedMesh(new THREE.BoxGeometry(0.5, 0.42, length - 1.2), seatMaterial, tiers);
    for (let i = 0; i < tiers; i += 1) {
      matrix.makeTranslation(base + i * tierDepth + 0.85, (i + 1) * tierHeight + 0.8, 0);
      seats.setMatrixAt(i, matrix);
    }
    place(standGroup, seats);

    const steel = new THREE.MeshStandardMaterial({ color: '#cfd3d6', roughness: 0.62, metalness: 0.15 });
    const roofHeight = top + 5.2;
    const roof = place(standGroup, new THREE.Mesh(new THREE.BoxGeometry(depth + 7, 0.28, length + 4), steel), true);
    roof.position.set(base + depth / 2 - 0.5, roofHeight + 0.6, 0);
    roof.rotation.z = 0.11;
    const fascia = new THREE.Mesh(
      new THREE.BoxGeometry(0.3, 0.9, length + 4),
      new THREE.MeshStandardMaterial({ color: '#b8402c', roughness: 0.5 }),
    );
    fascia.position.set(base - 3.8, roofHeight + 0.1, 0);
    standGroup.add(fascia);
    const columnCount = Math.max(3, Math.round(length / 14));
    const columnsMesh = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.2, 0.24, roofHeight + 1.2, 10),
      steel,
      columnCount * 2,
    );
    for (let i = 0; i < columnCount; i += 1) {
      const z = -length / 2 + (i / (columnCount - 1)) * length;
      matrix.makeTranslation(base + depth + 2.4, (roofHeight + 1.2) / 2, z);
      columnsMesh.setMatrixAt(i * 2, matrix);
      matrix.makeTranslation(base + depth * 0.55, (roofHeight + 0.6) / 2 + top * 0.25, z);
      columnsMesh.setMatrixAt(i * 2 + 1, matrix);
    }
    place(standGroup, columnsMesh, true, false);
    const glass = new THREE.Mesh(
      new THREE.BoxGeometry(0.2, roofHeight - top, length),
      new THREE.MeshPhysicalMaterial({ color: '#20323f', roughness: 0.06, metalness: 0.2, envMapIntensity: 1.5 }),
    );
    glass.position.set(base + depth + 2.9, top + (roofHeight - top) / 2, 0);
    standGroup.add(glass);

    const perRow = Math.floor((length - 1.6) / 0.62);
    const total = tiers * perRow;
    const bodyGeometry = new THREE.CapsuleGeometry(0.2, 0.42, 2, 7);
    const headGeometry = new THREE.SphereGeometry(0.135, 8, 6);
    const cheer = (material: THREE.MeshStandardMaterial) => {
      extendShader(
        material,
        'cheer',
        { uTime: time },
        {
          common: 'uniform float uTime;',
          begin_vertex: [
            'float fan = fract(sin(float(gl_InstanceID) * 12.9898) * 43758.5453);',
            'float hop = max(0.0, sin(uTime * (3.0 + fan * 4.0) + fan * 40.0)) * step(0.55, fan);',
            'transformed.y += hop * 0.16 + sin(uTime * 1.3 + fan * 30.0) * 0.015;',
            'transformed.x += sin(uTime * 0.9 + fan * 17.0) * 0.02;',
          ].join('\n'),
        },
      );
      return material;
    };
    const bodies = new THREE.InstancedMesh(
      bodyGeometry,
      cheer(new THREE.MeshStandardMaterial({ roughness: 0.85 })),
      total,
    );
    const heads = new THREE.InstancedMesh(
      headGeometry,
      cheer(new THREE.MeshStandardMaterial({ roughness: 0.7 })),
      total,
    );
    const shirts = [
      '#d6453d',
      '#f1ede2',
      '#3f6ea5',
      '#f2b632',
      '#2f8f7f',
      '#e2764c',
      '#6d4bb5',
      '#1f2a37',
      '#c7d2da',
      '#7fa650',
      '#e38fb1',
      '#32373d',
    ];
    const skins = ['#e9c4a1', '#c98f66', '#8d5b3c', '#f3d6bd', '#a87048', '#5f3d28'];
    let count = 0;
    for (let i = 0; i < tiers; i += 1) {
      for (let k = 0; k < perRow; k += 1) {
        if (random() < 0.17) continue;
        const x = base + i * tierDepth + 0.8 + (random() - 0.5) * 0.12;
        const y = (i + 1) * tierHeight + 1.32 + (random() < 0.3 ? 0.3 : 0);
        const z = -length / 2 + 0.8 + k * 0.62 + (random() - 0.5) * 0.1;
        const tall = 0.92 + random() * 0.2;
        matrix.makeScale(tall, tall, tall);
        matrix.setPosition(x, y, z);
        bodies.setMatrixAt(count, matrix);
        bodies.setColorAt(count, color.set(shirts[Math.floor(random() * shirts.length)]));
        matrix.setPosition(x - 0.02, y + 0.5 * tall, z);
        heads.setMatrixAt(count, matrix);
        heads.setColorAt(count, color.set(skins[Math.floor(random() * skins.length)]));
        count += 1;
      }
    }
    bodies.count = count;
    heads.count = count;
    crowd = { bodies, heads, total: count };
    bound(bodies, 0.5);
    bound(heads, 0.5);
    place(standGroup, bodies, false, false);
    standGroup.add(heads);

    const flagColors = ['#d6453d', '#f2b632', '#3f6ea5', '#f1ede2', '#2f8f7f'];
    const flagGeometry = new THREE.PlaneGeometry(2.4, 1.3, 10, 4);
    flagGeometry.translate(1.2, 0, 0);
    const poleGeometry = new THREE.CylinderGeometry(0.05, 0.06, 5, 6);
    const flagCount = Math.max(3, Math.round(length / 16));
    for (let i = 0; i < flagCount; i += 1) {
      const z = -length / 2 + (i / (flagCount - 1)) * length;
      const pole = new THREE.Mesh(poleGeometry, steel);
      pole.position.set(base + depth + 2, roofHeight + 3.4, z);
      standGroup.add(pole);
      const flagMaterial = new THREE.MeshStandardMaterial({
        color: flagColors[i % flagColors.length],
        roughness: 0.8,
        side: THREE.DoubleSide,
      });
      extendShader(
        flagMaterial,
        `flag:${i}`,
        { uTime: time },
        {
          common: 'uniform float uTime;',
          begin_vertex: `float flap = position.x / 2.4;\ntransformed.z += sin(position.x * 3.2 - uTime * 6.0 + ${i.toFixed(1)}) * 0.22 * flap;\ntransformed.y += sin(position.x * 2.1 - uTime * 4.0) * 0.07 * flap - flap * flap * 0.25;`,
        },
      );
      const flag = new THREE.Mesh(flagGeometry, flagMaterial);
      flag.position.set(base + depth + 2, roofHeight + 5.1, z);
      flag.rotation.y = -0.9;
      standGroup.add(flag);
    }
    group.add(standGroup);

    const boards = Math.floor(length / 6);
    const boardColors = ['#12355b', '#b8402c', '#f2b632', '#1f5a4c', '#f1ede2'];
    const boardMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(5.6, 0.9, 0.12),
      new THREE.MeshStandardMaterial({ roughness: 0.5 }),
      boards,
    );
    for (let i = 0; i < boards; i += 1) {
      const s = (longest.start + longest.end) / 2 - length / 2 + (i + 0.5) * (length / boards);
      const f = track.frame(s);
      const lateral = outer + 4.4;
      matrix.makeRotationY(Math.atan2(f.tx, f.tz) + Math.PI / 2);
      matrix.setPosition(f.x + f.nx * lateral, f.y + 0.55, f.z + f.nz * lateral);
      boardMesh.setMatrixAt(i, matrix);
      boardMesh.setColorAt(i, color.set(boardColors[i % boardColors.length]));
    }
    place(group, boardMesh, true);
  }

  const thinned: { mesh: THREE.InstancedMesh; total: number; floor: number }[] = [];
  const placements: Placement[][] = [[], [], [], []];
  const target = Math.round(Math.min(700, Math.max(280, size * 2)));
  let guard = 0;
  let placed = 0;
  while (placed < target && guard < target * 40) {
    guard += 1;
    const x = cx + (random() - 0.5) * size * 3.2;
    const z = cz + (random() - 0.5) * size * 3.2;
    const info = locate(x, z);
    const clearance = info.inside ? 14 : 16;
    if (info.edge < clearance) continue;
    if (stand && Math.hypot(x - stand.x, z - stand.z) < stand.radius) continue;
    if (lake && lakeDepth(x, z) < 1.3) continue;
    const grove = fbm2(x / 90 + seed, z / 90, 3, seed + 55);
    if (random() > smooth(0.35, 0.62, grove) + (info.inside ? 0.04 : 0.1)) continue;
    const h = heightAt(x, z);
    if (h > theme.mountains * 0.55) continue;
    const kind = random() < 0.16 ? 3 : random() < 0.14 ? 2 : grove > 0.55 ? 0 : 1;
    placements[kind].push({
      x,
      y: h - 0.05,
      z,
      scale: 0.85 + random() * 0.8,
      rot: random() * Math.PI * 2,
      near: info.edge < SHADOW_REACH,
    });
    placed += 1;
  }

  const foliageMaterial = (amount: number, from: number) =>
    swayMaterial(
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide }),
      time,
      amount,
      from,
      'tree',
    );
  const solidMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92 });
  const treeSeed = seed % 50;
  const cluster = size * 0.8;
  const chunk = (placement: Placement) => {
    const cell = placement.near ? cluster : cluster * 2;
    return `${placement.near ? 'near' : 'far'}:${Math.floor((placement.x - cx) / cell)}:${Math.floor((placement.z - cz) / cell)}`;
  };
  (SCENERY[surface] ?? SCENERY.GRASS).forEach(([build, sway, scale], i) => {
    for (const placement of placements[i]) placement.scale *= scale;
    const material = sway ? foliageMaterial(sway[0], sway[1]) : solidMaterial;
    for (const mesh of scatterInstances(group, build(treeSeed + i + 1), material, placements[i], random, 0.14, chunk))
      thinned.push({ mesh, total: mesh.count, floor: 0.3 });
  });

  const tufts: { mesh: THREE.InstancedMesh; total: number }[] = [];
  if (theme.tufts > 0) {
    const tuftMaterial = swayMaterial(
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide }),
      time,
      0.09,
      0,
      'grass',
    );
    const euler = new THREE.Euler();
    const scale = new THREE.Vector3();
    const matrices = new Float32Array(theme.tufts * 16);
    const colors = new Float32Array(theme.tufts * 3);
    const keys: string[] = [];
    for (let i = 0; i < theme.tufts; i += 1) {
      const s = random() * track.lapLength;
      const outside = random() < 0.56;
      const depth = random() ** 1.6;
      const lateral = outside ? outer + 0.55 + depth * 9.5 : inner - 0.55 - depth * 8;
      track.point(s, lateral, p);
      const fall = smooth(0.55, 1, depth) * (drop + 0.05);
      euler.set(0, random() * Math.PI * 2, 0);
      quaternion.setFromEuler(euler);
      const k = (0.7 + random() * 0.9) * TUFT_SCALE;
      scale.set(k, k * (0.7 + random() * 0.7), k);
      position.set(p.x, p.y + 0.02 + fall, p.z);
      matrix.compose(position, quaternion, scale).toArray(matrices, i * 16);
      const v = 0.8 + random() * 0.4;
      color.setRGB(v, v * (0.95 + random() * 0.1), v * 0.9).toArray(colors, i * 3);
      keys.push(`${Math.floor(s / TUFT_CHUNK)}`);
    }
    const geometry = grassTuft(theme.tuftHeight, theme.tuftLight, theme.tuftDark);
    for (const mesh of chunked(group, geometry, tuftMaterial, keys, matrices, colors, () => false))
      tufts.push({ mesh, total: mesh.count });
  }

  return {
    group,
    update: (now) => {
      time.value = now;
    },
    setDetail: (detail) => {
      const d = Math.max(0, Math.min(1, detail));
      const sparse = detail < 0 ? 0.4 : 1;
      for (const item of thinned) {
        item.mesh.count = Math.round(item.total * (item.floor + (1 - item.floor) * d) * sparse);
      }
      if (crowd) {
        const people = Math.round(crowd.total * (0.35 + 0.65 * d) * sparse);
        crowd.bodies.count = people;
        crowd.heads.count = people;
      }
      for (const item of tufts) item.mesh.count = Math.round(item.total * d);
    },
  };
}
