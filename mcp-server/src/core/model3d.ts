import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { detectBlender, renderWithBlender } from './blender.js';
import { detectChromiumBrowser } from './browser.js';
import {
  buildH264EncodeArgs,
  detectHardwareEncoder,
  getStudioSubdir,
  requireFfmpeg,
  runCommand,
  safeFileName,
  startPngPipeEncoder,
} from './media-bin.js';
import { logEvent } from './store.js';

export type MaterialPresetName =
  | 'brushed_steel'
  | 'polished_chrome'
  | 'matte_obsidian'
  | 'anodized_aluminum'
  | 'titanium'
  | 'gold'
  | 'copper'
  | 'rose_gold'
  | 'glossy_plastic'
  | 'matte_plastic'
  | 'soft_touch_silicone'
  | 'clear_glass'
  | 'frosted_glass'
  | 'tinted_glass'
  | 'water_liquid'
  | 'ice_crystal'
  | 'carbon_fiber'
  | 'matte_rubber'
  | 'leather'
  | 'wood_oak'
  | 'concrete'
  | 'marble'
  | 'ceramic'
  | 'velvet_fabric'
  | 'holographic'
  | 'emissive_neon';

export type TextureEffectName =
  | 'none'
  | 'brushed_linear'
  | 'carbon_weave'
  | 'hex_grid'
  | 'knurled_metal'
  | 'scratched_wear'
  | 'condensation_droplets'
  | 'frost_ice'
  | 'rust_patina'
  | 'marble_veins'
  | 'wood_grain'
  | 'noise_grain'
  | 'striped_bands'
  | 'gradient_fade'
  | 'grid_cyber'
  | 'hammered_metal'
  | 'dot_matrix'
  | 'glowing_circuits';

export type ModelPresetName =
  | 'water_bottle'
  | 'soda_can'
  | 'smartphone'
  | 'mug'
  | 'potion_flask'
  | 'speaker'
  | 'trophy'
  | 'sword'
  | 'planet_ringed'
  | 'gem_crystal'
  | 'shield_badge';

export type LightingPresetName =
  | 'studio_dark'
  | 'studio_bright'
  | 'cyber_neon'
  | 'golden_hour'
  | 'arctic_ice'
  | 'underwater'
  | 'dramatic_rim'
  | 'sunset_warm'
  | 'clean_flat';

export type ModelAnimationMode =
  | 'turntable_360'
  | 'hero_float'
  | 'pendulum'
  | 'reveal_zoom'
  | 'pulse_glow'
  | 'explode_parts'
  | 'static_still';

export interface MaterialConfig {
  preset?: MaterialPresetName;
  color?: string;
  secondaryColor?: string;
  accentColor?: string;
  emissive?: string;
  emissiveIntensity?: number;
  metalness?: number;
  roughness?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  transmission?: number;
  ior?: number;
  thickness?: number;
  opacity?: number;
  bumpScale?: number;
  envMapIntensity?: number;
  iridescence?: number;
  wireframe?: boolean;
  textureEffect?: TextureEffectName;
  textureEffects?: TextureEffectName[];
  textureScale?: number;
  textureIntensity?: number;
}

export interface LabelDecalConfig {
  text: string;
  subtext?: string;
  color?: string;
  bgColor?: string;
  accentColor?: string;
  fontSize?: number;
  vertical?: boolean;
}

export interface ModelPartSpec {
  name?: string;
  shape:
    | 'box'
    | 'rounded_box'
    | 'cylinder'
    | 'capsule'
    | 'sphere'
    | 'torus'
    | 'cone'
    | 'lathe'
    | 'extrude'
    | 'tube'
    | 'ring'
    | 'icosahedron'
    | 'octahedron'
    | 'dodecahedron';
  size?: [number, number, number];
  radius?: number;
  topRadius?: number;
  bottomRadius?: number;
  height?: number;
  tubeRadius?: number;
  bevel?: number;
  depth?: number;
  radialSegments?: number;
  points?: Array<[number, number] | [number, number, number]>;
  position?: [number, number, number];
  rotationDeg?: [number, number, number];
  scale?: [number, number, number];
  material?: MaterialConfig;
  explodeOffset?: [number, number, number];
}

export interface Create3DModelInput {
  engine?: 'auto' | 'babylon' | 'blender'; // Choose Babylon.js (fast offline WebGL) or real Blender (EEVEE/Cycles)!
  renderEngine?: 'EEVEE' | 'CYCLES'; // Used when engine='blender'
  samples?: number; // Used when engine='blender'
  blenderScript?: string; // Optional raw bpy Python script when engine='blender'
  preset?: ModelPresetName;
  parts?: ModelPartSpec[];
  modelPath?: string; // .glb / .gltf / .obj (and .blend/.fbx with Blender!)
  customJs?: string; // Raw Babylon.js script receiving ctx = { BABYLON, scene, root, makeMaterial, makeLabelTexture, params, accentColor }
  params?: Record<string, string | number | boolean>;
  material?: MaterialConfig;
  accentColor?: string;
  label?: LabelDecalConfig;
  showInternalCore?: boolean;
  lighting?: LightingPresetName;
  animation?: ModelAnimationMode;
  cameraMove?: 'static' | 'orbit_360' | 'dolly_in' | 'dolly_out' | 'crane_up' | 'low_hero_pan' | 'handheld_drift';
  groundFloor?: 'none' | 'matte_shadow' | 'glossy_mirror';
  atmosphereParticles?: 'none' | 'dust_motes' | 'sparks' | 'bubbles' | 'snow';
  bloom?: boolean;
  dofFstop?: number;
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
  outputFormat?: 'png_alpha' | 'png' | 'webm_alpha' | 'mov_alpha' | 'prores_alpha' | 'mp4';
  backgroundColor?: string;
  cameraDistance?: number;
  cameraHeight?: number;
  fov?: number;
  exportGlb?: boolean;
  createPreviewSheet?: boolean;
  outputFileName?: string;
  outputPath?: string;
}

export const MATERIAL_PRESETS: Record<MaterialPresetName, Record<string, unknown>> = {
  brushed_steel: { color: '#9aa7b4', secondaryColor: '#566370', metalness: 0.96, roughness: 0.24, bumpScale: 0.16, envMapIntensity: 1.55, defaultFx: ['brushed_linear'] },
  polished_chrome: { color: '#e8f0f7', secondaryColor: '#ffffff', metalness: 1.0, roughness: 0.04, envMapIntensity: 2.0 },
  matte_obsidian: { color: '#141923', secondaryColor: '#090d14', metalness: 0.35, roughness: 0.44, clearcoat: 0.22, envMapIntensity: 1.25, defaultFx: ['noise_grain'] },
  anodized_aluminum: { color: '#1e4268', secondaryColor: '#10243a', metalness: 0.90, roughness: 0.28, envMapIntensity: 1.45, defaultFx: ['brushed_linear'] },
  titanium: { color: '#6b7280', secondaryColor: '#3f4652', metalness: 0.94, roughness: 0.30, bumpScale: 0.14, envMapIntensity: 1.5, defaultFx: ['brushed_linear'] },
  gold: { color: '#f5c451', secondaryColor: '#b7791f', metalness: 1.0, roughness: 0.14, envMapIntensity: 1.8 },
  copper: { color: '#d07a49', secondaryColor: '#8d4320', metalness: 0.98, roughness: 0.20, envMapIntensity: 1.65 },
  rose_gold: { color: '#e2a39b', secondaryColor: '#b56e67', metalness: 0.98, roughness: 0.16, envMapIntensity: 1.7 },
  glossy_plastic: { color: '#00b4d8', secondaryColor: '#0077b6', metalness: 0.04, roughness: 0.12, clearcoat: 1.0, clearcoatRoughness: 0.04, envMapIntensity: 1.35 },
  matte_plastic: { color: '#e2e8f0', secondaryColor: '#cbd5e1', metalness: 0.02, roughness: 0.68, bumpScale: 0.08, defaultFx: ['noise_grain'] },
  soft_touch_silicone: { color: '#1e293b', secondaryColor: '#0f172a', metalness: 0.0, roughness: 0.85, bumpScale: 0.1, defaultFx: ['noise_grain'] },
  clear_glass: { color: '#d8f6ff', metalness: 0.0, roughness: 0.04, transmission: 0.90, ior: 1.52, opacity: 0.36, envMapIntensity: 1.9 },
  frosted_glass: { color: '#ccebf8', metalness: 0.0, roughness: 0.38, transmission: 0.72, ior: 1.48, opacity: 0.62, bumpScale: 0.12, defaultFx: ['noise_grain'] },
  tinted_glass: { color: '#0284c7', metalness: 0.04, roughness: 0.07, transmission: 0.76, ior: 1.52, opacity: 0.44, envMapIntensity: 1.85 },
  water_liquid: { color: '#00d4ff', metalness: 0.0, roughness: 0.03, transmission: 0.92, ior: 1.333, opacity: 0.66, clearcoat: 1.0, bumpScale: 0.2, defaultFx: ['condensation_droplets'] },
  ice_crystal: { color: '#b4f0ff', secondaryColor: '#e8fbff', metalness: 0.08, roughness: 0.18, transmission: 0.78, ior: 1.31, opacity: 0.74, bumpScale: 0.25, defaultFx: ['frost_ice'] },
  carbon_fiber: { color: '#1a1f29', secondaryColor: '#3f4858', metalness: 0.48, roughness: 0.28, clearcoat: 0.9, clearcoatRoughness: 0.1, bumpScale: 0.32, defaultFx: ['carbon_weave'] },
  matte_rubber: { color: '#18181b', secondaryColor: '#09090b', metalness: 0.0, roughness: 0.90, bumpScale: 0.18, defaultFx: ['noise_grain'] },
  leather: { color: '#5c3a21', secondaryColor: '#3b2210', metalness: 0.0, roughness: 0.64, bumpScale: 0.26, defaultFx: ['noise_grain'] },
  wood_oak: { color: '#9c6b3f', secondaryColor: '#5c381d', metalness: 0.0, roughness: 0.60, bumpScale: 0.22, defaultFx: ['wood_grain'] },
  concrete: { color: '#8a9198', secondaryColor: '#5f666d', metalness: 0.0, roughness: 0.88, bumpScale: 0.3, defaultFx: ['noise_grain'] },
  marble: { color: '#f1f5f9', secondaryColor: '#64748b', metalness: 0.02, roughness: 0.16, clearcoat: 0.7, bumpScale: 0.1, defaultFx: ['marble_veins'] },
  ceramic: { color: '#f8fafc', secondaryColor: '#e2e8f0', metalness: 0.02, roughness: 0.14, clearcoat: 0.95, clearcoatRoughness: 0.06, envMapIntensity: 1.35 },
  velvet_fabric: { color: '#3b1d5e', secondaryColor: '#220f38', metalness: 0.0, roughness: 0.92, bumpScale: 0.15, defaultFx: ['noise_grain'] },
  holographic: { color: '#7ceeff', secondaryColor: '#ff4fd8', metalness: 0.85, roughness: 0.10, iridescence: 1.0, clearcoat: 1.0, envMapIntensity: 1.9 },
  emissive_neon: { color: '#00f5ff', emissive: '#00e5ff', emissiveIntensity: 2.2, metalness: 0.1, roughness: 0.18, envMapIntensity: 0.8 },
};

function resolveBabylonDirs(): { core: string; loaders: string; serializers: string } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const roots = [
    path.resolve(here, '../../node_modules'),
    path.resolve(process.cwd(), 'mcp-server/node_modules'),
    path.resolve(process.cwd(), 'node_modules'),
  ];
  for (const r of roots) {
    const core = path.join(r, 'babylonjs', 'babylon.js');
    const loaders = path.join(r, 'babylonjs-loaders', 'babylonjs.loaders.min.js');
    const serializers = path.join(r, 'babylonjs-serializers', 'babylonjs.serializers.min.js');
    if (fs.existsSync(core) && fs.existsSync(loaders) && fs.existsSync(serializers)) {
      return { core, loaders, serializers };
    }
  }
  throw new Error('Babylon.js runtime files are missing from mcp-server/node_modules. Run `npm --prefix mcp-server install`.');
}

function buildBabylonStudioHtml(configJson: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: transparent; }
  canvas { display: block; width: 100%; height: 100%; outline: none; }
</style>
<script src="/babylon/babylon.js"></script>
<script src="/babylon/babylonjs.loaders.min.js"></script>
<script src="/babylon/babylonjs.serializers.min.js"></script>
</head>
<body>
<canvas id="c"></canvas>
<script>
(async () => {
  const CFG = ${configJson};
  const MAT_PRESETS = ${JSON.stringify(MATERIAL_PRESETS)};
  const W = CFG.width;
  const H = CFG.height;
  const isTransparent = CFG.outputFormat === 'png_alpha' || CFG.outputFormat === 'webm_alpha' || CFG.outputFormat === 'mov_alpha' || CFG.outputFormat === 'prores_alpha';

  const canvas = document.getElementById('c');
  canvas.width = W;
  canvas.height = H;

  const engine = new BABYLON.Engine(canvas, true, {
    alpha: isTransparent,
    preserveDrawingBuffer: true,
    stencil: true,
    antialias: true,
    powerPreference: 'high-performance',
  });
  engine.setHardwareScalingLevel(1);

  const scene = new BABYLON.Scene(engine);
  if (isTransparent) {
    scene.clearColor = new BABYLON.Color4(0, 0, 0, 0);
  } else {
    const bgHex = CFG.backgroundColor || (CFG.lighting === 'studio_bright' ? '#eaf0f6' : CFG.lighting === 'golden_hour' ? '#191009' : '#05080f');
    const c3 = BABYLON.Color3.FromHexString(bgHex);
    scene.clearColor = new BABYLON.Color4(c3.r, c3.g, c3.b, 1);
  }

  // ACES photographic tone mapping + contrast + subtle bloom via Babylon DefaultRenderingPipeline!
  scene.imageProcessingConfiguration.toneMappingEnabled = true;
  scene.imageProcessingConfiguration.toneMappingType = BABYLON.ImageProcessingConfiguration.TONEMAPPING_ACES;
  scene.imageProcessingConfiguration.exposure = 1.18;
  scene.imageProcessingConfiguration.contrast = 1.12;

  // Deterministic RNG
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Procedural HDR-style Studio Softbox Environment CubeTexture!
  // Generates crisp glowing softbox reflection strips on steel, chrome, glass, plastic, and water!
  function buildStudioEnvironment() {
    const S = 256;
    const mkFace = (drawFn) => {
      const cv = document.createElement('canvas'); cv.width = S; cv.height = S;
      const cx = cv.getContext('2d');
      cx.fillStyle = '#080c14'; cx.fillRect(0, 0, S, S);
      drawFn(cx, S);
      return cv.toDataURL('image/png');
    };
    const isBright = CFG.lighting === 'studio_bright';
    const isCyber = CFG.lighting === 'cyber_neon';
    const isWarm = CFG.lighting === 'golden_hour' || CFG.lighting === 'sunset_warm';
    const accent = CFG.accentColor || '#00e5ff';

    const px = mkFace((cx) => {
      if (isBright) { cx.fillStyle = '#dce6f0'; cx.fillRect(0,0,S,S); }
      const g = cx.createLinearGradient(50, 0, 180, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.5, isCyber ? '#ff2e97' : isWarm ? '#ffc078' : '#e8f4ff');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      cx.fillStyle = g; cx.fillRect(40, 16, 150, S - 32);
    });
    const nx = mkFace((cx) => {
      if (isBright) { cx.fillStyle = '#d4e2ee'; cx.fillRect(0,0,S,S); }
      const g = cx.createLinearGradient(60, 0, 200, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.5, accent);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      cx.fillStyle = g; cx.fillRect(60, 10, 140, S - 20);
    });
    const py = mkFace((cx) => {
      cx.fillStyle = isBright ? '#ffffff' : '#182436'; cx.fillRect(0, 0, S, S);
      const rg = cx.createRadialGradient(S/2, S/2, 10, S/2, S/2, S * 0.45);
      rg.addColorStop(0, '#ffffff'); rg.addColorStop(0.55, 'rgba(200,235,255,0.45)'); rg.addColorStop(1, 'rgba(0,0,0,0)');
      cx.fillStyle = rg; cx.fillRect(0, 0, S, S);
    });
    const ny = mkFace((cx) => {
      cx.fillStyle = isBright ? '#94a3b8' : '#05080f'; cx.fillRect(0, 0, S, S);
    });
    const pz = mkFace((cx) => {
      if (isBright) { cx.fillStyle = '#e2ebf4'; cx.fillRect(0,0,S,S); }
      cx.fillStyle = 'rgba(255,255,255,0.9)'; cx.fillRect(36, 20, 48, S - 40);
      cx.fillStyle = isWarm ? 'rgba(255,180,100,0.5)' : 'rgba(0,229,255,0.38)'; cx.fillRect(178, 30, 30, S - 60);
    });
    const nz = mkFace((cx) => {
      if (isBright) { cx.fillStyle = '#cbd5e1'; cx.fillRect(0,0,S,S); }
      const g = cx.createLinearGradient(0, 20, S, 20);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.5, accent); g.addColorStop(1, 'rgba(0,0,0,0)');
      cx.fillStyle = g; cx.fillRect(0, 14, S, S - 28);
    });
    const env = BABYLON.CubeTexture.CreateFromImages([px, py, pz, nx, ny, nz], scene, false);
    scene.environmentTexture = env;
    scene.environmentIntensity = isBright ? 1.0 : 1.35;
  }
  buildStudioEnvironment();

  // Camera
  const camera = new BABYLON.ArcRotateCamera('cam', -Math.PI / 2, Math.PI / 2.15, CFG.cameraDistance || 6.2, BABYLON.Vector3.Zero(), scene);
  camera.fov = ((CFG.fov || 36) * Math.PI) / 180;
  camera.minZ = 0.05;
  camera.maxZ = 100;

  // Lighting Rig (real photographic 3-point + grazing rim!)
  const accentC3 = BABYLON.Color3.FromHexString(CFG.accentColor || '#00e5ff');
  const hemi = new BABYLON.HemisphericLight('hemi', new BABYLON.Vector3(0, 1, 0), scene);
  hemi.intensity = CFG.lighting === 'studio_bright' ? 0.95 : 0.35;
  hemi.diffuse = new BABYLON.Color3(0.78, 0.90, 1.0);
  hemi.groundColor = new BABYLON.Color3(0.06, 0.09, 0.15);

  const key = new BABYLON.DirectionalLight('key', new BABYLON.Vector3(-0.7, -0.8, -0.65), scene);
  key.position = new BABYLON.Vector3(4.5, 6.2, 4.8);
  key.intensity = CFG.lighting === 'dramatic_rim' ? 1.5 : 2.9;
  key.diffuse = CFG.lighting === 'golden_hour' ? new BABYLON.Color3(1, 0.8, 0.55) : new BABYLON.Color3(1, 0.99, 0.97);

  const fill = new BABYLON.DirectionalLight('fill', new BABYLON.Vector3(0.85, -0.25, -0.5), scene);
  fill.position = new BABYLON.Vector3(-5.0, 2.0, 3.0);
  fill.intensity = CFG.lighting === 'cyber_neon' ? 2.2 : 1.05;
  fill.diffuse = CFG.lighting === 'cyber_neon' ? new BABYLON.Color3(1, 0.2, 0.6) : new BABYLON.Color3(0.45, 0.78, 1.0);

  const rim = new BABYLON.DirectionalLight('rim', new BABYLON.Vector3(0.35, -0.35, 0.88), scene);
  rim.position = new BABYLON.Vector3(-2.5, 3.2, -5.5);
  rim.intensity = CFG.lighting === 'dramatic_rim' ? 4.4 : 3.2;
  rim.diffuse = accentC3;

  // Post-processing pipeline (subtle cinematic bloom + FXAA!)
  try {
    const pipe = new BABYLON.DefaultRenderingPipeline('studioPipe', true, scene, [camera]);
    pipe.samples = 4;
    pipe.fxaaEnabled = true;
    pipe.bloomEnabled = true;
    pipe.bloomThreshold = 0.72;
    pipe.bloomWeight = 0.32;
    pipe.bloomKernel = 48;
    pipe.bloomScale = 0.5;
  } catch (e) {
    // Graceful fallback on minimal WebGL drivers
  }

  // Seamless high-res procedural PBR texture generator (albedo + bump + optional emissive)
  function makeMaps(baseHex, secHex, accHex, fxList, scaleX, scaleY, intensity) {
    const list = (fxList || []).filter(f => f && f !== 'none');
    if (list.length === 0) return null;
    const S = 1024;
    const needsEmi = list.some(f => f === 'grid_cyber' || f === 'glowing_circuits');
    const colTex = new BABYLON.DynamicTexture('albedo_' + Math.random(), S, scene, true);
    const bmpTex = new BABYLON.DynamicTexture('bump_' + Math.random(), S, scene, true);
    const emiTex = needsEmi ? new BABYLON.DynamicTexture('emi_' + Math.random(), S, scene, true) : null;

    const cCtx = colTex.getContext();
    const bCtx = bmpTex.getContext();
    const eCtx = emiTex ? emiTex.getContext() : null;
    cCtx.fillStyle = baseHex || '#888888'; cCtx.fillRect(0, 0, S, S);
    bCtx.fillStyle = '#808080'; bCtx.fillRect(0, 0, S, S);
    if (eCtx) { eCtx.fillStyle = '#000000'; eCtx.fillRect(0, 0, S, S); }

    let hasEmissive = false;
    const k = Math.max(0.15, Math.min(2.0, intensity ?? 1.0));
    const rr = rng(9001);

    for (const fx of list) {
      if (fx === 'brushed_linear') {
        for (let i = 0; i < 1400; i++) {
          const y = rr() * S;
          const lum = Math.floor(110 + (rr() - 0.5) * 90 * k);
          bCtx.fillStyle = 'rgb(' + lum + ',' + lum + ',' + lum + ')';
          bCtx.fillRect(0, y, S, 1 + rr() * 1.4);
          cCtx.fillStyle = rr() > 0.5 ? 'rgba(255,255,255,' + (0.045 * k) + ')' : 'rgba(0,0,0,' + (0.055 * k) + ')';
          cCtx.fillRect(0, y, S, 1.2);
        }
      } else if (fx === 'carbon_weave') {
        const cell = 32;
        for (let y = 0; y < S; y += cell) {
          for (let x = 0; x < S; x += cell) {
            const alt = ((x / cell) + (y / cell)) % 2 === 0;
            const g = alt ? cCtx.createLinearGradient(x, y, x + cell, y) : cCtx.createLinearGradient(x, y, x, y + cell);
            g.addColorStop(0, '#090d14'); g.addColorStop(0.5, secHex || '#424d5e'); g.addColorStop(1, '#090d14');
            cCtx.fillStyle = g; cCtx.fillRect(x, y, cell, cell);
            bCtx.fillStyle = alt ? '#c4c4c4' : '#505050'; bCtx.fillRect(x + 2, y + 2, cell - 4, cell - 4);
          }
        }
      } else if (fx === 'knurled_metal') {
        bCtx.fillStyle = '#303030'; bCtx.fillRect(0, 0, S, S);
        for (let y = -S; y < S * 2; y += 22) {
          bCtx.strokeStyle = '#ececec'; bCtx.lineWidth = 5;
          bCtx.beginPath(); bCtx.moveTo(0, y); bCtx.lineTo(S, y + S); bCtx.stroke();
          bCtx.beginPath(); bCtx.moveTo(0, y + S); bCtx.lineTo(S, y); bCtx.stroke();
          cCtx.strokeStyle = 'rgba(0,0,0,' + (0.3 * k) + ')'; cCtx.lineWidth = 3;
          cCtx.beginPath(); cCtx.moveTo(0, y); cCtx.lineTo(S, y + S); cCtx.stroke();
          cCtx.beginPath(); cCtx.moveTo(0, y + S); cCtx.lineTo(S, y); cCtx.stroke();
        }
      } else if (fx === 'condensation_droplets') {
        // Real glossy round water beads with rim shadow & highlight!
        for (let i = 0; i < 360; i++) {
          const x = rr() * S, y = rr() * S;
          const rad = 3.5 + Math.pow(rr(), 2.1) * 16 * Math.min(1.3, k);
          const bg = bCtx.createRadialGradient(x, y, rad * 0.1, x, y, rad);
          bg.addColorStop(0, '#ffffff'); bg.addColorStop(0.7, '#d0d0d0'); bg.addColorStop(1, '#808080');
          bCtx.fillStyle = bg; bCtx.beginPath(); bCtx.arc(x, y, rad, 0, Math.PI * 2); bCtx.fill();
          const cg = cCtx.createRadialGradient(x - rad * 0.28, y - rad * 0.28, 0.5, x, y, rad);
          cg.addColorStop(0, 'rgba(255,255,255,0.62)');
          cg.addColorStop(0.5, 'rgba(180,235,255,0.16)');
          cg.addColorStop(1, 'rgba(0,0,0,0.28)');
          cCtx.fillStyle = cg; cCtx.beginPath(); cCtx.arc(x, y, rad, 0, Math.PI * 2); cCtx.fill();
        }
      } else if (fx === 'hex_grid') {
        const rad = 36, dx = rad * 1.5, dy = rad * Math.sqrt(3);
        cCtx.strokeStyle = accHex || '#00e5ff'; cCtx.lineWidth = 3; bCtx.strokeStyle = '#e0e0e0'; bCtx.lineWidth = 4;
        for (let row = -1; row < S / dy + 2; row++) {
          for (let col = -1; col < S / dx + 2; col++) {
            const cx = col * dx, cy = row * dy + (col % 2 ? dy / 2 : 0);
            for (const ctx of [cCtx, bCtx]) {
              ctx.beginPath();
              for (let i = 0; i < 6; i++) {
                const a = (Math.PI / 3) * i;
                const px = cx + Math.cos(a) * rad * 0.92, py = cy + Math.sin(a) * rad * 0.92;
                if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
              }
              ctx.closePath(); ctx.globalAlpha = ctx === cCtx ? 0.4 * k : 0.9; ctx.stroke(); ctx.globalAlpha = 1;
            }
          }
        }
      } else if (fx === 'scratched_wear') {
        for (let i = 0; i < 240; i++) {
          const x = rr() * S, y = rr() * S, len = 24 + rr() * 140, ang = rr() * Math.PI * 2;
          cCtx.strokeStyle = 'rgba(255,255,255,' + (0.14 * k * rr()) + ')'; cCtx.lineWidth = 1 + rr() * 1.8;
          cCtx.beginPath(); cCtx.moveTo(x, y); cCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); cCtx.stroke();
          bCtx.strokeStyle = '#383838'; bCtx.lineWidth = 2;
          bCtx.beginPath(); bCtx.moveTo(x, y); bCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); bCtx.stroke();
        }
      } else if (fx === 'frost_ice') {
        for (let i = 0; i < 1200; i++) {
          const x = rr() * S, y = rr() * S, sz = 4 + rr() * 28;
          cCtx.fillStyle = 'rgba(220,248,255,' + (0.09 * k) + ')'; cCtx.fillRect(x, y, sz, sz * 0.45);
          const lum = Math.floor(110 + rr() * 145);
          bCtx.fillStyle = 'rgba(' + lum + ',' + lum + ',' + lum + ',0.35)'; bCtx.beginPath(); bCtx.arc(x, y, sz * 0.45, 0, Math.PI * 2); bCtx.fill();
        }
      } else if (fx === 'rust_patina') {
        for (let i = 0; i < 500; i++) {
          const x = rr() * S, y = rr() * S, rad = 8 + rr() * 48;
          const g = cCtx.createRadialGradient(x, y, 0, x, y, rad);
          g.addColorStop(0, i % 4 === 0 ? 'rgba(146,64,14,' + (0.45 * k) + ')' : 'rgba(67,130,115,' + (0.3 * k) + ')');
          g.addColorStop(1, 'rgba(0,0,0,0)');
          cCtx.fillStyle = g; cCtx.beginPath(); cCtx.arc(x, y, rad, 0, Math.PI * 2); cCtx.fill();
        }
      } else if (fx === 'marble_veins') {
        for (let v = 0; v < 24; v++) {
          let px = rr() * S, py = rr() * S;
          cCtx.strokeStyle = secHex || 'rgba(71,85,105,0.45)'; cCtx.lineWidth = 1.5 + rr() * 6; cCtx.globalAlpha = 0.25 + rr() * 0.4;
          cCtx.beginPath(); cCtx.moveTo(px, py);
          for (let s = 0; s < 18; s++) { px += 40 + (rr() - 0.35) * 55; py += (rr() - 0.5) * 90; cCtx.lineTo(px, py); }
          cCtx.stroke(); cCtx.globalAlpha = 1;
        }
      } else if (fx === 'wood_grain') {
        for (let y = 0; y < S; y += 4) {
          const w = Math.sin(y * 0.025) * 24 + Math.sin(y * 0.11) * 8;
          cCtx.fillStyle = Math.floor((y + w) / 22) % 2 === 0 ? (secHex || '#6b4226') : (baseHex || '#9c6b3f');
          cCtx.globalAlpha = 0.4; cCtx.fillRect(0, y, S, 5);
          bCtx.fillStyle = Math.floor((y + w) / 22) % 2 === 0 ? '#686868' : '#969696'; bCtx.fillRect(0, y, S, 5);
        }
        cCtx.globalAlpha = 1;
      } else if (fx === 'noise_grain') {
        const ib = bCtx.getImageData(0, 0, S, S);
        for (let i = 0; i < ib.data.length; i += 4) {
          const n = (rr() - 0.5) * 44 * k;
          ib.data[i] = ib.data[i + 1] = ib.data[i + 2] = Math.max(0, Math.min(255, 128 + n));
        }
        bCtx.putImageData(ib, 0, 0);
      } else if (fx === 'striped_bands') {
        for (let y = 0; y < S; y += 128) { cCtx.fillStyle = secHex || '#1e293b'; cCtx.fillRect(0, y, S, 42); }
      } else if (fx === 'gradient_fade') {
        const g = cCtx.createLinearGradient(0, 0, 0, S);
        g.addColorStop(0, baseHex || '#00e5ff'); g.addColorStop(1, secHex || '#09090b');
        cCtx.fillStyle = g; cCtx.fillRect(0, 0, S, S);
      } else if (fx === 'grid_cyber' || fx === 'glowing_circuits') {
        hasEmissive = true;
        const neon = accHex || '#00e5ff';
        const step = fx === 'grid_cyber' ? 64 : 80;
        eCtx.strokeStyle = neon; eCtx.lineWidth = fx === 'grid_cyber' ? 4 : 6;
        cCtx.strokeStyle = neon; cCtx.lineWidth = 3;
        if (fx === 'grid_cyber') {
          for (let i = 0; i <= S; i += step) {
            eCtx.beginPath(); eCtx.moveTo(i, 0); eCtx.lineTo(i, S); eCtx.stroke();
            eCtx.beginPath(); eCtx.moveTo(0, i); eCtx.lineTo(S, i); eCtx.stroke();
          }
        } else {
          for (let i = 0; i < 48; i++) {
            let x = Math.floor(rr() * 12) * step, y = Math.floor(rr() * 12) * step;
            eCtx.beginPath(); eCtx.moveTo(x, y);
            for (let j = 0; j < 4; j++) { if (rr() > 0.5) x += (rr() > 0.5 ? 1 : -1) * step; else y += (rr() > 0.5 ? 1 : -1) * step; eCtx.lineTo(x, y); }
            eCtx.stroke(); eCtx.fillStyle = neon; eCtx.beginPath(); eCtx.arc(x, y, 8, 0, Math.PI * 2); eCtx.fill();
          }
        }
      } else if (fx === 'hammered_metal') {
        for (let i = 0; i < 320; i++) {
          const x = rr() * S, y = rr() * S, rad = 16 + rr() * 34;
          const g = bCtx.createRadialGradient(x, y, 0, x, y, rad);
          g.addColorStop(0, '#3e3e3e'); g.addColorStop(0.8, '#bdbdbd'); g.addColorStop(1, '#808080');
          bCtx.fillStyle = g; bCtx.beginPath(); bCtx.arc(x, y, rad, 0, Math.PI * 2); bCtx.fill();
        }
      } else if (fx === 'dot_matrix') {
        for (let y = 16; y < S; y += 32) {
          for (let x = 16; x < S; x += 32) {
            cCtx.fillStyle = secHex || 'rgba(255,255,255,0.28)'; cCtx.beginPath(); cCtx.arc(x, y, 7, 0, Math.PI * 2); cCtx.fill();
            bCtx.fillStyle = '#c8c8c8'; bCtx.beginPath(); bCtx.arc(x, y, 7, 0, Math.PI * 2); bCtx.fill();
          }
        }
      }
    }

    for (const tex of [colTex, bmpTex, emiTex].filter(Boolean)) {
      tex.wrapU = BABYLON.Texture.WRAP_ADDRESSMODE;
      tex.wrapV = BABYLON.Texture.WRAP_ADDRESSMODE;
      tex.uScale = Math.max(0.25, scaleX || 1);
      tex.vScale = Math.max(0.25, scaleY || 1);
      tex.update(false);
    }
    return { albedo: colTex, bump: bmpTex, emissive: hasEmissive && emiTex ? emiTex : null };
  }

  function makeMaterial(cfg = {}, uvScaleX = 1, uvScaleY = 1) {
    const preset = MAT_PRESETS[cfg.preset || 'matte_obsidian'] || MAT_PRESETS.matte_obsidian;
    const baseHex = cfg.color || preset.color || '#9aa7b4';
    const secHex = cfg.secondaryColor || preset.secondaryColor || '#334155';
    const accHex = cfg.accentColor || CFG.accentColor || '#00e5ff';

    const fxList = [];
    if (Array.isArray(cfg.textureEffects)) fxList.push(...cfg.textureEffects);
    else if (cfg.textureEffect) fxList.push(cfg.textureEffect);
    else if (Array.isArray(preset.defaultFx)) fxList.push(...preset.defaultFx);

    const sc = cfg.textureScale ?? 1;
    const maps = makeMaps(baseHex, secHex, accHex, fxList, sc * uvScaleX, sc * uvScaleY, cfg.textureIntensity);

    const mat = new BABYLON.PBRMaterial('mat_' + Math.random(), scene);
    mat.albedoColor = maps ? BABYLON.Color3.White() : BABYLON.Color3.FromHexString(baseHex);
    mat.metallic = cfg.metalness ?? preset.metalness ?? 0.2;
    mat.roughness = cfg.roughness ?? preset.roughness ?? 0.35;
    mat.environmentIntensity = cfg.envMapIntensity ?? preset.envMapIntensity ?? 1.3;
    mat.wireframe = Boolean(cfg.wireframe);
    mat.backFaceCulling = true;

    if (maps) {
      mat.albedoTexture = maps.albedo;
      mat.bumpTexture = maps.bump;
      mat.bumpTexture.level = cfg.bumpScale ?? preset.bumpScale ?? 0.16;
      if (maps.emissive) {
        mat.emissiveTexture = maps.emissive;
        mat.emissiveColor = BABYLON.Color3.FromHexString(cfg.emissive || accHex);
        mat.emissiveIntensity = cfg.emissiveIntensity ?? 1.6;
      }
    }

    if (cfg.emissive || preset.emissive) {
      mat.emissiveColor = BABYLON.Color3.FromHexString(cfg.emissive || preset.emissive);
      mat.emissiveIntensity = cfg.emissiveIntensity ?? preset.emissiveIntensity ?? 1.8;
    }

    const cc = cfg.clearcoat ?? preset.clearcoat ?? 0;
    if (cc > 0) {
      mat.clearCoat.isEnabled = true;
      mat.clearCoat.intensity = cc;
      mat.clearCoat.roughness = cfg.clearcoatRoughness ?? preset.clearcoatRoughness ?? 0.08;
    }

    const irid = cfg.iridescence ?? preset.iridescence ?? 0;
    if (irid > 0) {
      mat.iridescence.isEnabled = true;
      mat.iridescence.intensity = irid;
      mat.iridescence.indexOfRefraction = 1.6;
    }

    const trans = cfg.transmission ?? preset.transmission ?? 0;
    if (trans > 0) {
      mat.alpha = cfg.opacity ?? preset.opacity ?? 0.48;
      mat.transparencyMode = BABYLON.PBRMaterial.PBRMATERIAL_ALPHABLEND;
      mat.subSurface.isTranslucencyEnabled = true;
      mat.subSurface.translucencyIntensity = 0.65;
      mat.subSurface.indexOfRefraction = cfg.ior ?? preset.ior ?? 1.5;
    } else if ((cfg.opacity ?? preset.opacity ?? 1) < 1) {
      mat.alpha = cfg.opacity ?? preset.opacity;
      mat.transparencyMode = BABYLON.PBRMaterial.PBRMATERIAL_ALPHABLEND;
    }
    return mat;
  }

  function makeLabelTexture(lbl = {}) {
    const dt = new BABYLON.DynamicTexture('lbl_' + Math.random(), { width: 1024, height: 512 }, scene, true);
    const ctx = dt.getContext();
    dt.hasAlpha = !lbl.bgColor || lbl.bgColor === 'transparent';
    ctx.clearRect(0, 0, 1024, 512);
    if (lbl.bgColor && lbl.bgColor !== 'transparent') { ctx.fillStyle = lbl.bgColor; ctx.fillRect(0, 0, 1024, 512); }
    const text = lbl.text || 'HYPOBHO';
    const acc = lbl.accentColor || CFG.accentColor || '#00e5ff';
    ctx.save(); ctx.translate(512, 256); if (lbl.vertical) ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = lbl.color || '#FFFFFF';
    ctx.shadowColor = acc; ctx.shadowBlur = 22;
    ctx.font = '800 ' + (lbl.fontSize || (lbl.vertical ? 58 : 96)) + 'px "Segoe UI", sans-serif';
    ctx.fillText(lbl.vertical ? text.split('').join(' ') : text, 0, lbl.subtext ? -26 : 0);
    if (lbl.subtext) { ctx.shadowBlur = 0; ctx.font = '600 32px "Segoe UI", sans-serif'; ctx.fillStyle = acc; ctx.fillText(lbl.subtext, 0, 44); }
    ctx.restore();
    dt.update();
    return dt;
  }

  const root = new BABYLON.TransformNode('root', scene);
  const explodeItems = [];
  function regExp(mesh, off) {
    if (off && (off[0] || off[1] || off[2])) explodeItems.push({ mesh, base: mesh.position.clone(), off: new BABYLON.Vector3(...off) });
  }

  function buildPreset(name) {
    const acc = CFG.accentColor || '#00e5ff';
    const mainCfg = { ...(CFG.material || {}) };
    const mk = (mesh, mat, pos = [0, 0, 0], rot = [0, 0, 0], exp = null) => {
      mesh.material = mat;
      mesh.position.set(...pos);
      mesh.rotation.set(rot[0] * Math.PI / 180, rot[1] * Math.PI / 180, rot[2] * Math.PI / 180);
      mesh.parent = root;
      if (exp) regExp(mesh, exp);
      return mesh;
    };

    if (name === 'water_bottle') {
      // Sculpted high-segment double-wall flagship bottle (real rounded base, shoulder curve, ergonomic bevels!)
      const prof = [
        [0.01, -1.52], [0.42, -1.52], [0.54, -1.44], [0.59, -1.26],
        [0.59, 0.48], [0.57, 0.66], [0.50, 0.84], [0.42, 0.99], [0.42, 1.12]
      ].map(p => new BABYLON.Vector3(p[0], p[1], 0));
      const bodyMat = CFG.showInternalCore
        ? makeMaterial({ preset: 'tinted_glass', color: mainCfg.color || '#0675ad', opacity: 0.40, transmission: 0.72, roughness: 0.06, textureEffects: mainCfg.textureEffects }, 2.0, 1.4)
        : makeMaterial({ preset: 'brushed_steel', ...mainCfg }, 2.0, 1.4);
      const body = mk(BABYLON.MeshBuilder.CreateLathe('body', { shape: prof, tessellation: 96, sideOrientation: BABYLON.Mesh.DOUBLESIDE }, scene), bodyMat, [0,0,0], [0,0,0], [0,-0.32,0]);

      // Protective matte-rubber base bumper boot
      const bootProf = [[0.44,-1.54],[0.57,-1.47],[0.605,-1.28],[0.605,-1.18],[0.59,-1.18]].map(p => new BABYLON.Vector3(p[0],p[1],0));
      mk(BABYLON.MeshBuilder.CreateLathe('boot', { shape: bootProf, tessellation: 96 }, scene), makeMaterial({ preset: 'matte_rubber', color: '#0d121a' }), [0,0,0], [0,0,0], [0,-0.78,0]);

      // Brushed stainless neck collar + glowing cyan LED filter-status ring
      const steel = makeMaterial({ preset: 'brushed_steel', color: '#aeb9c4' }, 2.5, 0.5);
      const obs = makeMaterial({ preset: 'matte_obsidian', color: '#11161f' }, 2, 1);
      const neon = makeMaterial({ preset: 'emissive_neon', color: acc, emissive: acc, emissiveIntensity: 2.2 });
      mk(BABYLON.MeshBuilder.CreateCylinder('collar', { diameter: 0.89, height: 0.14, tessellation: 96 }, scene), steel, [0,1.15,0], [0,0,0], [0,0.55,0]);
      mk(BABYLON.MeshBuilder.CreateTorus('led', { diameter: 0.90, thickness: 0.036, tessellation: 96 }, scene), neon, [0,1.24,0], [0,0,0], [0,0.82,0]);

      // Precision chamfered twist cap with knurled grip!
      const capProf = [[0.01,1.23],[0.425,1.23],[0.45,1.27],[0.45,1.60],[0.41,1.67],[0.01,1.67]].map(p => new BABYLON.Vector3(p[0],p[1],0));
      mk(BABYLON.MeshBuilder.CreateLathe('cap', { shape: capProf, tessellation: 96 }, scene), makeMaterial({ preset: 'matte_obsidian', color: '#151b26', textureEffects: ['knurled_metal'], textureScale: 2.2 }), [0,0,0], [0,0,0], [0,1.28,0]);
      // Sculpted steel carry loop arch
      const loopPts = [];
      for (let i = 0; i <= 24; i++) { const a = (i / 24) * Math.PI; loopPts.push(new BABYLON.Vector3(Math.cos(a) * 0.30, 1.66 + Math.sin(a) * 0.28, 0)); }
      mk(BABYLON.MeshBuilder.CreateTube('loop', { path: loopPts, radius: 0.042, tessellation: 24, cap: BABYLON.Mesh.CAP_ALL }, scene), steel, [0,0,0], [0,0,0], [0,1.72,0]);

      // Internal multi-stage carbon filter core!
      if (CFG.showInternalCore || CFG.animation === 'explode_parts') {
        mk(BABYLON.MeshBuilder.CreateCylinder('filterCore', { diameter: 0.48, height: 1.08, tessellation: 64 }, scene), obs, [0,0.34,0], [0,0,0], [0,0.40,0]);
        for (const yy of [0.02, 0.34, 0.66]) {
          mk(BABYLON.MeshBuilder.CreateTorus('stageRing', { diameter: 0.505, thickness: 0.042, tessellation: 64 }, scene), neon, [0,yy,0], [0,0,0], [0,0.40,0]);
        }
        mk(BABYLON.MeshBuilder.CreateCylinder('dipTube', { diameter: 0.09, height: 1.25, tessellation: 24 }, scene), makeMaterial({ preset: 'frosted_glass', color: '#7ceeff', opacity: 0.65 }), [0,-0.45,0], [0,0,0], [0,0.05,0]);
      }

      // Crisp curved brand label decal outside the glass body (never hidden behind transmission!)
      if (CFG.label?.text) {
        const useVert = CFG.label.vertical ?? false;
        const lTex = makeLabelTexture({ ...CFG.label, vertical: useVert, fontSize: useVert ? 64 : 112, bgColor: 'transparent' });
        lTex.uScale = -1;
        lTex.uOffset = 1;
        lTex.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
        lTex.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
        const lMat = new BABYLON.StandardMaterial('lblMat', scene);
        lMat.diffuseTexture = lTex;
        lMat.emissiveTexture = lTex;
        lMat.emissiveColor = BABYLON.Color3.White();
        lMat.diffuseColor = BABYLON.Color3.Black();
        lMat.specularColor = BABYLON.Color3.Black();
        lMat.backFaceCulling = true;
        lMat.useAlphaFromDiffuseTexture = true;
        const decal = BABYLON.MeshBuilder.CreateCylinder(
          'label',
          { diameter: 1.225, height: useVert ? 1.35 : 0.62, tessellation: 64, arc: useVert ? 0.32 : 0.44, openEnded: true },
          scene
        );
        decal.renderingGroupId = CFG.showInternalCore ? 1 : 0;
        mk(decal, lMat, [0, useVert ? -0.24 : -0.78, 0], [0, useVert ? 32 : 12, 0], [0, -0.32, 0]);
      }
      void body;
    } else if (name === 'soda_can') {
      const prof = [[0.01,-1.1],[0.45,-1.1],[0.56,-0.98],[0.58,-0.88],[0.58,0.88],[0.54,1.04],[0.50,1.12],[0.01,1.12]].map(p => new BABYLON.Vector3(p[0],p[1],0));
      mk(BABYLON.MeshBuilder.CreateLathe('can', { shape: prof, tessellation: 96 }, scene), makeMaterial({ preset: 'anodized_aluminum', textureEffects: mainCfg.textureEffects || ['brushed_linear','condensation_droplets'], ...mainCfg }, 2, 1.3));
      const chr = makeMaterial({ preset: 'polished_chrome' });
      mk(BABYLON.MeshBuilder.CreateTorus('canRim', { diameter: 1.02, thickness: 0.055, tessellation: 96 }, scene), chr, [0,1.11,0], [0,0,0], [0,0.45,0]);
      mk(BABYLON.MeshBuilder.CreateBox('tab', { width: 0.18, height: 0.025, depth: 0.36 }, scene), chr, [0,1.15,0.06], [0,0,0], [0,0.75,0]);
    } else if (name === 'gem_crystal') {
      const ice = makeMaterial({ preset: 'ice_crystal', color: mainCfg.color || acc, textureEffects: ['frost_ice'], ...mainCfg });
      const core = makeMaterial({ preset: 'emissive_neon', color: acc, emissive: acc, emissiveIntensity: 2.8 });
      mk(BABYLON.MeshBuilder.CreatePolyhedron('gem', { type: 1, size: 0.92 }, scene), ice, [0,0,0], [18,24,10]);
      mk(BABYLON.MeshBuilder.CreatePolyhedron('gemCore', { type: 1, size: 0.38 }, scene), core, [0,0,0]);
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2;
        mk(BABYLON.MeshBuilder.CreatePolyhedron('shard' + i, { type: 1, size: 0.30 }, scene), ice, [Math.cos(a)*0.82,-0.55,Math.sin(a)*0.82], [20,a*57,28], [Math.cos(a)*0.35,-0.25,Math.sin(a)*0.35]);
      }
    } else if (name === 'smartphone') {
      mk(BABYLON.MeshBuilder.CreateBox('frame', { width: 1.18, height: 2.38, depth: 0.13 }, scene), makeMaterial({ preset: 'titanium', ...mainCfg }));
      const scrTex = makeLabelTexture({ text: CFG.label?.text || 'HYPOBHO', subtext: CFG.label?.subtext || 'PURE OS', bgColor: '#050c18', color: '#FFFFFF', accentColor: acc, fontSize: 108 });
      const sm = new BABYLON.StandardMaterial('scr', scene); sm.emissiveTexture = scrTex; sm.diffuseTexture = scrTex;
      mk(BABYLON.MeshBuilder.CreatePlane('screen', { width: 1.08, height: 2.24 }, scene), sm, [0,0,-0.068]);
      mk(BABYLON.MeshBuilder.CreateBox('camBump', { width: 0.48, height: 0.48, depth: 0.05 }, scene), makeMaterial({ preset: 'matte_obsidian' }), [-0.26,0.78,0.08], [0,0,0], [0,0,0.4]);
      for (const [cx,cy] of [[-0.36,0.88],[-0.16,0.88],[-0.36,0.68]]) {
        mk(BABYLON.MeshBuilder.CreateCylinder('lens', { diameter: 0.17, height: 0.04, tessellation: 36 }, scene), makeMaterial({ preset: 'clear_glass', color: '#0ea5e9' }), [cx,cy,0.115], [90,0,0]);
      }
    } else if (name === 'mug') {
      const prof = [[0.01,-0.82],[0.58,-0.82],[0.64,-0.74],[0.64,0.78],[0.57,0.82],[0.55,-0.68],[0.01,-0.68]].map(p => new BABYLON.Vector3(p[0],p[1],0));
      const cm = makeMaterial({ preset: 'ceramic', ...mainCfg });
      mk(BABYLON.MeshBuilder.CreateLathe('mug', { shape: prof, tessellation: 72 }, scene), cm);
      const hp = [new BABYLON.Vector3(0.58,0.45,0), new BABYLON.Vector3(1.06,0.36,0), new BABYLON.Vector3(1.12,-0.1,0), new BABYLON.Vector3(0.95,-0.46,0), new BABYLON.Vector3(0.58,-0.42,0)];
      mk(BABYLON.MeshBuilder.CreateTube('handle', { path: hp, radius: 0.09, tessellation: 24, cap: BABYLON.Mesh.CAP_ALL }, scene), cm);
      mk(BABYLON.MeshBuilder.CreateCylinder('coffee', { diameter: 1.08, height: 0.06, tessellation: 48 }, scene), makeMaterial({ preset: 'water_liquid', color: '#3b2010' }), [0,0.58,0]);
    } else if (name === 'trophy') {
      const g = makeMaterial({ preset: 'gold', ...mainCfg });
      mk(BABYLON.MeshBuilder.CreateBox('base', { width: 1.25, height: 0.42, depth: 1.25 }, scene), makeMaterial({ preset: 'marble', color: '#111827' }), [0,-1.18,0], [0,0,0], [0,-0.45,0]);
      mk(BABYLON.MeshBuilder.CreateCylinder('stem', { diameterTop: 0.32, diameterBottom: 0.68, height: 0.72, tessellation: 64 }, scene), g, [0,-0.62,0]);
      const cup = [[0.01,-0.25],[0.36,-0.12],[0.70,0.45],[0.74,1.02],[0.66,1.05],[0.60,0.48],[0.01,0]].map(p => new BABYLON.Vector3(p[0],p[1],0));
      mk(BABYLON.MeshBuilder.CreateLathe('cup', { shape: cup, tessellation: 72 }, scene), g, [0,0,0], [0,0,0], [0,0.4,0]);
    } else if (name === 'planet_ringed') {
      mk(BABYLON.MeshBuilder.CreateSphere('planet', { diameter: 1.9, segments: 64 }, scene), makeMaterial({ preset: 'marble', color: '#0ea5e9', secondaryColor: '#0c4a6e', ...mainCfg }));
      mk(BABYLON.MeshBuilder.CreateTorus('ring', { diameter: 3.1, thickness: 0.14, tessellation: 96 }, scene), makeMaterial({ preset: 'holographic', color: acc, opacity: 0.8 }), [0,0,0], [18,12,0]);
      mk(BABYLON.MeshBuilder.CreateSphere('moon', { diameter: 0.36, segments: 32 }, scene), makeMaterial({ preset: 'polished_chrome' }), [1.85,0.45,0.4]);
    } else {
      mk(BABYLON.MeshBuilder.CreateSphere('hero', { diameter: 1.8, segments: 64 }, scene), makeMaterial({ preset: 'brushed_steel', ...mainCfg }));
    }
  }

  function buildPart(p) {
    const seg = p.radialSegments || 48;
    let m;
    switch (p.shape) {
      case 'box':
      case 'rounded_box': {
        const [w, h, d] = p.size || [1, 1, 1];
        m = BABYLON.MeshBuilder.CreateBox(p.name || 'box', { width: w, height: h, depth: d }, scene);
        break;
      }
      case 'cylinder':
        m = BABYLON.MeshBuilder.CreateCylinder(p.name || 'cyl', { diameterTop: (p.topRadius ?? p.radius ?? 0.5) * 2, diameterBottom: (p.bottomRadius ?? p.radius ?? 0.5) * 2, height: p.height ?? 1, tessellation: seg }, scene);
        break;
      case 'capsule':
        m = BABYLON.MeshBuilder.CreateCapsule(p.name || 'cap', { radius: p.radius ?? 0.4, height: (p.height ?? 1.0) + (p.radius ?? 0.4) * 2, tessellation: seg }, scene);
        break;
      case 'sphere':
        m = BABYLON.MeshBuilder.CreateSphere(p.name || 'sph', { diameter: (p.radius ?? 0.6) * 2, segments: seg }, scene);
        break;
      case 'torus':
        m = BABYLON.MeshBuilder.CreateTorus(p.name || 'tor', { diameter: (p.radius ?? 0.6) * 2, thickness: (p.tubeRadius ?? 0.16) * 2, tessellation: seg }, scene);
        break;
      case 'cone':
        m = BABYLON.MeshBuilder.CreateCylinder(p.name || 'cone', { diameterTop: 0, diameterBottom: (p.radius ?? 0.55) * 2, height: p.height ?? 1.2, tessellation: seg }, scene);
        break;
      case 'lathe': {
        const pts = (p.points || [[0.01,-1],[0.55,-1],[0.58,0.5],[0.42,0.85],[0.38,1.05]]).map(pt => new BABYLON.Vector3(pt[0], pt[1], 0));
        m = BABYLON.MeshBuilder.CreateLathe(p.name || 'lathe', { shape: pts, tessellation: seg }, scene);
        break;
      }
      case 'tube': {
        const pts = (p.points || [[-0.6,0,0],[0,0.6,0],[0.6,0,0]]).map(pt => new BABYLON.Vector3(pt[0], pt[1] ?? 0, pt[2] ?? 0));
        m = BABYLON.MeshBuilder.CreateTube(p.name || 'tube', { path: pts, radius: p.tubeRadius ?? 0.08, tessellation: 24, cap: BABYLON.Mesh.CAP_ALL }, scene);
        break;
      }
      case 'icosahedron':
        m = BABYLON.MeshBuilder.CreatePolyhedron(p.name || 'ico', { type: 3, size: p.radius ?? 0.65 }, scene);
        break;
      case 'octahedron':
        m = BABYLON.MeshBuilder.CreatePolyhedron(p.name || 'oct', { type: 1, size: p.radius ?? 0.65 }, scene);
        break;
      case 'dodecahedron':
        m = BABYLON.MeshBuilder.CreatePolyhedron(p.name || 'dod', { type: 2, size: p.radius ?? 0.65 }, scene);
        break;
      default:
        m = BABYLON.MeshBuilder.CreateSphere(p.name || 'sph', { diameter: 1.2, segments: seg }, scene);
    }
    m.material = makeMaterial({ ...(CFG.material || {}), ...(p.material || {}) });
    if (p.position) m.position.set(...p.position);
    if (p.rotationDeg) m.rotation.set(p.rotationDeg[0]*Math.PI/180, p.rotationDeg[1]*Math.PI/180, p.rotationDeg[2]*Math.PI/180);
    if (p.scale) m.scaling.set(...p.scale);
    m.parent = root;
    if (p.explodeOffset) regExp(m, p.explodeOffset);
  }

  let customAnimate = null;
  try {
    if (CFG.modelPathUrl) {
      const res = await BABYLON.SceneLoader.ImportMeshAsync('', '/input-model/', CFG.modelFileName, scene);
      const ovMat = CFG.material && Object.keys(CFG.material).length > 0 ? makeMaterial(CFG.material) : null;
      for (const m of res.meshes) {
        if (!m.parent && m !== root) m.parent = root;
        if (ovMat && m.getTotalVertices && m.getTotalVertices() > 0) m.material = ovMat;
      }
    } else if (CFG.customJs) {
      const fn = new Function('ctx', CFG.customJs);
      const ret = await fn({ BABYLON, scene, root, makeMaterial, makeLabelTexture, params: CFG.params || {}, accentColor: CFG.accentColor || '#00e5ff' });
      if (typeof ret === 'function') customAnimate = ret;
    } else if (Array.isArray(CFG.parts) && CFG.parts.length > 0) {
      for (const p of CFG.parts) buildPart(p);
    } else {
      buildPreset(CFG.preset || 'water_bottle');
    }

    // Auto-frame camera cleanly to bounding box of root children!
    const bounds = root.getHierarchyBoundingVectors(true);
    const size = bounds.max.subtract(bounds.min);
    const center = bounds.min.add(size.scale(0.5));
    const maxDim = Math.max(size.y, size.x, 1.2);
    const dist = CFG.cameraDistance || (maxDim * 2.35 + Math.max(size.z * 0.4, 0.5));
    camera.target = center;
    camera.radius = dist;
    window.__fitDist = dist;
    window.__fitTarget = center;
    const baseAlpha = -Math.PI / 2;
    const baseBeta = Math.PI / 2.15;

    // Optional studio floor pedestal (glossy_mirror / matte_shadow) aligned under model bounds
    if (CFG.groundFloor && CFG.groundFloor !== 'none') {
      const floor = BABYLON.MeshBuilder.CreateDisc('studioFloor', { radius: maxDim * 1.45, tessellation: 72 }, scene);
      floor.rotation.x = Math.PI / 2;
      floor.position.set(center.x, bounds.min.y - 0.02, center.z);
      const fm = new BABYLON.PBRMaterial('floorMat', scene);
      fm.albedoColor = BABYLON.Color3.FromHexString(CFG.lighting === 'studio_bright' ? '#d8e2ec' : '#0a0f18');
      fm.metallic = CFG.groundFloor === 'glossy_mirror' ? 0.92 : 0.12;
      fm.roughness = CFG.groundFloor === 'glossy_mirror' ? 0.08 : 0.72;
      fm.alpha = 0.82;
      fm.transparencyMode = BABYLON.PBRMaterial.PBRMATERIAL_ALPHABLEND;
      floor.material = fm;
    }

    // Optional 3D atmospheric particles (dust_motes, sparks, bubbles, snow)
    const atmoItems = [];
    if (CFG.atmosphereParticles && CFG.atmosphereParticles !== 'none') {
      const ar = rng(4242);
      const pMat = new BABYLON.StandardMaterial('atmoMat', scene);
      const pCol = CFG.atmosphereParticles === 'sparks' ? '#ff9922' : CFG.atmosphereParticles === 'snow' ? '#ffffff' : (CFG.accentColor || '#00e5ff');
      pMat.emissiveColor = BABYLON.Color3.FromHexString(pCol);
      pMat.diffuseColor = BABYLON.Color3.Black();
      pMat.alpha = CFG.atmosphereParticles === 'bubbles' ? 0.55 : 0.82;
      for (let i = 0; i < 48; i++) {
        const sz = (CFG.atmosphereParticles === 'bubbles' ? 0.045 : 0.028) * (0.5 + ar() * 1.4);
        const sp = BABYLON.MeshBuilder.CreateSphere('atmo_' + i, { diameter: sz, segments: 8 }, scene);
        sp.material = pMat;
        const rad = maxDim * (0.45 + ar() * 0.95);
        const ang = ar() * Math.PI * 2;
        const yy = bounds.min.y + ar() * (size.y * 1.4);
        sp.position.set(center.x + Math.cos(ang) * rad, yy, center.z + Math.sin(ang) * rad);
        atmoItems.push({ mesh: sp, ang, rad, y0: yy, spd: 0.3 + ar() * 0.9, phase: ar() * Math.PI * 2 });
      }
    }

    window.__exportGlbUpload = async () => {
      const glb = await BABYLON.GLTF2Export.GLBAsync(scene, 'model', {
        shouldExportNode: (node) => node === root || (node.isDescendantOf && node.isDescendantOf(root)),
      });
      const blob = glb.glTFFiles['model.glb'];
      if (!blob) throw new Error('GLBAsync produced no model.glb buffer');
      const r = await fetch('/__upload_glb', { method: 'POST', body: blob });
      if (!r.ok) throw new Error('GLB upload failed: ' + r.status);
      return blob.size;
    };

    window.__setAngle = (yawRad, pitchRad = 0) => {
      for (const ex of explodeItems) ex.mesh.position.copyFrom(ex.base);
      root.position.set(0, 0, 0);
      root.rotation.set(pitchRad, yawRad, 0);
      camera.alpha = baseAlpha;
      camera.beta = baseBeta;
      camera.radius = window.__fitDist;
      camera.target = window.__fitTarget;
      scene.render();
    };

    window.__setTime = (tSec, frame, totalFrames) => {
      const p = totalFrames > 1 ? frame / (totalFrames - 1) : 0;
      const mode = CFG.animation || 'turntable_360';
      root.scaling.set(1, 1, 1);
      root.position.set(0, 0, 0);
      root.rotation.set(0, 0, 0);
      for (const ex of explodeItems) ex.mesh.position.copyFrom(ex.base);

      if (mode === 'turntable_360') {
        root.rotation.y = p * Math.PI * 2;
        root.position.y = Math.sin(p * Math.PI * 2) * 0.05;
      } else if (mode === 'hero_float') {
        root.rotation.y = -0.35 + Math.sin(tSec * 0.9) * 0.35;
        root.rotation.x = Math.sin(tSec * 0.65) * 0.07;
        root.position.y = Math.sin(tSec * 1.8) * 0.12;
      } else if (mode === 'pendulum') {
        root.rotation.y = Math.sin(p * Math.PI * 2) * 0.68;
      } else if (mode === 'reveal_zoom') {
        const e = 1 - Math.pow(1 - Math.min(1, p * 1.6), 3);
        root.scaling.setAll(0.62 + 0.38 * e);
        root.rotation.y = (1 - e) * -1.4 + p * 0.5;
      } else if (mode === 'pulse_glow') {
        root.rotation.y = p * Math.PI * 0.7;
        root.scaling.setAll(1 + Math.sin(tSec * 4.2) * 0.045);
      } else if (mode === 'explode_parts') {
        const e = Math.sin(p * Math.PI);
        root.rotation.y = -0.42 + p * 1.05;
        for (const ex of explodeItems) ex.mesh.position.copyFrom(ex.base.add(ex.off.scale(e)));
      } else {
        root.rotation.y = -0.38;
      }

      // Cinema camera choreography!
      const cm = CFG.cameraMove || 'static';
      const easeIO = p < 0.5 ? 4*p*p*p : 1 - Math.pow(-2*p + 2, 3) / 2;
      camera.alpha = baseAlpha;
      camera.beta = baseBeta;
      camera.radius = dist;
      camera.target = center.clone();
      if (cm === 'orbit_360') {
        camera.alpha = baseAlpha + p * Math.PI * 2;
      } else if (cm === 'dolly_in') {
        camera.radius = dist * (1.28 - 0.36 * easeIO);
        camera.alpha = baseAlpha + (easeIO - 0.5) * 0.28;
      } else if (cm === 'dolly_out') {
        camera.radius = dist * (0.86 + 0.38 * easeIO);
      } else if (cm === 'crane_up') {
        camera.beta = baseBeta + 0.22 - 0.45 * easeIO;
        camera.alpha = baseAlpha + (easeIO - 0.5) * 0.35;
      } else if (cm === 'low_hero_pan') {
        camera.beta = baseBeta + 0.26;
        camera.alpha = baseAlpha - 0.55 + easeIO * 1.1;
        camera.radius = dist * 0.94;
      } else if (cm === 'handheld_drift') {
        camera.alpha = baseAlpha + Math.sin(tSec * 1.1) * 0.14;
        camera.beta = baseBeta + Math.cos(tSec * 0.85) * 0.06;
        camera.radius = dist * (1 + Math.sin(tSec * 0.65) * 0.05);
      }

      for (const a of atmoItems) {
        const dir = CFG.atmosphereParticles === 'snow' ? -0.45 : CFG.atmosphereParticles === 'bubbles' || CFG.atmosphereParticles === 'sparks' ? 0.65 : 0.18;
        const span = Math.max(2.0, size.y * 1.5);
        const rawY = a.y0 + tSec * a.spd * dir;
        const wrapY = bounds.min.y + (((rawY - bounds.min.y) % span) + span) % span;
        const curAng = a.ang + tSec * 0.25 * a.spd;
        a.mesh.position.set(
          center.x + Math.cos(curAng) * a.rad + Math.sin(tSec * 2 + a.phase) * 0.08,
          wrapY,
          center.z + Math.sin(curAng) * a.rad
        );
      }

      if (customAnimate) customAnimate(tSec, p);
      scene.render();
    };

    window.__setTime(0, 0, 1);
    await scene.whenReadyAsync();
    scene.render();
    scene.render();
    window.__ready = true;
  } catch (err) {
    window.__initError = (err && (err.stack || err.message)) || String(err);
  }
})();
</script>
</body>
</html>`;
}

export async function create3DModel(input: Create3DModelInput): Promise<{
  outputPath: string;
  previewSheetPath?: string;
  glbPath?: string;
  engineUsed: 'babylon' | 'blender';
  blenderVersion?: string;
  format: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  framesRendered: number;
  hasAlpha: boolean;
}> {
  const chosenEngine =
    input.engine === 'blender'
      ? 'blender'
      : input.engine === 'babylon'
      ? 'babylon'
      : input.blenderScript || (input.modelPath && /\.(blend|fbx)$/i.test(input.modelPath))
      ? 'blender'
      : 'babylon';

  if (chosenEngine === 'blender') {
    const res = await renderWithBlender({
      preset: input.preset,
      modelPath: input.modelPath,
      blenderScript: input.blenderScript,
      color: input.material?.color,
      accentColor: input.accentColor,
      materialPreset: input.material?.preset,
      showInternalCore: input.showInternalCore,
      textureEffect: input.material?.textureEffect || input.material?.textureEffects?.[0],
      lighting: input.lighting,
      animation:
        input.animation === 'explode_parts' || input.animation === 'hero_float' || input.animation === 'static_still'
          ? input.animation
          : 'turntable_360',
      renderEngine: input.renderEngine || 'EEVEE',
      samples: input.samples,
      cameraMove: input.cameraMove,
      groundFloor: input.groundFloor,
      bloom: input.bloom,
      dofFstop: input.dofFstop,
      durationSec: input.durationSec,
      fps: input.fps,
      width: input.width,
      height: input.height,
      outputFormat: input.outputFormat,
      backgroundColor: input.backgroundColor,
      exportGlb: input.exportGlb,
      createPreviewSheet: input.createPreviewSheet,
      outputFileName: input.outputFileName,
      outputPath: input.outputPath,
    });
    return { ...res, engineUsed: 'blender' };
  }

  const binary = detectChromiumBrowser();
  if (!binary) {
    const bInfo = detectBlender();
    if (bInfo.available) {
      throw new Error('No Chromium browser found for Babylon.js. Pass engine="blender" or install Chrome/Edge.');
    }
    throw new Error('No Chromium browser found to render Babylon.js 3D models.');
  }

  const babylonFiles = resolveBabylonDirs();
  const ffmpeg = await requireFfmpeg();

  const outFmt = input.outputFormat ?? 'webm_alpha';
  const isStill = outFmt === 'png' || outFmt === 'png_alpha';
  const width = Math.max(128, Math.min(3840, Math.round(input.width ?? (isStill ? 1024 : 1080))));
  const height = Math.max(128, Math.min(3840, Math.round(input.height ?? (isStill ? 1024 : 1920))));
  const fps = isStill ? 1 : Math.max(12, Math.min(60, Math.round(input.fps ?? 30)));
  const durationSec = isStill ? 0 : Math.max(0.2, Math.min(120, input.durationSec ?? 3.5));
  const totalFrames = isStill ? 1 : Math.max(2, Math.round(durationSec * fps));
  const ext = isStill ? '.png' : outFmt === 'mov_alpha' || outFmt === 'prores_alpha' ? '.mov' : outFmt === 'mp4' ? '.mp4' : '.webm';

  let resolvedModelPath: string | undefined;
  let modelFileName: string | undefined;
  if (input.modelPath) {
    resolvedModelPath = path.resolve(input.modelPath);
    if (!fs.existsSync(resolvedModelPath)) throw new Error(`3D model file not found: ${resolvedModelPath}`);
    const modelExt = path.extname(resolvedModelPath).toLowerCase();
    if (modelExt === '.blend' || modelExt === '.fbx') {
      throw new Error(`${modelExt} requires engine="blender" in create_3d_model (or use render_with_blender).`);
    }
    if (!['.glb', '.gltf', '.obj'].includes(modelExt)) {
      throw new Error(`Unsupported 3D model format "${modelExt}". Use .glb, .gltf, .obj, or .blend/.fbx with Blender.`);
    }
    modelFileName = path.basename(resolvedModelPath);
  }

  const outDir = getStudioSubdir('models');
  const stem = input.preset || (modelFileName ? path.basename(modelFileName, path.extname(modelFileName)) : 'babylon-3d');
  const fileName = safeFileName(input.outputFileName || `model-${stem}-${Date.now()}${ext}`, ext);
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const cfgPayload = {
    preset: input.preset,
    parts: input.parts,
    modelPathUrl: resolvedModelPath ? `/input-model/${encodeURIComponent(modelFileName!)}` : undefined,
    modelFileName,
    customJs: input.customJs,
    params: input.params,
    material: input.material,
    accentColor: input.accentColor || '#00e5ff',
    label: input.label,
    showInternalCore: input.showInternalCore,
    lighting: input.lighting || 'studio_dark',
    animation: input.animation || (isStill ? 'static_still' : 'turntable_360'),
    cameraMove: input.cameraMove || 'static',
    groundFloor: input.groundFloor || 'none',
    atmosphereParticles: input.atmosphereParticles || 'none',
    width,
    height,
    outputFormat: outFmt,
    backgroundColor: input.backgroundColor,
    cameraDistance: input.cameraDistance,
    fov: input.fov,
  };

  const html = buildBabylonStudioHtml(JSON.stringify(cfgPayload).replace(/</g, '\\u003c'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-babylon-'));

  logEvent('info', 'vfx', 'model3d_start', `Rendering Babylon.js 3D "${stem}" (${width}x${height}, ${outFmt}${isStill ? '' : `, ${totalFrames}f @ ${fps}fps`})...`);

  let glbPath: string | undefined;
  let glbTargetPath: string | undefined;
  if (input.exportGlb) {
    glbTargetPath = path.join(outDir, `${path.basename(outputPath, ext)}.glb`);
  }
  const assetServer = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/__upload_glb' && req.method === 'POST' && glbTargetPath) {
      const ws = fs.createWriteStream(glbTargetPath);
      req.pipe(ws);
      ws.on('finish', () => {
        glbPath = glbTargetPath;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      ws.on('error', (err) => {
        res.writeHead(500);
        res.end(err.message);
      });
      return;
    }
    if (reqPath === '/' || reqPath === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (reqPath === '/babylon/babylon.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      fs.createReadStream(babylonFiles.core).pipe(res);
      return;
    }
    if (reqPath === '/babylon/babylonjs.loaders.min.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      fs.createReadStream(babylonFiles.loaders).pipe(res);
      return;
    }
    if (reqPath === '/babylon/babylonjs.serializers.min.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      fs.createReadStream(babylonFiles.serializers).pipe(res);
      return;
    }
    if (resolvedModelPath && reqPath.startsWith('/input-model/')) {
      const extLow = path.extname(resolvedModelPath).toLowerCase();
      const ct = extLow === '.glb' ? 'model/gltf-binary' : extLow === '.gltf' ? 'model/gltf+json' : 'text/plain';
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': fs.statSync(resolvedModelPath).size });
      fs.createReadStream(resolvedModelPath).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve, reject) => {
    assetServer.on('error', reject);
    assetServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = assetServer.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const browser = await chromium.launch({
    executablePath: binary.path,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--headless=new', '--ignore-gpu-blocklist', '--enable-webgl'],
  });

  let previewSheetPath: string | undefined;

  try {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('crash', () => errors.push('Browser tab crashed'));

    await page.route(/^https?:\/\//, (route) => {
      if (route.request().url().startsWith(baseUrl)) return route.continue();
      return route.abort();
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => {
        const w = window as unknown as { __ready?: boolean; __setTime?: unknown; __initError?: string };
        return Boolean((w.__ready && typeof w.__setTime === 'function') || w.__initError);
      },
      undefined,
      { timeout: 60_000 }
    ).catch(() => {
      throw new Error(`Babylon.js scene timed out. Errors: ${errors.join(' | ') || '(none)'}`);
    });
    const initErr = await page.evaluate(() => (window as unknown as { __initError?: string }).__initError);
    if (initErr) throw new Error(`Babylon.js scene error: ${initErr}`);

    const omitBg = outFmt === 'png_alpha' || outFmt === 'webm_alpha' || outFmt === 'mov_alpha' || outFmt === 'prores_alpha';
    if (isStill) {
      await page.evaluate(() => {
        const w = window as unknown as { __setTime: (a: number, b: number, c: number) => void };
        w.__setTime(0, 0, 1);
      });
      await page.screenshot({ path: outputPath, omitBackground: omitBg });
    } else {
      // Zero-disk streaming pipe straight into FFmpeg (2-3x faster 3D video renders!)
      const hw = outFmt === 'mp4' ? await detectHardwareEncoder() : 'libx264';
      const outArgs =
        outFmt === 'mov_alpha'
          ? ['-c:v', 'qtrle', '-pix_fmt', 'argb', outputPath]
          : outFmt === 'prores_alpha'
          ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', outputPath]
          : outFmt === 'mp4'
          ? [
              '-f', 'lavfi', '-t', String(durationSec), '-i', `color=c=0x${(input.backgroundColor || '#05080f').replace('#', '')}:s=${width}x${height}:r=${fps}`,
              '-filter_complex', '[1:v][0:v]overlay=0:0,format=yuv420p[outv]',
              '-map', '[outv]',
              ...buildH264EncodeArgs(hw, 'high_bitrate'),
              '-movflags', '+faststart',
              outputPath,
            ]
          : ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-threads', '0', '-crf', '22', '-b:v', '0', '-auto-alt-ref', '0', outputPath];

      const pipeEnc = startPngPipeEncoder(ffmpeg, fps, outArgs, 300_000);
      try {
        for (let i = 0; i < totalFrames; i++) {
          await page.evaluate(
            ({ t, f, total }) => { (window as unknown as { __setTime: (a: number, b: number, c: number) => void }).__setTime(t, f, total); },
            { t: i / fps, f: i, total: totalFrames }
          );
          const buf = await page.screenshot({ omitBackground: omitBg });
          await pipeEnc.writeFrame(buf);
        }
        const encRes = await pipeEnc.finish();
        if (encRes.code !== 0) throw new Error(`FFmpeg Babylon piped encode failed: ${encRes.stderr.slice(-800)}`);
      } catch (err) {
        pipeEnc.abort();
        throw err;
      }
    }

    if (input.createPreviewSheet !== false) {
      const angles: Array<[number, number]> = [[0, 0.08], [Math.PI * 0.28, 0.14], [Math.PI * 0.5, 0.08], [-Math.PI * 0.35, 0.45]];
      const angPaths: string[] = [];
      for (let a = 0; a < angles.length; a++) {
        await page.evaluate(({ y, p }) => { (window as unknown as { __setAngle: (y: number, p: number) => void }).__setAngle(y, p); }, { y: angles[a][0], p: angles[a][1] });
        const ap = path.join(tmpDir, `angle_${a}.png`);
        await page.screenshot({ path: ap, omitBackground: omitBg });
        angPaths.push(ap);
      }
      const pOut = path.join(getStudioSubdir('frames'), `${path.basename(outputPath, ext)}-angles.png`);
      const fi: string[] = [];
      for (const ap of angPaths) fi.push('-i', ap);
      const pr = await runCommand(
        ffmpeg,
        [
          '-y', ...fi, '-filter_complex',
          angPaths.map((_, i) => `color=c=#141418:s=360x360[bg${i}];[${i}:v]scale=360:360:force_original_aspect_ratio=decrease[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2[t${i}]`).join(';') + ';[t0][t1][t2][t3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0[sheet]',
          '-map', '[sheet]', '-frames:v', '1', pOut,
        ],
        30_000
      );
      if (pr.code === 0 && fs.existsSync(pOut)) previewSheetPath = pOut;
    }

    if (input.exportGlb) {
      await page.evaluate(async () => {
        await (window as unknown as { __exportGlbUpload: () => Promise<number> }).__exportGlbUpload();
      }).catch((err) => {
        throw new Error(`GLB export failed (${errors.join(' | ') || 'no console error'}): ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => assetServer.close(() => resolve()));
  }

  try {
    logEvent('success', 'vfx', 'model3d_complete', `Created Babylon.js 3D model ${path.basename(outputPath)}${glbPath ? ' + .glb export' : ''}.`);
    return {
      outputPath,
      previewSheetPath,
      glbPath,
      engineUsed: 'babylon',
      format: outFmt,
      width,
      height,
      fps,
      durationSec,
      framesRendered: totalFrames,
      hasAlpha: outFmt === 'png_alpha' || outFmt === 'webm_alpha' || outFmt === 'mov_alpha' || outFmt === 'prores_alpha',
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
