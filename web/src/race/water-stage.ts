import * as THREE from 'three';
import type { TrackPath } from '../lib/track';
import { sunVector } from './kit';
import { instanced, xf, type Placement, type Rect } from './water-props';
import {
  bubbleStreams,
  lightShafts,
  plankton,
  surfaceMaterial,
  waterPatch,
  waterUniforms,
  type BubbleSource,
  type ParticleOptions,
  type PatchOptions,
  type ShaftOptions,
  type SurfaceOptions,
  type WaterLook,
  type WaterUniforms,
} from './water-shaders';
import { causticTexture, detailTexture, waterNormalTexture } from './water-textures';

type Shadow = 'none' | 'cast' | 'receive' | 'both';

export type FogSpec = { color: string; near: number; far: number };

export type Venue = { stage: Stage; air: FogSpec; backdrop?: string };

export const sunFrom = (elevation: number, azimuth: number): THREE.Vector3 =>
  sunVector(THREE.MathUtils.degToRad(elevation), THREE.MathUtils.degToRad(azimuth));

export class Stage {
  readonly group = new THREE.Group();
  readonly textures: THREE.Texture[] = [];
  readonly uniforms: WaterUniforms;
  readonly normalMap: THREE.Texture;
  readonly track: TrackPath;
  readonly random: () => number;
  readonly look: WaterLook;
  envIntensity = 0.35;
  private shaftUniform: { value: THREE.Vector3 } | null = null;

  constructor(track: TrackPath, random: () => number, look: WaterLook) {
    this.track = track;
    this.random = random;
    this.look = look;
    this.normalMap = this.keep(waterNormalTexture());
    this.uniforms = waterUniforms(look, this.keep(causticTexture()), this.keep(detailTexture()));
  }

  keep<T extends THREE.Texture>(texture: T): T {
    this.textures.push(texture);
    return texture;
  }

  keepSet<T extends { map: THREE.Texture; normalMap: THREE.Texture }>(set: T): T {
    this.textures.push(set.map, set.normalMap);
    return set;
  }

  add<T extends THREE.Object3D>(object: T): T {
    this.group.add(object);
    return object;
  }

  standard(params: THREE.MeshStandardMaterialParameters, patch: PatchOptions = {}): THREE.MeshStandardMaterial {
    return waterPatch(
      new THREE.MeshStandardMaterial({ envMapIntensity: this.envIntensity, ...params }),
      this.uniforms,
      patch,
    );
  }

  basic(params: THREE.MeshBasicMaterialParameters, patch: PatchOptions = {}): THREE.MeshBasicMaterial {
    return waterPatch(new THREE.MeshBasicMaterial(params), this.uniforms, patch);
  }

  shade<T extends THREE.Object3D>(object: T, shadow: Shadow): T {
    object.castShadow = shadow === 'cast' || shadow === 'both';
    object.receiveShadow = shadow === 'receive' || shadow === 'both';
    return object;
  }

  mesh(geometry: THREE.BufferGeometry, material: THREE.Material, shadow: Shadow = 'receive'): THREE.Mesh {
    return this.add(this.shade(new THREE.Mesh(geometry, material), shadow));
  }

  instances(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    placements: Placement[],
    colors: (i: number, out: THREE.Color) => void,
    shadow: Shadow,
  ): THREE.InstancedMesh {
    return this.add(this.shade(instanced(geometry, material, placements, colors), shadow));
  }

  surface(geometry: THREE.BufferGeometry, options: Omit<SurfaceOptions, 'normalMap'>): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, surfaceMaterial(this.uniforms, { ...options, normalMap: this.normalMap }));
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;
    return this.add(mesh);
  }

  shafts(options: ShaftOptions): THREE.Mesh {
    const shafts = lightShafts(this.uniforms, this.random, options);
    this.shaftUniform = shafts.direction;
    this.shaftDirection();
    return this.add(shafts.mesh);
  }

  shaftDirection(): void {
    const sun = this.uniforms.uSunDir.value;
    this.shaftUniform?.value.set(-sun.x * 0.75, -sun.y, -sun.z * 0.75).normalize();
  }

  particles(options: ParticleOptions): THREE.Points {
    return this.add(plankton(this.uniforms, this.random, options));
  }

  bubbles(sources: BubbleSource[], perSource: number): THREE.Points {
    return this.add(bubbleStreams(this.uniforms, this.random, sources, perSource));
  }
}

export function grow(rect: Rect, margin: number): Rect {
  return { minX: rect.minX - margin, maxX: rect.maxX + margin, minZ: rect.minZ - margin, maxZ: rect.maxZ + margin };
}

export function frame(inner: Rect, outer: Rect): Rect[] {
  return [
    { minX: outer.minX, maxX: outer.maxX, minZ: inner.maxZ, maxZ: outer.maxZ },
    { minX: outer.minX, maxX: outer.maxX, minZ: outer.minZ, maxZ: inner.minZ },
    { minX: outer.minX, maxX: inner.minX, minZ: inner.minZ, maxZ: inner.maxZ },
    { minX: inner.maxX, maxX: outer.maxX, minZ: inner.minZ, maxZ: inner.maxZ },
  ];
}

export function rectSides(rect: Rect) {
  const cx = (rect.minX + rect.maxX) / 2;
  const cz = (rect.minZ + rect.maxZ) / 2;
  const width = rect.maxX - rect.minX;
  const depth = rect.maxZ - rect.minZ;
  return [
    { length: width, x: cx, z: rect.minZ, ry: 0, nx: 0, nz: 1 },
    { length: width, x: cx, z: rect.maxZ, ry: Math.PI, nx: 0, nz: -1 },
    { length: depth, x: rect.minX, z: cz, ry: Math.PI / 2, nx: 1, nz: 0 },
    { length: depth, x: rect.maxX, z: cz, ry: -Math.PI / 2, nx: -1, nz: 0 },
  ].map((side) => {
    const point = (t: number, back: number) => ({
      x: side.x + Math.cos(side.ry) * t - side.nx * back,
      z: side.z - Math.sin(side.ry) * t - side.nz * back,
    });
    const at = (t: number, back: number, y: number, ry = side.ry) => {
      const p = point(t, back);
      return xf(p.x, y, p.z, ry);
    };
    return Object.assign(side, { point, at });
  });
}

export function planeSurface(rect: Rect, level: number, cell: number): THREE.BufferGeometry {
  const width = rect.maxX - rect.minX;
  const depth = rect.maxZ - rect.minZ;
  const geometry = new THREE.PlaneGeometry(
    width,
    depth,
    Math.min(96, Math.max(2, Math.round(width / cell))),
    Math.min(96, Math.max(2, Math.round(depth / cell))),
  );
  geometry.rotateX(-Math.PI / 2);
  geometry.translate((rect.minX + rect.maxX) / 2, level, (rect.minZ + rect.maxZ) / 2);
  return geometry;
}

export function warpedGrid(
  cx: number,
  cz: number,
  core: number,
  reach: number,
  segments: number,
): THREE.BufferGeometry {
  const geometry = new THREE.PlaneGeometry(2, 2, segments, segments);
  geometry.rotateX(-Math.PI / 2);
  const position = geometry.getAttribute('position');
  const warp = (t: number) => {
    const a = Math.abs(t);
    const linear = a * core * 1.6;
    const far = a ** 4 * (reach - core * 1.6);
    return Math.sign(t) * (linear + far);
  };
  for (let i = 0; i < position.count; i += 1) {
    position.setXYZ(i, cx + warp(position.getX(i)), 0, cz + warp(position.getZ(i)));
  }
  return geometry;
}
