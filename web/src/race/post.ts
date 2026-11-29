import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { FullScreenQuad, Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import {
  effectivePixelRatio,
  isSoftwareRenderer,
  msaaSamples,
  readStoredTier,
  SOFTWARE_TIER,
  TierGovernor,
  TIERS,
  tierStore,
  writeStoredTier,
  type Tier,
} from './viewport';

class FinishPass extends Pass {
  private quad: FullScreenQuad;
  private material: THREE.ShaderMaterial;
  private tint = new THREE.Color(1, 1, 1);

  constructor() {
    super();
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        toneMappingExposure: { value: 1 },
        uVignette: { value: 0.32 },
        uSaturation: { value: 1.08 },
        uTint: { value: this.tint },
      },
      vertexShader: 'varying vec2 vUv;\nvoid main() {\n  vUv = uv;\n  gl_Position = vec4(position.xy, 0.0, 1.0);\n}',
      fragmentShader: [
        'uniform sampler2D tDiffuse;',
        'uniform float uVignette;',
        'uniform float uSaturation;',
        'uniform vec3 uTint;',
        '#include <tonemapping_pars_fragment>',
        'varying vec2 vUv;',
        'void main() {',
        '  vec4 texel = texture2D(tDiffuse, vUv);',
        '  vec3 color = texel.rgb * uTint;',
        '  vec2 centred = vUv - 0.5;',
        '  color *= 1.0 - uVignette * smoothstep(0.25, 0.95, dot(centred, centred) * 2.2);',
        '  color = ACESFilmicToneMapping(color);',
        '  float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));',
        '  color = mix(vec3(luma), color, uSaturation);',
        '  float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;',
        '  gl_FragColor = sRGBTransferOETF(vec4(color, 1.0));',
        '  gl_FragColor.rgb += grain / 255.0;',
        '}',
      ].join('\n'),
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.quad = new FullScreenQuad(this.material);
  }

  setTint(color: THREE.Color): void {
    this.tint.copy(color);
  }

  override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.material.uniforms.tDiffuse.value = readBuffer.texture;
    this.material.uniforms.toneMappingExposure.value = renderer.toneMappingExposure;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }

  override dispose(): void {
    this.material.dispose();
    this.quad.dispose();
  }
}

const MAX_PASS_DELTA = 0.1;

function rendererName(renderer: THREE.WebGLRenderer): string {
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const name: unknown = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  return typeof name === 'string' ? name : '';
}

export function softwareRendered(renderer: THREE.WebGLRenderer): boolean {
  return isSoftwareRenderer(rendererName(renderer));
}

export class Pipeline {
  readonly finish = new FinishPass();
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private renderer: THREE.WebGLRenderer;
  private governor: TierGovernor;
  private software: boolean;
  private gpu: string;
  private saved: number;
  private fresh: boolean;
  private width = 1;
  private height = 1;
  onTier: ((tier: Tier) => void) | null = null;

  private scene: THREE.Scene;
  private camera: THREE.Camera;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, software: boolean) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.software = software;
    this.fresh = !software;
    this.gpu = software ? '' : rendererName(renderer);
    const lowest = TIERS.length - 1;
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const cores = navigator.hardwareConcurrency || 4;
    const base = coarse ? (cores >= 8 ? 1 : 2) : cores <= 4 ? 1 : 0;
    const remembered = readStoredTier(tierStore(), this.gpu, lowest, Date.now());
    this.governor = new TierGovernor(software ? lowest : Math.max(base, remembered ?? base), lowest);
    this.saved = this.governor.level;
    renderer.toneMapping = software ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 0 });
    this.composer = new EffectComposer(renderer, target);
    this.composer.addPass(new RenderPass(scene, camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.16, 0.5, 1.35);
    this.composer.addPass(this.bloom);
    this.composer.addPass(this.finish);
  }

  get tier(): Tier {
    return this.software ? SOFTWARE_TIER : TIERS[this.governor.level];
  }

  setSize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    const tier = this.tier;
    const device = window.devicePixelRatio || 1;
    const ratio = effectivePixelRatio(tier.pixelRatio, device, width, height, tier.budget);
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(width, height, false);
    if (tier.direct) {
      this.composer.setPixelRatio(1);
      this.composer.setSize(1, 1);
      return;
    }
    const samples = msaaSamples(device, tier.samples, this.renderer.capabilities.maxSamples);
    for (const target of [this.composer.renderTarget1, this.composer.renderTarget2]) {
      if (target.samples === samples) continue;
      target.samples = samples;
      target.dispose();
    }
    this.composer.setPixelRatio(ratio);
    this.composer.setSize(width, height);
    this.bloom.enabled = tier.bloom;
  }

  compile(): Promise<void> {
    if (this.software) return Promise.resolve();
    this.renderer.setRenderTarget(this.composer.readBuffer);
    const done = this.renderer.compileAsync(this.scene, this.camera).then(
      () => undefined,
      () => undefined,
    );
    this.renderer.setRenderTarget(null);
    return done;
  }

  render(delta: number, steady = true): void {
    if (this.fresh) {
      this.fresh = false;
      this.governor.hold();
      this.warm();
      return;
    }
    if (!steady) this.governor.hold();
    else if (this.governor.sample(delta)) {
      this.setSize(this.width, this.height);
      this.onTier?.(this.tier);
    }
    if (this.governor.stable && this.governor.level !== this.saved) {
      this.saved = this.governor.level;
      writeStoredTier(tierStore(), this.gpu, this.saved, Date.now());
    }
    this.draw(Math.min(delta, MAX_PASS_DELTA));
  }

  private draw(delta: number): void {
    if (this.software) {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.camera);
    } else this.composer.render(delta);
  }

  private warm(): void {
    const culled: THREE.Object3D[] = [];
    this.scene.traverse((object) => {
      if (!object.frustumCulled) return;
      object.frustumCulled = false;
      culled.push(object);
    });
    this.draw(0);
    for (const object of culled) object.frustumCulled = true;
  }

  dispose(): void {
    this.composer.renderTarget1.dispose();
    this.composer.renderTarget2.dispose();
    this.bloom.dispose();
    this.finish.dispose();
  }
}
