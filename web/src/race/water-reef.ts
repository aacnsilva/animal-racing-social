import * as THREE from 'three';
import {
  anemone,
  blob,
  branchCoral,
  domeCoral,
  fanCoral,
  grassGeometry,
  kelpGeometry,
  rockPaint,
  tableCoral,
  trackBand,
  tubeSponge,
  type Placement,
} from './water-props';
import type { Stage } from './water-stage';

type ReefMaterials = ReturnType<typeof reefMaterials>;

export function reefMaterials(stage: Stage) {
  return {
    rock: stage.standard({ vertexColors: true, roughness: 0.95 }, { detail: 0.75, detailScale: 0.9 }),
    coral: stage.standard({ vertexColors: true, roughness: 0.8 }, { detail: 0.35, detailScale: 2.2 }),
    soft: stage.standard({ vertexColors: true, roughness: 0.6 }, { sway: 0.07 }),
    grass: stage.standard({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }, { sway: 0.09 }),
    kelp: stage.standard({ vertexColors: true, roughness: 0.65, side: THREE.DoubleSide }, { sway: 0.009 }),
    fish: stage.standard({ vertexColors: true, roughness: 0.4, metalness: 0.25 }, { swim: true, caustics: 0.6 }),
    giant: stage.standard({ vertexColors: true, roughness: 0.7 }, { swim: true, wiggle: 0.03, caustics: 0.5 }),
  };
}

const CORAL_COLORS = ['#e8735a', '#f2a65a', '#d96ba0', '#b784d6', '#f0d27a', '#7fc8a9', '#e85d75', '#f4efe2'];
const ROCK_COLORS = ['#a9a69c', '#8f877a', '#b3ab99', '#7f8482'];
const ANEMONE_COLORS = ['#f08a5d', '#e85d9a', '#c9f0a8', '#f6d55c', '#b392f0'];

function palette(colors: string[], random: () => number, spread: number): (i: number, out: THREE.Color) => void {
  return (_i, out) => {
    out.set(colors[Math.floor(random() * colors.length)]).multiplyScalar(1 - spread / 2 + random() * spread);
  };
}

function jitter(random: () => number, blue: number, spread: number): (i: number, out: THREE.Color) => void {
  return (_i, out) => {
    out.setRGB(0.75 + random() * 0.5, 0.8 + random() * 0.4, blue + random() * spread);
  };
}

function split(placements: Placement[], kinds: number): Placement[][] {
  const out: Placement[][] = Array.from({ length: kinds }, () => []);
  placements.forEach((placement, i) => out[i % kinds].push(placement));
  return out;
}

type Band = [count: number, min: number, max: number, taper?: boolean];

type ReefSpec = {
  density: number;
  moss: string;
  ground?: (list: Placement[]) => Placement[];
  rocks: { out: Band; in: Band; size: number };
  corals: { out: Band; in: Band; size: number };
  anemones: { out: Band; in: Band };
  grass: { out: Band; in: Band; height: number };
};

export function populateReef(stage: Stage, materials: ReefMaterials, spec: ReefSpec): void {
  const { track, random } = stage;
  const bands = (layer: { out: Band; in: Band }) => {
    const list = [layer.out, layer.in].flatMap(([count, min, max, taper], i) =>
      trackBand(track, random, Math.round(count * spec.density), i === 0, min, max, taper),
    );
    return spec.ground ? spec.ground(list) : list;
  };
  split(bands(spec.rocks), 3).forEach((list, k) => {
    if (!list.length) return;
    const geometry = blob(2, 100 + k * 31, 0.3, 0.55 + k * 0.12, rockPaint('#ffffff', spec.moss, 7 + k));
    for (const placement of list) {
      placement.scale *= spec.rocks.size;
      placement.sy = 0.8 + random() * 0.6;
    }
    stage.instances(geometry, materials.rock, list, palette(ROCK_COLORS, random, 0.3), 'both');
  });
  const corals = bands(spec.corals);
  const kinds = [branchCoral(random), fanCoral(random), domeCoral(17), tableCoral(), tubeSponge(random)];
  const scales = [1.1, 1.0, 0.9, 1.0, 1.1];
  split(corals, kinds.length).forEach((list, k) => {
    if (!list.length) {
      kinds[k].dispose();
      return;
    }
    for (const placement of list) placement.scale *= spec.corals.size * scales[k];
    stage.instances(kinds[k], materials.coral, list, palette(CORAL_COLORS, random, 0.35), 'both');
  });
  const anemones = bands(spec.anemones);
  if (anemones.length) {
    stage.instances(anemone(random), materials.soft, anemones, palette(ANEMONE_COLORS, random, 0.3), 'receive');
  }
  const grass = bands(spec.grass);
  if (grass.length) {
    const geometry = grassGeometry(random, 16, spec.grass.height, '#1d4a22', '#7fb04a');
    stage.instances(geometry, materials.grass, grass, jitter(random, 0.7, 0.4), 'receive');
  }
}

export function addKelp(stage: Stage, materials: ReefMaterials, placements: Placement[], height: number): void {
  for (const list of split(placements, 2)) {
    if (list.length)
      stage.instances(
        kelpGeometry(stage.random, height),
        materials.kelp,
        list,
        jitter(stage.random, 0.6, 0.5),
        'receive',
      );
  }
}
