import type * as THREE from 'three';
import type { TrackPath } from '../lib/track';
import { buildAquarium } from './water-aquarium';
import { buildPool } from './water-pool';
import { buildOpenSea } from './water-sea';
import { waterPatch } from './water-shaders';
import type { FogSpec } from './water-stage';

const THEMES = ['POOL', 'AQUARIUM', 'OPEN_SEA'] as const;
type WaterTheme = (typeof THEMES)[number];
const BUILDERS = { POOL: buildPool, AQUARIUM: buildAquarium, OPEN_SEA: buildOpenSea };

export function waterTheme(surface: string): WaterTheme | null {
  return THEMES.find((theme) => theme === surface) ?? null;
}

type WaterVenue = {
  group: THREE.Group;
  textures: THREE.Texture[];
  update: (time: number, camera?: THREE.Camera) => void;
  fog: { air: FogSpec };
  backdrop: string | null;
  setSun: (direction: THREE.Vector3) => void;
  patchMaterial: <T extends THREE.Material>(material: T, caustics?: number) => T;
};

export function buildWaterVenue(
  theme: WaterTheme,
  track: TrackPath,
  random: () => number,
  _colors: unknown,
): WaterVenue {
  const { stage, air, backdrop = null } = BUILDERS[theme](track, random);
  const uniforms = stage.uniforms;
  return {
    group: stage.group,
    textures: stage.textures,
    update: (time) => {
      uniforms.uTime.value = time;
    },
    fog: { air },
    backdrop,
    setSun: (direction) => {
      uniforms.uSunDir.value.copy(direction).normalize();
      stage.shaftDirection();
    },
    patchMaterial: (material, caustics = 1) => waterPatch(material, uniforms, { caustics }),
  };
}
