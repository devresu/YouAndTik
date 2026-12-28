import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { detectChromiumBrowser } from './browser.js';
import { getStudioSubdir, requireFfmpeg, runCommand, safeFileName } from './media-bin.js';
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
  size?: [number, number, number]; // box / rounded_box [w,h,d]
  radius?: number;
  topRadius?: number;
  bottomRadius?: number;
  height?: number;
  tubeRadius?: number;
  bevel?: number;
  depth?: number;
  radialSegments?: number;
  points?: Array<[number, number] | [number, number, number]>; // lathe [r,y], extrude [x,y], tube [x,y,z]
  position?: [number, number, number];
  rotationDeg?: [number, number, number];
  scale?: [number, number, number];
  material?: MaterialConfig;
  explodeOffset?: [number, number, number];
}

export interface Create3DModelInput {
  preset?: ModelPresetName;
  parts?: ModelPartSpec[];
  modelPath?: string; // Optional .glb / .gltf / .obj import
  customJs?: string; // Optional raw Three.js script receiving { THREE, scene, root, makeMaterial, makeLabelTexture, helpers, params }
  params?: Record<string, string | number | boolean>;
  material?: MaterialConfig; // Default/global material (applied to presets, parts without override, or imported model when specified)
  accentColor?: string;
  label?: LabelDecalConfig;
  showInternalCore?: boolean; // For water_bottle preset: cutaway translucent body with internal glowing filter core
  lighting?: LightingPresetName;
  animation?: ModelAnimationMode;
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
  outputFormat?: 'png_alpha' | 'png' | 'webm_alpha' | 'mov_alpha' | 'mp4';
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
  brushed_steel: { color: '#9aa7b4', secondaryColor: '#5c6875', metalness: 0.95, roughness: 0.28, bumpScale: 0.03, envMapIntensity: 1.45, defaultFx: ['brushed_linear'] },
  polished_chrome: { color: '#e6eef5', secondaryColor: '#ffffff', metalness: 1.0, roughness: 0.05, envMapIntensity: 1.85 },
  matte_obsidian: { color: '#141923', secondaryColor: '#0b0e14', metalness: 0.35, roughness: 0.52, clearcoat: 0.12, envMapIntensity: 1.15, defaultFx: ['noise_grain'] },
  anodized_aluminum: { color: '#2b4a68', secondaryColor: '#1a2f44', metalness: 0.88, roughness: 0.32, envMapIntensity: 1.35, defaultFx: ['brushed_linear'] },
  titanium: { color: '#6b7280', secondaryColor: '#3f4652', metalness: 0.92, roughness: 0.34, bumpScale: 0.025, envMapIntensity: 1.4, defaultFx: ['brushed_linear'] },
  gold: { color: '#f5c451', secondaryColor: '#b7791f', metalness: 1.0, roughness: 0.16, envMapIntensity: 1.65 },
  copper: { color: '#d07a49', secondaryColor: '#8d4320', metalness: 0.98, roughness: 0.22, envMapIntensity: 1.5 },
  rose_gold: { color: '#e2a39b', secondaryColor: '#b56e67', metalness: 0.98, roughness: 0.18, envMapIntensity: 1.55 },
  glossy_plastic: { color: '#00b4d8', secondaryColor: '#0077b6', metalness: 0.04, roughness: 0.14, clearcoat: 1.0, clearcoatRoughness: 0.05, envMapIntensity: 1.2 },
  matte_plastic: { color: '#e2e8f0', secondaryColor: '#cbd5e1', metalness: 0.02, roughness: 0.72, bumpScale: 0.012, defaultFx: ['noise_grain'] },
  soft_touch_silicone: { color: '#1e293b', secondaryColor: '#0f172a', metalness: 0.0, roughness: 0.88, bumpScale: 0.015, defaultFx: ['noise_grain'] },
  clear_glass: { color: '#e0f7ff', metalness: 0.0, roughness: 0.05, transmission: 0.92, ior: 1.52, thickness: 0.6, opacity: 0.42, envMapIntensity: 1.6 },
  frosted_glass: { color: '#d8eef8', metalness: 0.0, roughness: 0.42, transmission: 0.72, ior: 1.48, thickness: 0.7, opacity: 0.72, bumpScale: 0.02, defaultFx: ['noise_grain'] },
  tinted_glass: { color: '#0284c7', metalness: 0.05, roughness: 0.08, transmission: 0.78, ior: 1.52, thickness: 0.8, opacity: 0.58, envMapIntensity: 1.6 },
  water_liquid: { color: '#00d4ff', metalness: 0.0, roughness: 0.04, transmission: 0.94, ior: 1.333, thickness: 1.1, opacity: 0.72, clearcoat: 1.0, bumpScale: 0.03, defaultFx: ['condensation_droplets'] },
  ice_crystal: { color: '#b8f2ff', secondaryColor: '#e8fbff', metalness: 0.05, roughness: 0.22, transmission: 0.82, ior: 1.31, thickness: 0.9, opacity: 0.8, bumpScale: 0.06, defaultFx: ['frost_ice'] },
  carbon_fiber: { color: '#1a1f29', secondaryColor: '#374151', metalness: 0.45, roughness: 0.34, clearcoat: 0.85, clearcoatRoughness: 0.14, bumpScale: 0.06, defaultFx: ['carbon_weave'] },
  matte_rubber: { color: '#18181b', secondaryColor: '#09090b', metalness: 0.0, roughness: 0.92, bumpScale: 0.04, defaultFx: ['noise_grain'] },
  leather: { color: '#5c3a21', secondaryColor: '#3b2210', metalness: 0.0, roughness: 0.68, bumpScale: 0.05, defaultFx: ['noise_grain'] },
  wood_oak: { color: '#9c6b3f', secondaryColor: '#5c381d', metalness: 0.0, roughness: 0.64, bumpScale: 0.045, defaultFx: ['wood_grain'] },
  concrete: { color: '#8a9198', secondaryColor: '#5f666d', metalness: 0.0, roughness: 0.9, bumpScale: 0.06, defaultFx: ['noise_grain'] },
  marble: { color: '#f1f5f9', secondaryColor: '#64748b', metalness: 0.02, roughness: 0.18, clearcoat: 0.65, bumpScale: 0.015, defaultFx: ['marble_veins'] },
  ceramic: { color: '#f8fafc', secondaryColor: '#e2e8f0', metalness: 0.02, roughness: 0.16, clearcoat: 0.95, clearcoatRoughness: 0.08, envMapIntensity: 1.25 },
  velvet_fabric: { color: '#3b1d5e', secondaryColor: '#220f38', metalness: 0.0, roughness: 0.95, bumpScale: 0.03, defaultFx: ['noise_grain'] },
  holographic: { color: '#7ceeff', secondaryColor: '#ff4fd8', metalness: 0.82, roughness: 0.12, iridescence: 1.0, clearcoat: 1.0, envMapIntensity: 1.8 },
  emissive_neon: { color: '#00f5ff', emissive: '#00e5ff', emissiveIntensity: 2.2, metalness: 0.1, roughness: 0.18, envMapIntensity: 0.8 },
};

function resolveThreeRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../node_modules/three'),
    path.resolve(process.cwd(), 'mcp-server/node_modules/three'),
    path.resolve(process.cwd(), 'node_modules/three'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'build', 'three.module.js'))) return c;
  }
  throw new Error('Three.js runtime is missing from mcp-server/node_modules/three. Run `npm --prefix mcp-server install`.');
}

function buildModelStudioHtml(configJson: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: transparent; }
  canvas { display: block; width: 100%; height: 100%; }
</style>
<script type="importmap">
{
  "imports": {
    "three": "/three/build/three.module.js",
    "three/addons/": "/three/examples/jsm/"
  }
}
</script>
</head>
<body>
<script type="module">
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

const CFG = ${configJson};
const MAT_PRESETS = ${JSON.stringify(MATERIAL_PRESETS)};

const W = CFG.width;
const H = CFG.height;
const isTransparent = CFG.outputFormat === 'png_alpha' || CFG.outputFormat === 'webm_alpha' || CFG.outputFormat === 'mov_alpha';

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  alpha: isTransparent,
  preserveDrawingBuffer: true,
  powerPreference: 'high-performance',
});
renderer.setSize(W, H, false);
renderer.setPixelRatio(1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
if (!isTransparent && CFG.backgroundColor) {
  scene.background = new THREE.Color(CFG.backgroundColor);
}

// Studio PMREM reflection environment (essential for steel, chrome, glass, water, glossy plastic!)
const pmrem = new THREE.PMREMGenerator(renderer);
const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environment = envTex;

// Camera
const camera = new THREE.PerspectiveCamera(CFG.fov || 38, W / H, 0.05, 100);
const camDist = CFG.cameraDistance || 5.4;
const camHeight = CFG.cameraHeight ?? 0.55;
camera.position.set(0, camHeight, camDist);
camera.lookAt(0, 0, 0);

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

// Lighting rigs
function applyLighting(preset) {
  const rigs = {
    studio_dark: { bg: '#05080f', hemi: [0x99ccff, 0x0b1120, 0.45], key: [0xffffff, 2.8, [4.5, 6.5, 5.5]], fill: [0x60a5fa, 1.1, [-5.0, 2.2, 3.0]], rim: [0x00e5ff, 3.2, [-3.0, 3.5, -5.5]] },
    studio_bright: { bg: '#f1f5f9', hemi: [0xffffff, 0xcbd5e1, 1.1], key: [0xffffff, 2.6, [5, 7, 6]], fill: [0xe2e8f0, 1.4, [-5, 3, 4]], rim: [0xffffff, 1.8, [-2, 4, -5]] },
    cyber_neon: { bg: '#070412', hemi: [0x4c1d95, 0x05080f, 0.38], key: [0x00f5ff, 3.4, [4.5, 5.0, 4.5]], fill: [0xff2e97, 2.5, [-5.0, 2.0, 3.5]], rim: [0x7c3aed, 3.0, [0, 4.5, -5.5]] },
    golden_hour: { bg: '#1a1109', hemi: [0xffddb0, 0x2a1a10, 0.65], key: [0xffb74d, 3.6, [6, 3.8, 4.5]], fill: [0x90caf9, 0.9, [-5, 2.5, 3]], rim: [0xff8a65, 2.8, [-2, 4, -5]] },
    arctic_ice: { bg: '#031222', hemi: [0xcbeeff, 0x082f49, 0.75], key: [0xe0f7ff, 3.0, [4, 6.5, 5]], fill: [0x38bdf8, 1.8, [-5, 2.5, 3]], rim: [0x00e5ff, 3.4, [0, 3.5, -5.5]] },
    underwater: { bg: '#021526', hemi: [0x00d4ff, 0x012030, 0.65], key: [0x7ceeff, 2.9, [2, 7.5, 3]], fill: [0x0284c7, 1.6, [-5, 1, 3]], rim: [0x22d3ee, 3.0, [-3, 3, -5]] },
    dramatic_rim: { bg: '#040406', hemi: [0x334155, 0x020203, 0.25], key: [0xffffff, 1.6, [3, 5, 4]], fill: [0x475569, 0.5, [-4, 1.5, 2]], rim: [0xffffff, 4.5, [-3.5, 4, -5]] },
    sunset_warm: { bg: '#1a0c16', hemi: [0xffc4a3, 0x1e1b4b, 0.55], key: [0xfb923c, 3.3, [5, 4, 4]], fill: [0xc084fc, 1.7, [-5, 2.5, 3]], rim: [0xf43f5e, 2.8, [-1, 3.5, -5]] },
    clean_flat: { bg: '#111114', hemi: [0xffffff, 0x444448, 1.35], key: [0xffffff, 1.9, [4, 6, 5]], fill: [0xffffff, 1.1, [-4, 3, 4]], rim: [0xffffff, 1.0, [0, 4, -4]] },
  };
  const r = rigs[preset] || rigs.studio_dark;
  if (!isTransparent && !CFG.backgroundColor) {
    scene.background = new THREE.Color(r.bg);
  }
  scene.add(new THREE.HemisphereLight(r.hemi[0], r.hemi[1], r.hemi[2]));
  const key = new THREE.DirectionalLight(r.key[0], r.key[1]);
  key.position.set(...r.key[2]);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.bias = -0.0005;
  scene.add(key);
  const fill = new THREE.DirectionalLight(r.fill[0], r.fill[1]);
  fill.position.set(...r.fill[2]);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(r.rim[0], r.rim[1]);
  rim.position.set(...r.rim[2]);
  scene.add(rim);
  // Subtle overhead softbox strip
  const top = new THREE.PointLight(0xffffff, 1.4, 18);
  top.position.set(0, 6.5, 2.0);
  scene.add(top);
}
applyLighting(CFG.lighting || 'studio_dark');

// Procedural seamless Canvas PBR texture generator (albedo + bump + roughness + emissive!)
function generateProceduralMaps(baseColorHex, secondaryHex, accentHex, effects, scale, intensity) {
  const fxList = (effects || []).filter(e => e && e !== 'none');
  if (fxList.length === 0) return null;

  const S = 512;
  const colC = document.createElement('canvas'); colC.width = S; colC.height = S;
  const bmpC = document.createElement('canvas'); bmpC.width = S; bmpC.height = S;
  const rghC = document.createElement('canvas'); rghC.width = S; rghC.height = S;
  const emiC = document.createElement('canvas'); emiC.width = S; emiC.height = S;

  const cCtx = colC.getContext('2d');
  const bCtx = bmpC.getContext('2d');
  const rCtx = rghC.getContext('2d');
  const eCtx = emiC.getContext('2d');

  cCtx.fillStyle = baseColorHex || '#888888'; cCtx.fillRect(0, 0, S, S);
  bCtx.fillStyle = '#808080'; bCtx.fillRect(0, 0, S, S);
  rCtx.fillStyle = '#808080'; rCtx.fillRect(0, 0, S, S);
  eCtx.fillStyle = '#000000'; eCtx.fillRect(0, 0, S, S);

  let hasEmissive = false;
  const k = Math.max(0.15, Math.min(2.0, intensity ?? 1.0));
  const rr = rng(7331);

  for (const fx of fxList) {
    if (fx === 'brushed_linear') {
      for (let i = 0; i < 650; i++) {
        const y = rr() * S;
        const lum = Math.floor(110 + (rr() - 0.5) * 90 * k);
        bCtx.fillStyle = 'rgb(' + lum + ',' + lum + ',' + lum + ')';
        bCtx.fillRect(0, y, S, 1 + rr() * 1.4);
        cCtx.fillStyle = rr() > 0.5 ? 'rgba(255,255,255,' + (0.045 * k) + ')' : 'rgba(0,0,0,' + (0.055 * k) + ')';
        cCtx.fillRect(0, y, S, 1);
        const rLum = Math.floor(95 + rr() * 75);
        rCtx.fillStyle = 'rgb(' + rLum + ',' + rLum + ',' + rLum + ')';
        rCtx.fillRect(0, y, S, 1.5);
      }
    } else if (fx === 'carbon_weave') {
      const cell = 32;
      for (let y = 0; y < S; y += cell) {
        for (let x = 0; x < S; x += cell) {
          const alt = ((x / cell) + (y / cell)) % 2 === 0;
          const g = alt ? cCtx.createLinearGradient(x, y, x + cell, y) : cCtx.createLinearGradient(x, y, x, y + cell);
          g.addColorStop(0, '#0d1117');
          g.addColorStop(0.5, secondaryHex || '#3a4250');
          g.addColorStop(1, '#0d1117');
          cCtx.fillStyle = g;
          cCtx.fillRect(x, y, cell, cell);
          bCtx.fillStyle = alt ? '#b8b8b8' : '#585858';
          bCtx.fillRect(x + 2, y + 2, cell - 4, cell - 4);
          rCtx.fillStyle = alt ? '#505050' : '#969696';
          rCtx.fillRect(x, y, cell, cell);
        }
      }
    } else if (fx === 'hex_grid') {
      const rad = 24;
      const dx = rad * 1.5, dy = rad * Math.sqrt(3);
      cCtx.strokeStyle = accentHex || '#00e5ff'; cCtx.lineWidth = 2.4;
      bCtx.strokeStyle = '#d8d8d8'; bCtx.lineWidth = 3;
      rCtx.strokeStyle = '#383838'; rCtx.lineWidth = 3;
      for (let row = -1; row < S / dy + 2; row++) {
        for (let col = -1; col < S / dx + 2; col++) {
          const cx = col * dx;
          const cy = row * dy + (col % 2 ? dy / 2 : 0);
          for (const ctx of [cCtx, bCtx, rCtx]) {
            ctx.beginPath();
            for (let i = 0; i < 6; i++) {
              const a = (Math.PI / 3) * i;
              const px = cx + Math.cos(a) * rad * 0.92;
              const py = cy + Math.sin(a) * rad * 0.92;
              if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            }
            ctx.closePath();
            ctx.globalAlpha = ctx === cCtx ? 0.35 * k : 0.9;
            ctx.stroke();
            ctx.globalAlpha = 1;
          }
        }
      }
    } else if (fx === 'knurled_metal') {
      const step = 16;
      bCtx.fillStyle = '#353535'; bCtx.fillRect(0, 0, S, S);
      for (let y = -S; y < S * 2; y += step) {
        bCtx.strokeStyle = '#e5e5e5'; bCtx.lineWidth = 3;
        bCtx.beginPath(); bCtx.moveTo(0, y); bCtx.lineTo(S, y + S); bCtx.stroke();
        bCtx.beginPath(); bCtx.moveTo(0, y + S); bCtx.lineTo(S, y); bCtx.stroke();
        cCtx.strokeStyle = 'rgba(0,0,0,' + (0.28 * k) + ')'; cCtx.lineWidth = 2;
        cCtx.beginPath(); cCtx.moveTo(0, y); cCtx.lineTo(S, y + S); cCtx.stroke();
        cCtx.beginPath(); cCtx.moveTo(0, y + S); cCtx.lineTo(S, y); cCtx.stroke();
      }
    } else if (fx === 'scratched_wear') {
      for (let i = 0; i < 160; i++) {
        const x = rr() * S, y = rr() * S, len = 18 + rr() * 90, ang = rr() * Math.PI * 2;
        cCtx.strokeStyle = 'rgba(255,255,255,' + (0.14 * k * rr()) + ')';
        cCtx.lineWidth = 0.8 + rr() * 1.4;
        cCtx.beginPath(); cCtx.moveTo(x, y); cCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); cCtx.stroke();
        bCtx.strokeStyle = '#404040'; bCtx.lineWidth = 1.6;
        bCtx.beginPath(); bCtx.moveTo(x, y); bCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); bCtx.stroke();
        rCtx.strokeStyle = '#e0e0e0'; rCtx.lineWidth = 2;
        rCtx.beginPath(); rCtx.moveTo(x, y); rCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); rCtx.stroke();
      }
    } else if (fx === 'condensation_droplets') {
      // Crisp realistic water droplets + subtle cold mist film!
      rCtx.fillStyle = '#929292'; rCtx.fillRect(0, 0, S, S);
      for (let i = 0; i < 240; i++) {
        const x = rr() * S, y = rr() * S;
        const rad = 2.5 + Math.pow(rr(), 2.2) * 14 * Math.min(1.4, k);
        // Bump dome
        const bg = bCtx.createRadialGradient(x, y, rad * 0.1, x, y, rad);
        bg.addColorStop(0, '#ffffff');
        bg.addColorStop(0.75, '#c8c8c8');
        bg.addColorStop(1, '#808080');
        bCtx.fillStyle = bg; bCtx.beginPath(); bCtx.arc(x, y, rad, 0, Math.PI * 2); bCtx.fill();
        // Glossy smooth droplet in roughness map
        rCtx.fillStyle = '#080808'; rCtx.beginPath(); rCtx.arc(x, y, rad * 0.92, 0, Math.PI * 2); rCtx.fill();
        // Subtle bright specular rim on albedo
        const cg = cCtx.createRadialGradient(x - rad * 0.25, y - rad * 0.25, 0.5, x, y, rad);
        cg.addColorStop(0, 'rgba(255,255,255,0.48)');
        cg.addColorStop(0.6, 'rgba(200,240,255,0.14)');
        cg.addColorStop(1, 'rgba(0,0,0,0.22)');
        cCtx.fillStyle = cg; cCtx.beginPath(); cCtx.arc(x, y, rad, 0, Math.PI * 2); cCtx.fill();
      }
    } else if (fx === 'frost_ice') {
      for (let i = 0; i < 900; i++) {
        const x = rr() * S, y = rr() * S, sz = 3 + rr() * 22;
        cCtx.fillStyle = 'rgba(220,248,255,' + (0.08 * k) + ')';
        cCtx.fillRect(x, y, sz, sz * 0.4);
        const lum = Math.floor(110 + rr() * 140);
        bCtx.fillStyle = 'rgba(' + lum + ',' + lum + ',' + lum + ',0.35)';
        bCtx.beginPath(); bCtx.arc(x, y, sz * 0.5, 0, Math.PI * 2); bCtx.fill();
      }
    } else if (fx === 'rust_patina') {
      for (let i = 0; i < 420; i++) {
        const x = rr() * S, y = rr() * S, rad = 4 + rr() * 34;
        const g = cCtx.createRadialGradient(x, y, 0, x, y, rad);
        g.addColorStop(0, i % 4 === 0 ? 'rgba(146,64,14,' + (0.45 * k) + ')' : 'rgba(67,130,115,' + (0.28 * k) + ')');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        cCtx.fillStyle = g; cCtx.beginPath(); cCtx.arc(x, y, rad, 0, Math.PI * 2); cCtx.fill();
        rCtx.fillStyle = 'rgba(235,235,235,0.25)'; rCtx.beginPath(); rCtx.arc(x, y, rad * 0.7, 0, Math.PI * 2); rCtx.fill();
        bCtx.fillStyle = 'rgba(60,60,60,0.3)'; bCtx.beginPath(); bCtx.arc(x, y, rad * 0.6, 0, Math.PI * 2); bCtx.fill();
      }
    } else if (fx === 'marble_veins') {
      for (let v = 0; v < 18; v++) {
        let px = rr() * S, py = rr() * S;
        cCtx.strokeStyle = secondaryHex || 'rgba(71,85,105,0.45)';
        cCtx.lineWidth = 1 + rr() * 5;
        cCtx.globalAlpha = 0.25 + rr() * 0.4;
        cCtx.beginPath(); cCtx.moveTo(px, py);
        for (let s = 0; s < 16; s++) {
          px += 30 + (rr() - 0.35) * 40;
          py += (rr() - 0.5) * 65;
          cCtx.lineTo(px, py);
        }
        cCtx.stroke();
        cCtx.globalAlpha = 1;
      }
    } else if (fx === 'wood_grain') {
      for (let y = 0; y < S; y += 3) {
        const w = Math.sin(y * 0.04) * 18 + Math.sin(y * 0.17) * 6;
        cCtx.fillStyle = (Math.floor((y + w) / 14) % 2 === 0) ? (secondaryHex || '#6b4226') : (baseColorHex || '#9c6b3f');
        cCtx.globalAlpha = 0.38;
        cCtx.fillRect(0, y, S, 4);
        bCtx.fillStyle = Math.floor((y + w) / 14) % 2 === 0 ? '#686868' : '#969696';
        bCtx.fillRect(0, y, S, 4);
      }
      cCtx.globalAlpha = 1;
    } else if (fx === 'noise_grain') {
      const imgB = bCtx.getImageData(0, 0, S, S);
      const imgC = cCtx.getImageData(0, 0, S, S);
      for (let i = 0; i < imgB.data.length; i += 4) {
        const n = (rr() - 0.5) * 58 * k;
        imgB.data[i] = imgB.data[i + 1] = imgB.data[i + 2] = Math.max(0, Math.min(255, 128 + n));
        imgC.data[i] = Math.max(0, Math.min(255, imgC.data[i] + n * 0.22));
        imgC.data[i + 1] = Math.max(0, Math.min(255, imgC.data[i + 1] + n * 0.22));
        imgC.data[i + 2] = Math.max(0, Math.min(255, imgC.data[i + 2] + n * 0.22));
      }
      bCtx.putImageData(imgB, 0, 0);
      cCtx.putImageData(imgC, 0, 0);
    } else if (fx === 'striped_bands') {
      for (let y = 0; y < S; y += 64) {
        cCtx.fillStyle = secondaryHex || '#1e293b';
        cCtx.fillRect(0, y, S, 24);
      }
    } else if (fx === 'gradient_fade') {
      const g = cCtx.createLinearGradient(0, 0, 0, S);
      g.addColorStop(0, baseColorHex || '#00e5ff');
      g.addColorStop(1, secondaryHex || '#09090b');
      cCtx.fillStyle = g; cCtx.fillRect(0, 0, S, S);
    } else if (fx === 'grid_cyber' || fx === 'glowing_circuits') {
      hasEmissive = true;
      const neon = accentHex || '#00e5ff';
      const step = fx === 'grid_cyber' ? 32 : 48;
      eCtx.strokeStyle = neon; eCtx.lineWidth = fx === 'grid_cyber' ? 2 : 3;
      cCtx.strokeStyle = neon; cCtx.lineWidth = 2;
      if (fx === 'grid_cyber') {
        for (let i = 0; i <= S; i += step) {
          eCtx.beginPath(); eCtx.moveTo(i, 0); eCtx.lineTo(i, S); eCtx.stroke();
          eCtx.beginPath(); eCtx.moveTo(0, i); eCtx.lineTo(S, i); eCtx.stroke();
          cCtx.beginPath(); cCtx.moveTo(i, 0); cCtx.lineTo(i, S); cCtx.stroke();
          cCtx.beginPath(); cCtx.moveTo(0, i); cCtx.lineTo(S, i); cCtx.stroke();
        }
      } else {
        for (let i = 0; i < 42; i++) {
          let x = Math.floor(rr() * 10) * step, y = Math.floor(rr() * 10) * step;
          eCtx.beginPath(); eCtx.moveTo(x, y);
          for (let j = 0; j < 4; j++) {
            if (rr() > 0.5) x += (rr() > 0.5 ? 1 : -1) * step;
            else y += (rr() > 0.5 ? 1 : -1) * step;
            eCtx.lineTo(x, y);
          }
          eCtx.stroke();
          eCtx.fillStyle = neon; eCtx.beginPath(); eCtx.arc(x, y, 5, 0, Math.PI * 2); eCtx.fill();
        }
      }
    } else if (fx === 'hammered_metal') {
      for (let i = 0; i < 220; i++) {
        const x = rr() * S, y = rr() * S, rad = 10 + rr() * 24;
        const g = bCtx.createRadialGradient(x, y, 0, x, y, rad);
        g.addColorStop(0, '#3e3e3e'); g.addColorStop(0.8, '#b8b8b8'); g.addColorStop(1, '#808080');
        bCtx.fillStyle = g; bCtx.beginPath(); bCtx.arc(x, y, rad, 0, Math.PI * 2); bCtx.fill();
      }
    } else if (fx === 'dot_matrix') {
      const step = 20;
      for (let y = step / 2; y < S; y += step) {
        for (let x = step / 2; x < S; x += step) {
          cCtx.fillStyle = secondaryHex || 'rgba(255,255,255,0.28)';
          cCtx.beginPath(); cCtx.arc(x, y, 4.2, 0, Math.PI * 2); cCtx.fill();
          bCtx.fillStyle = '#c8c8c8'; bCtx.beginPath(); bCtx.arc(x, y, 4.2, 0, Math.PI * 2); bCtx.fill();
        }
      }
    }
  }

  const wrap = (canvas, isColor) => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    const rep = Math.max(0.25, scale || 1);
    tex.repeat.set(rep, rep);
    if (isColor) tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  };
  return {
    map: wrap(colC, true),
    bumpMap: wrap(bmpC, false),
    roughnessMap: wrap(rghC, false),
    emissiveMap: hasEmissive ? wrap(emiC, true) : null,
  };
}

function makeMaterial(cfg = {}) {
  const preset = MAT_PRESETS[cfg.preset || 'matte_obsidian'] || MAT_PRESETS.matte_obsidian;
  const colorHex = cfg.color || preset.color || '#9aa7b4';
  const secondaryHex = cfg.secondaryColor || preset.secondaryColor || '#334155';
  const accentHex = cfg.accentColor || CFG.accentColor || '#00e5ff';

  const fxList = [];
  if (Array.isArray(cfg.textureEffects)) fxList.push(...cfg.textureEffects);
  else if (cfg.textureEffect) fxList.push(cfg.textureEffect);
  else if (Array.isArray(preset.defaultFx)) fxList.push(...preset.defaultFx);

  const maps = generateProceduralMaps(colorHex, secondaryHex, accentHex, fxList, cfg.textureScale, cfg.textureIntensity);

  const params = {
    color: new THREE.Color(maps ? '#ffffff' : colorHex),
    metalness: cfg.metalness ?? preset.metalness ?? 0.2,
    roughness: cfg.roughness ?? preset.roughness ?? 0.4,
    clearcoat: cfg.clearcoat ?? preset.clearcoat ?? 0,
    clearcoatRoughness: cfg.clearcoatRoughness ?? preset.clearcoatRoughness ?? 0.1,
    envMapIntensity: cfg.envMapIntensity ?? preset.envMapIntensity ?? 1.2,
    wireframe: Boolean(cfg.wireframe),
  };

  if (maps) {
    params.map = maps.map;
    params.bumpMap = maps.bumpMap;
    params.bumpScale = cfg.bumpScale ?? preset.bumpScale ?? 0.03;
    params.roughnessMap = maps.roughnessMap;
    if (maps.emissiveMap) {
      params.emissive = new THREE.Color(cfg.emissive || accentHex);
      params.emissiveMap = maps.emissiveMap;
      params.emissiveIntensity = cfg.emissiveIntensity ?? 1.8;
    }
  }

  if (cfg.emissive && !maps?.emissiveMap) {
    params.emissive = new THREE.Color(cfg.emissive);
    params.emissiveIntensity = cfg.emissiveIntensity ?? preset.emissiveIntensity ?? 1.5;
  } else if (preset.emissive && !maps?.emissiveMap) {
    params.emissive = new THREE.Color(preset.emissive);
    params.emissiveIntensity = cfg.emissiveIntensity ?? preset.emissiveIntensity ?? 1.5;
  }

  const trans = cfg.transmission ?? preset.transmission ?? 0;
  if (trans > 0) {
    params.transmission = trans;
    params.ior = cfg.ior ?? preset.ior ?? 1.48;
    params.thickness = cfg.thickness ?? preset.thickness ?? 0.6;
    params.transparent = true;
    params.opacity = cfg.opacity ?? preset.opacity ?? 0.7;
  } else if ((cfg.opacity ?? preset.opacity ?? 1) < 1) {
    params.transparent = true;
    params.opacity = cfg.opacity ?? preset.opacity;
  }

  const irid = cfg.iridescence ?? preset.iridescence ?? 0;
  if (irid > 0) {
    params.iridescence = irid;
    params.iridescenceIOR = 1.65;
  }

  return new THREE.MeshPhysicalMaterial(params);
}

function makeLabelTexture(lbl = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (lbl.bgColor && lbl.bgColor !== 'transparent') {
    ctx.fillStyle = lbl.bgColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  } else {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  const text = lbl.text || 'YOUANDTIK';
  const color = lbl.color || '#FFFFFF';
  const accent = lbl.accentColor || CFG.accentColor || '#00E5FF';
  ctx.save();
  ctx.translate(512, 256);
  if (lbl.vertical) ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.shadowColor = accent;
  ctx.shadowBlur = 18;
  ctx.font = '800 ' + (lbl.fontSize || (lbl.vertical ? 54 : 92)) + 'px "Segoe UI", sans-serif';
  ctx.fillText(lbl.vertical ? text.split('').join(' ') : text, 0, lbl.subtext ? -26 : 0);
  if (lbl.subtext) {
    ctx.shadowBlur = 0;
    ctx.font = '600 32px "Segoe UI", sans-serif';
    ctx.fillStyle = accent;
    ctx.fillText(lbl.subtext, 0, 44);
  }
  ctx.restore();
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const root = new THREE.Group();
scene.add(root);
const explodeItems = [];

function registerExplodable(obj, offset) {
  if (offset && (offset[0] || offset[1] || offset[2])) {
    explodeItems.push({ obj, base: obj.position.clone(), offset: new THREE.Vector3(...offset) });
  }
}

function buildGeometry(p) {
  const seg = p.radialSegments || 48;
  switch (p.shape) {
    case 'box': {
      const [w, h, d] = p.size || [1, 1, 1];
      return new THREE.BoxGeometry(w, h, d);
    }
    case 'rounded_box': {
      const [w, h, d] = p.size || [1, 1, 1];
      return new RoundedBoxGeometry(w, h, d, 4, p.bevel ?? 0.12);
    }
    case 'cylinder':
      return new THREE.CylinderGeometry(p.topRadius ?? p.radius ?? 0.5, p.bottomRadius ?? p.radius ?? 0.5, p.height ?? 1, seg);
    case 'capsule':
      return new THREE.CapsuleGeometry(p.radius ?? 0.4, p.height ?? 1.0, 12, seg);
    case 'sphere':
      return new THREE.SphereGeometry(p.radius ?? 0.6, seg, Math.round(seg * 0.75));
    case 'torus':
      return new THREE.TorusGeometry(p.radius ?? 0.6, p.tubeRadius ?? 0.16, 20, seg);
    case 'cone':
      return new THREE.ConeGeometry(p.radius ?? 0.55, p.height ?? 1.2, seg);
    case 'ring':
      return new THREE.RingGeometry(p.bottomRadius ?? 0.4, p.radius ?? 0.8, seg);
    case 'icosahedron':
      return new THREE.IcosahedronGeometry(p.radius ?? 0.65, p.bevel ?? 0);
    case 'octahedron':
      return new THREE.OctahedronGeometry(p.radius ?? 0.65, 0);
    case 'dodecahedron':
      return new THREE.DodecahedronGeometry(p.radius ?? 0.65, 0);
    case 'lathe': {
      const pts = (p.points || [[0.01,-1],[0.55,-1],[0.58,0.5],[0.42,0.85],[0.38,1.05]]).map(pt => new THREE.Vector2(pt[0], pt[1]));
      return new THREE.LatheGeometry(pts, seg);
    }
    case 'extrude': {
      const pts = p.points || [[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]];
      const shape = new THREE.Shape();
      pts.forEach((pt, idx) => { if (idx === 0) shape.moveTo(pt[0], pt[1]); else shape.lineTo(pt[0], pt[1]); });
      shape.closePath();
      const geo = new THREE.ExtrudeGeometry(shape, { depth: p.depth ?? 0.35, bevelEnabled: true, bevelThickness: p.bevel ?? 0.05, bevelSize: p.bevel ?? 0.04, bevelSegments: 3 });
      geo.center();
      return geo;
    }
    case 'tube': {
      const pts = (p.points || [[-0.6,0,0],[0,0.6,0],[0.6,0,0]]).map(pt => new THREE.Vector3(pt[0], pt[1] ?? 0, pt[2] ?? 0));
      const curve = new THREE.CatmullRomCurve3(pts);
      return new THREE.TubeGeometry(curve, 36, p.tubeRadius ?? 0.08, 16, false);
    }
    default:
      return new THREE.SphereGeometry(0.6, 32, 24);
  }
}

function buildPreset(name) {
  const accent = CFG.accentColor || '#00e5ff';
  const mainMatCfg = { ...(CFG.material || {}) };
  const addMesh = (geo, mat, pos = [0, 0, 0], rot = [0, 0, 0], exp = null) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(...pos);
    m.rotation.set(rot[0] * Math.PI / 180, rot[1] * Math.PI / 180, rot[2] * Math.PI / 180);
    m.castShadow = true; m.receiveShadow = true;
    root.add(m);
    if (exp) registerExplodable(m, exp);
    return m;
  };

  if (name === 'water_bottle') {
    const profile = [
      [0.01, -1.55], [0.46, -1.55], [0.58, -1.46], [0.60, -1.28],
      [0.60, 0.56], [0.57, 0.78], [0.44, 0.98], [0.42, 1.12],
    ].map(pt => new THREE.Vector2(pt[0], pt[1]));
    const bodyGeo = new THREE.LatheGeometry(profile, 72);
    const bodyMat = CFG.showInternalCore
      ? makeMaterial({ preset: 'tinted_glass', color: mainMatCfg.color || '#0284c7', opacity: 0.42, transmission: 0.72, textureEffects: mainMatCfg.textureEffects })
      : makeMaterial({ preset: 'matte_obsidian', ...mainMatCfg });
    const bodyMesh = addMesh(bodyGeo, bodyMat, [0, 0, 0], [0, 0, 0], [0, -0.35, 0]);
    if (CFG.showInternalCore) {
      bodyMesh.material.depthWrite = false;
      bodyMesh.renderOrder = 1;
    }

    // Internal built-in glowing carbon filter core (visible when showInternalCore=true OR explode_parts!)
    const filterMat = makeMaterial({ preset: 'brushed_steel', color: '#1e293b', metalness: 0.85, roughness: 0.25 });
    const glowMat = makeMaterial({ preset: 'emissive_neon', color: accent, emissive: accent, emissiveIntensity: 1.9 });
    if (CFG.showInternalCore || CFG.animation === 'explode_parts') {
      addMesh(new THREE.CylinderGeometry(0.24, 0.24, 1.15, 36), filterMat, [0, 0.35, 0], [0, 0, 0], [0, 0.45, 0]);
      for (const yy of [0.0, 0.35, 0.7]) {
        addMesh(new THREE.TorusGeometry(0.25, 0.028, 12, 36), glowMat, [0, yy, 0], [90, 0, 0], [0, 0.45, 0]);
      }
      addMesh(new THREE.CylinderGeometry(0.05, 0.05, 1.65, 16), makeMaterial({ preset: 'frosted_glass', color: '#7ceeff', opacity: 0.65 }), [0, -0.25, 0], [0, 0, 0], [0, 0.2, 0]);
    }

    // Stainless collar + cyan status ring
    addMesh(new THREE.CylinderGeometry(0.45, 0.45, 0.14, 64), makeMaterial({ preset: 'brushed_steel' }), [0, 1.16, 0], [0, 0, 0], [0, 0.75, 0]);
    addMesh(new THREE.TorusGeometry(0.452, 0.022, 16, 64), glowMat, [0, 1.24, 0], [90, 0, 0], [0, 0.9, 0]);

    // Knurled twist cap + carry loop
    const cap = addMesh(new THREE.CylinderGeometry(0.44, 0.44, 0.42, 64), makeMaterial({ preset: 'matte_obsidian', textureEffects: ['knurled_metal'], bumpScale: 0.045, textureScale: 2 }), [0, 1.47, 0], [0, 0, 0], [0, 1.35, 0]);
    const loop = addMesh(new THREE.TorusGeometry(0.32, 0.045, 16, 48, Math.PI), makeMaterial({ preset: 'titanium' }), [0, 1.68, 0], [0, 0, 0], [0, 1.75, 0]);
    void cap; void loop;

    // Wrapped label decal on front face (MeshBasicMaterial keeps typography razor-sharp outside transmissive glass!)
    if (CFG.label?.text) {
      const lTex = makeLabelTexture({ ...CFG.label, vertical: CFG.label.vertical ?? true, bgColor: 'transparent' });
      const labelGeo = new THREE.CylinderGeometry(0.625, 0.625, 1.55, 64, 1, true, -0.58, 1.16);
      const lm = addMesh(
        labelGeo,
        new THREE.MeshBasicMaterial({
          map: lTex,
          transparent: true,
          depthWrite: false,
          depthTest: true,
          side: THREE.FrontSide,
        }),
        [0, -0.18, 0],
        [0, 0, 0],
        [0, -0.35, 0]
      );
      lm.renderOrder = 5;
    }
  } else if (name === 'soda_can') {
    const profile = [[0.01,-1.1],[0.45,-1.1],[0.56,-0.98],[0.58,-0.88],[0.58,0.88],[0.54,1.04],[0.50,1.12],[0.01,1.12]].map(pt => new THREE.Vector2(pt[0], pt[1]));
    addMesh(new THREE.LatheGeometry(profile, 64), makeMaterial({ preset: 'anodized_aluminum', textureEffects: mainMatCfg.textureEffects || ['brushed_linear', 'condensation_droplets'], ...mainMatCfg }), [0,0,0], [0,0,0], [0,-0.2,0]);
    addMesh(new THREE.TorusGeometry(0.51, 0.032, 16, 64), makeMaterial({ preset: 'polished_chrome' }), [0,1.12,0], [90,0,0], [0,0.45,0]);
    addMesh(new THREE.BoxGeometry(0.18, 0.03, 0.34), makeMaterial({ preset: 'polished_chrome' }), [0,1.15,0.06], [0,0,0], [0,0.75,0]);
    if (CFG.label?.text) {
      const lTex = makeLabelTexture({ ...CFG.label, bgColor: 'transparent' });
      addMesh(new THREE.CylinderGeometry(0.585, 0.585, 1.35, 64, 1, true, -1.0, 2.0), new THREE.MeshStandardMaterial({ map: lTex, transparent: true, roughness: 0.22, metalness: 0.65, depthWrite: false }), [0, 0, 0]);
    }
  } else if (name === 'smartphone') {
    addMesh(new RoundedBoxGeometry(1.18, 2.38, 0.14, 6, 0.09), makeMaterial({ preset: 'titanium', ...mainMatCfg }), [0,0,0]);
    const scrTex = makeLabelTexture({ text: CFG.label?.text || 'HYPOBHO', subtext: CFG.label?.subtext || 'PURE OS', bgColor: '#050c18', color: '#FFFFFF', accentColor: accent, fontSize: 108 });
    addMesh(new THREE.PlaneGeometry(1.06, 2.24), new THREE.MeshPhysicalMaterial({ map: scrTex, roughness: 0.08, clearcoat: 1.0, emissive: new THREE.Color('#0c2840'), emissiveMap: scrTex, emissiveIntensity: 0.65 }), [0,0,0.073]);
    addMesh(new RoundedBoxGeometry(0.46, 0.46, 0.05, 3, 0.06), makeMaterial({ preset: 'matte_obsidian' }), [-0.26,0.78,-0.08], [0,0,0], [0,0,-0.4]);
    for (const [cx, cy] of [[-0.36,0.88],[-0.16,0.88],[-0.36,0.68]]) {
      addMesh(new THREE.CylinderGeometry(0.085, 0.085, 0.04, 32), makeMaterial({ preset: 'clear_glass', color: '#0ea5e9', metalness: 0.6, roughness: 0.04 }), [cx,cy,-0.115], [90,0,0]);
    }
  } else if (name === 'mug') {
    const profile = [[0.01,-0.82],[0.58,-0.82],[0.64,-0.74],[0.64,0.78],[0.57,0.82],[0.55,-0.68],[0.01,-0.68]].map(pt => new THREE.Vector2(pt[0], pt[1]));
    addMesh(new THREE.LatheGeometry(profile, 64), makeMaterial({ preset: 'ceramic', ...mainMatCfg }), [0,0,0]);
    const hPts = [new THREE.Vector3(0.58,0.45,0), new THREE.Vector3(1.06,0.38,0), new THREE.Vector3(1.12,-0.1,0), new THREE.Vector3(0.95,-0.48,0), new THREE.Vector3(0.58,-0.44,0)];
    addMesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(hPts), 36, 0.095, 18, false), makeMaterial({ preset: 'ceramic', ...mainMatCfg }), [0,0,0]);
    addMesh(new THREE.CylinderGeometry(0.54, 0.54, 0.06, 48), makeMaterial({ preset: 'water_liquid', color: '#3b2010', roughness: 0.05 }), [0,0.58,0]);
  } else if (name === 'potion_flask') {
    const pts = [[0.01,-1.1],[0.48,-1.1],[0.92,-0.55],[0.90,0.05],[0.36,0.65],[0.30,1.2],[0.38,1.26]].map(pt => new THREE.Vector2(pt[0], pt[1]));
    addMesh(new THREE.LatheGeometry(pts, 64), makeMaterial({ preset: 'clear_glass', ...mainMatCfg }), [0,0,0]);
    addMesh(new THREE.SphereGeometry(0.76, 48, 36, 0, Math.PI*2, Math.PI*0.32, Math.PI*0.68), makeMaterial({ preset: 'emissive_neon', color: accent, emissive: accent, emissiveIntensity: 1.5, transparent: true, opacity: 0.85 }), [0,-0.32,0]);
    addMesh(new THREE.CylinderGeometry(0.28, 0.24, 0.38, 32), makeMaterial({ preset: 'wood_oak', color: '#a16207' }), [0,1.28,0], [0,0,0], [0,0.55,0]);
    addMesh(new THREE.TorusGeometry(0.32, 0.045, 16, 48), makeMaterial({ preset: 'gold' }), [0,1.05,0], [90,0,0]);
  } else if (name === 'speaker') {
    addMesh(new RoundedBoxGeometry(1.45, 2.25, 1.05, 5, 0.14), makeMaterial({ preset: 'matte_obsidian', textureEffects: ['dot_matrix'], ...mainMatCfg }), [0,0,0]);
    addMesh(new THREE.TorusGeometry(0.46, 0.06, 20, 64), makeMaterial({ preset: 'brushed_steel' }), [0,-0.36,0.53]);
    addMesh(new THREE.TorusGeometry(0.40, 0.025, 16, 64), makeMaterial({ preset: 'emissive_neon', color: accent, emissive: accent, emissiveIntensity: 1.8 }), [0,-0.36,0.55]);
    addMesh(new THREE.SphereGeometry(0.24, 36, 24), makeMaterial({ preset: 'carbon_fiber' }), [0,-0.36,0.46]);
    addMesh(new THREE.TorusGeometry(0.24, 0.035, 16, 48), makeMaterial({ preset: 'polished_chrome' }), [0,0.58,0.53]);
  } else if (name === 'trophy') {
    const baseMat = makeMaterial({ preset: 'marble', color: '#111827', secondaryColor: '#475569' });
    const gMat = makeMaterial({ preset: 'gold', ...mainMatCfg });
    addMesh(new RoundedBoxGeometry(1.25, 0.42, 1.25, 4, 0.05), baseMat, [0,-1.18,0], [0,0,0], [0,-0.45,0]);
    addMesh(new THREE.CylinderGeometry(0.16, 0.34, 0.72, 48), gMat, [0,-0.62,0]);
    const cupPts = [[0.01,-0.25],[0.36,-0.12],[0.70,0.45],[0.74,1.02],[0.66,1.05],[0.60,0.48],[0.01,0.0]].map(pt => new THREE.Vector2(pt[0], pt[1]));
    addMesh(new THREE.LatheGeometry(cupPts, 64), gMat, [0,0.0,0], [0,0,0], [0,0.4,0]);
    for (const side of [-1, 1]) {
      const hp = [new THREE.Vector3(side*0.64,0.86,0), new THREE.Vector3(side*1.08,0.75,0), new THREE.Vector3(side*1.02,0.28,0), new THREE.Vector3(side*0.5,0.12,0)];
      addMesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(hp), 30, 0.055, 14, false), gMat, [0,0,0]);
    }
  } else if (name === 'sword') {
    const bMat = makeMaterial({ preset: 'brushed_steel', ...mainMatCfg });
    const gMat = makeMaterial({ preset: 'gold' });
    addMesh(new THREE.ConeGeometry(0.20, 2.25, 4), bMat, [0,0.92,0], [0,45,0], [0,0.4,0]);
    addMesh(new RoundedBoxGeometry(1.08, 0.14, 0.24, 3, 0.04), gMat, [0,-0.22,0]);
    addMesh(new THREE.CylinderGeometry(0.085, 0.095, 0.85, 24), makeMaterial({ preset: 'leather' }), [0,-0.7,0]);
    addMesh(new THREE.OctahedronGeometry(0.18, 0), gMat, [0,-1.18,0], [0,0,0], [0,-0.35,0]);
  } else if (name === 'planet_ringed') {
    addMesh(new THREE.SphereGeometry(0.95, 64, 48), makeMaterial({ preset: 'marble', color: '#0ea5e9', secondaryColor: '#0c4a6e', ...mainMatCfg }), [0,0,0]);
    addMesh(new THREE.TorusGeometry(1.55, 0.05, 8, 96), makeMaterial({ preset: 'holographic', opacity: 0.72, color: accent }), [0,0,0], [74, 18, 0]);
    addMesh(new THREE.RingGeometry(1.22, 1.92, 96), makeMaterial({ preset: 'frosted_glass', color: accent, opacity: 0.55, side: THREE.DoubleSide }), [0,0,0], [74, 18, 0]);
    addMesh(new THREE.SphereGeometry(0.18, 32, 24), makeMaterial({ preset: 'polished_chrome' }), [1.85, 0.45, 0.55], [0,0,0], [0.5,0.2,0]);
  } else if (name === 'gem_crystal') {
    addMesh(new THREE.OctahedronGeometry(1.05, 0), makeMaterial({ preset: 'ice_crystal', color: accent, ...mainMatCfg }), [0,0,0], [18,22,12]);
    addMesh(new THREE.OctahedronGeometry(0.45, 0), makeMaterial({ preset: 'emissive_neon', color: accent, emissive: accent, emissiveIntensity: 2.8 }), [0,0,0]);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2;
      addMesh(new THREE.OctahedronGeometry(0.32, 0), makeMaterial({ preset: 'clear_glass', color: accent }), [Math.cos(a)*0.85, -0.55, Math.sin(a)*0.85], [0, a*57, 25], [Math.cos(a)*0.4, -0.25, Math.sin(a)*0.4]);
    }
  } else if (name === 'shield_badge') {
    const sh = new THREE.Shape();
    sh.moveTo(0, 1.35); sh.lineTo(1.05, 0.92); sh.bezierCurveTo(1.05,-0.25,0.58,-0.98,0,-1.35); sh.bezierCurveTo(-0.58,-0.98,-1.05,-0.25,-1.05,0.92); sh.closePath();
    const g = new THREE.ExtrudeGeometry(sh, { depth: 0.28, bevelEnabled: true, bevelThickness: 0.08, bevelSize: 0.06, bevelSegments: 4 });
    g.center();
    addMesh(g, makeMaterial({ preset: 'brushed_steel', ...mainMatCfg }), [0,0,0]);
    if (CFG.label?.text) {
      const lt = makeLabelTexture({ ...CFG.label, bgColor: 'transparent', fontSize: 132 });
      addMesh(new THREE.PlaneGeometry(1.4, 0.7), new THREE.MeshStandardMaterial({ map: lt, transparent: true, depthWrite: false }), [0,0.08,0.23]);
    }
  }
}

let customAnimate = null;

async function initScene() {
  if (CFG.modelPathUrl) {
    const ext = (CFG.modelExt || '').toLowerCase();
    const loaded = await new Promise((resolve, reject) => {
      if (ext === '.obj') {
        new OBJLoader().load(CFG.modelPathUrl, resolve, undefined, reject);
      } else {
        fetch(CFG.modelPathUrl)
          .then(r => { if (!r.ok) throw new Error('Model fetch HTTP ' + r.status); return r.arrayBuffer(); })
          .then(buf => new GLTFLoader().parse(buf, '', (g) => resolve(g.scene), reject))
          .catch(reject);
      }
    });
    // Center & normalize imported model to fit ~2.4 units tall
    const box = new THREE.Box3().setFromObject(loaded);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 0.001);
    const scale = 2.45 / maxDim;
    loaded.position.sub(center).multiplyScalar(scale);
    loaded.scale.multiplyScalar(scale);
    if (CFG.material && Object.keys(CFG.material).length > 0) {
      const ovMat = makeMaterial(CFG.material);
      loaded.traverse((n) => { if (n.isMesh) { n.material = ovMat; n.castShadow = true; n.receiveShadow = true; } });
    }
    root.add(loaded);
  } else if (CFG.customJs) {
    const fn = new Function('ctx', CFG.customJs);
    const ret = await fn({
      THREE, scene, root, makeMaterial, makeLabelTexture,
      helpers: { RoundedBoxGeometry, rng },
      params: CFG.params || {},
      accentColor: CFG.accentColor || '#00e5ff',
    });
    if (typeof ret === 'function') customAnimate = ret;
  } else if (Array.isArray(CFG.parts) && CFG.parts.length > 0) {
    for (const p of CFG.parts) {
      const geo = buildGeometry(p);
      const mat = makeMaterial({ ...(CFG.material || {}), ...(p.material || {}) });
      const mesh = new THREE.Mesh(geo, mat);
      if (p.position) mesh.position.set(...p.position);
      if (p.rotationDeg) mesh.rotation.set(p.rotationDeg[0]*Math.PI/180, p.rotationDeg[1]*Math.PI/180, p.rotationDeg[2]*Math.PI/180);
      if (p.scale) mesh.scale.set(...p.scale);
      mesh.castShadow = true; mesh.receiveShadow = true;
      if (p.name) mesh.name = p.name;
      root.add(mesh);
      if (p.explodeOffset) registerExplodable(mesh, p.explodeOffset);
      if (p.label?.text) {
        const lt = makeLabelTexture({ ...p.label, bgColor: p.label.bgColor || 'transparent' });
        const decal = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 0.55), new THREE.MeshStandardMaterial({ map: lt, transparent: true, depthWrite: false }));
        decal.position.set(0, 0, (p.radius ?? 0.55) + 0.02);
        mesh.add(decal);
      }
    }
  } else {
    buildPreset(CFG.preset || 'water_bottle');
  }

  // Auto-fit camera distance when caller did not specify cameraDistance so tall models/loops never crop!
  if (!CFG.cameraDistance) {
    const b = new THREE.Box3().setFromObject(root);
    const sz = b.getSize(new THREE.Vector3());
    const ctr = b.getCenter(new THREE.Vector3());
    const maxY = Math.max(sz.y, 1.2);
    const maxX = Math.max(sz.x, 1.2);
    const vFov = (camera.fov * Math.PI) / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
    const distY = (maxY / 2) / Math.tan(vFov / 2);
    const distX = (maxX / 2) / Math.tan(hFov / 2);
    const fitDist = Math.max(4.6, Math.max(distY, distX) * 1.42 + Math.max(sz.z * 0.5, 0.5));
    camera.position.set(0, ctr.y + fitDist * 0.08, fitDist);
    camera.lookAt(0, ctr.y, 0);
    window.__fitDist = fitDist;
    window.__fitCenterY = ctr.y;
  }

  // Optional soft shadow receiver floor for opaque studio shots
  if (!isTransparent && CFG.lighting !== 'clean_flat') {
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(24, 24),
      new THREE.ShadowMaterial({ opacity: 0.28 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -1.65;
    floor.receiveShadow = true;
    scene.add(floor);
  }
}

window.__exportGlbBase64 = async () => {
  const exporter = new GLTFExporter();
  const ab = await exporter.parseAsync(root, { binary: true });
  const bytes = new Uint8Array(ab);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
};

window.__setAngle = (yawRad, pitchRad = 0) => {
  const cy = window.__fitCenterY ?? 0;
  const dist = window.__fitDist ?? camDist;
  root.rotation.set(pitchRad, yawRad, 0);
  root.position.set(0, 0, 0);
  camera.position.set(0, cy + (window.__fitDist ? dist * 0.08 : camHeight), dist);
  camera.lookAt(0, cy, 0);
  renderer.render(scene, camera);
};

window.__setTime = (tSec, frame, totalFrames) => {
  const p = totalFrames > 1 ? frame / (totalFrames - 1) : 0;
  const mode = CFG.animation || 'turntable_360';
  root.scale.set(1, 1, 1);
  root.position.set(0, 0, 0);
  root.rotation.set(0, 0, 0);
  for (const ex of explodeItems) ex.obj.position.copy(ex.base);

  if (mode === 'turntable_360') {
    root.rotation.y = p * Math.PI * 2;
    root.position.y = Math.sin(p * Math.PI * 2) * 0.06;
  } else if (mode === 'hero_float') {
    root.rotation.y = -0.35 + Math.sin(tSec * 0.9) * 0.35;
    root.rotation.x = Math.sin(tSec * 0.65) * 0.08;
    root.position.y = Math.sin(tSec * 1.8) * 0.14;
  } else if (mode === 'pendulum') {
    root.rotation.y = Math.sin(p * Math.PI * 2) * 0.68;
  } else if (mode === 'reveal_zoom') {
    const e = 1 - Math.pow(1 - Math.min(1, p * 1.6), 3);
    root.scale.setScalar(0.6 + 0.4 * e);
    root.rotation.y = (1 - e) * -1.4 + p * 0.5;
  } else if (mode === 'pulse_glow') {
    root.rotation.y = p * Math.PI * 0.7;
    const sc = 1 + Math.sin(tSec * 4.2) * 0.045;
    root.scale.setScalar(sc);
  } else if (mode === 'explode_parts') {
    const e = Math.sin(p * Math.PI);
    root.rotation.y = -0.45 + p * 1.1;
    for (const ex of explodeItems) {
      ex.obj.position.copy(ex.base).addScaledVector(ex.offset, e);
    }
  } else {
    root.rotation.y = -0.38;
  }

  if (customAnimate) customAnimate(tSec, p);
  renderer.render(scene, camera);
};

try {
  await initScene();
  window.__setTime(0, 0, 1);
  window.__ready = true;
} catch (err) {
  window.__initError = (err && (err.stack || err.message)) || String(err);
}
</script>
</body>
</html>`;
}

export async function create3DModel(input: Create3DModelInput): Promise<{
  outputPath: string;
  previewSheetPath?: string;
  glbPath?: string;
  format: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  framesRendered: number;
  hasAlpha: boolean;
}> {
  const binary = detectChromiumBrowser();
  if (!binary) {
    throw new Error('No Chromium browser found to render 3D models. Run YouAndTik dependency setup or install Chrome/Edge.');
  }
  const threeRoot = resolveThreeRoot();
  const ffmpeg = await requireFfmpeg();

  const outFmt = input.outputFormat ?? 'webm_alpha';
  const isStill = outFmt === 'png' || outFmt === 'png_alpha';
  const width = Math.max(128, Math.min(3840, Math.round(input.width ?? (isStill ? 1080 : 1080))));
  const height = Math.max(128, Math.min(3840, Math.round(input.height ?? (isStill ? 1080 : 1920))));
  const fps = isStill ? 1 : Math.max(12, Math.min(60, Math.round(input.fps ?? 30)));
  const durationSec = isStill ? 0 : Math.max(0.5, Math.min(20, input.durationSec ?? 3.5));
  const totalFrames = isStill ? 1 : Math.max(2, Math.round(durationSec * fps));
  const ext =
    outFmt === 'png' || outFmt === 'png_alpha'
      ? '.png'
      : outFmt === 'mov_alpha'
      ? '.mov'
      : outFmt === 'mp4'
      ? '.mp4'
      : '.webm';

  let resolvedModelPath: string | undefined;
  let modelPathUrl: string | undefined;
  let modelExt: string | undefined;
  if (input.modelPath) {
    resolvedModelPath = path.resolve(input.modelPath);
    if (!fs.existsSync(resolvedModelPath)) {
      throw new Error(`3D model file not found: ${resolvedModelPath}`);
    }
    modelExt = path.extname(resolvedModelPath).toLowerCase();
    if (!['.glb', '.gltf', '.obj'].includes(modelExt)) {
      throw new Error(`Unsupported 3D model format "${modelExt}". Use .glb, .gltf, or .obj.`);
    }
    modelPathUrl = `/input-model/${encodeURIComponent(path.basename(resolvedModelPath))}`;
  }

  const outDir = getStudioSubdir('models');
  const labelStem = input.preset || (resolvedModelPath ? path.basename(resolvedModelPath, modelExt) : 'custom-3d');
  const fileName = safeFileName(input.outputFileName || `model-${labelStem}-${Date.now()}${ext}`, ext);
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const cfgPayload = {
    preset: input.preset,
    parts: input.parts,
    modelPathUrl,
    modelExt,
    customJs: input.customJs,
    params: input.params,
    material: input.material,
    accentColor: input.accentColor || '#00e5ff',
    label: input.label,
    showInternalCore: input.showInternalCore,
    lighting: input.lighting || 'studio_dark',
    animation: input.animation || (isStill ? 'static_still' : 'turntable_360'),
    width,
    height,
    outputFormat: outFmt,
    backgroundColor: input.backgroundColor,
    cameraDistance: input.cameraDistance,
    cameraHeight: input.cameraHeight,
    fov: input.fov,
  };

  const html = buildModelStudioHtml(JSON.stringify(cfgPayload).replace(/</g, '\\u003c'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-3d-'));

  logEvent('info', 'vfx', 'model3d_start', `Rendering 3D model "${labelStem}" (${width}x${height}, ${outFmt}${isStill ? '' : `, ${totalFrames}f @ ${fps}fps`})...`, {
    preset: input.preset,
    outputFormat: outFmt,
    lighting: input.lighting || 'studio_dark',
    animation: cfgPayload.animation,
  });

  // Serve HTML, bundled Three.js, and optional local .glb/.gltf/.obj over an ephemeral loopback server
  // (fast zero-CDP-overhead streaming, real same-origin CORS, works for huge Blender GLB files, 100% offline!)
  const safeThreeRoot = path.resolve(threeRoot) + path.sep;
  const assetServer = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/' || reqPath === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (reqPath.startsWith('/three/')) {
      const rel = decodeURIComponent(reqPath.slice('/three/'.length));
      const target = path.resolve(threeRoot, rel);
      if (!target.startsWith(safeThreeRoot) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': target.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(target).pipe(res);
      return;
    }
    if (resolvedModelPath && reqPath.startsWith('/input-model/')) {
      const ct = modelExt === '.glb' ? 'model/gltf-binary' : modelExt === '.gltf' ? 'model/gltf+json' : 'text/plain';
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': fs.statSync(resolvedModelPath).size,
        'Cache-Control': 'no-store',
      });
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
  const serverAddr = assetServer.address();
  const baseUrl = `http://127.0.0.1:${typeof serverAddr === 'object' && serverAddr ? serverAddr.port : 0}`;

  const browser = await chromium.launch({
    executablePath: binary.path,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--headless=new', '--ignore-gpu-blocklist', '--enable-webgl'],
  });

  let glbPath: string | undefined;
  let previewSheetPath: string | undefined;

  try {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    // Block all non-loopback network requests so rendering stays 100% offline.
    await page.route(/^https?:\/\//, (route) => {
      const url = route.request().url();
      if (url.startsWith(baseUrl)) return route.continue();
      return route.abort();
    });

    // Surface top-level async init errors explicitly instead of silently timing out!
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __ready?: boolean; __initError?: string }).__ready || (window as unknown as { __initError?: string }).__initError),
      undefined,
      { timeout: 60_000 }
    ).catch(() => {
      throw new Error(`3D scene timed out during initialization. Errors: ${errors.join(' | ') || '(none)'}`);
    });
    const initErr = await page.evaluate(() => (window as unknown as { __initError?: string }).__initError);
    if (initErr) {
      throw new Error(`3D scene error: ${initErr}`);
    }

    const omitBg = outFmt === 'png_alpha' || outFmt === 'webm_alpha' || outFmt === 'mov_alpha';

    if (isStill) {
      await page.screenshot({ path: outputPath, omitBackground: omitBg });
    } else {
      for (let i = 0; i < totalFrames; i++) {
        const tSec = i / fps;
        await page.evaluate(
          ({ t, f, total }) => {
            (window as unknown as { __setTime: (a: number, b: number, c: number) => void }).__setTime(t, f, total);
          },
          { t: tSec, f: i, total: totalFrames }
        );
        await page.screenshot({ path: path.join(tmpDir, `frame_${String(i).padStart(5, '0')}.png`), omitBackground: omitBg });
      }
    }

    // Optional 4-angle QA preview contact sheet (front, 3/4 right, back, left-elevated)
    if (input.createPreviewSheet !== false) {
      const angles: Array<[number, number]> = [
        [0, 0.08],
        [Math.PI * 0.35, 0.14],
        [Math.PI, 0.08],
        [-Math.PI * 0.45, 0.32],
      ];
      const anglePaths: string[] = [];
      for (let a = 0; a < angles.length; a++) {
        await page.evaluate(
          ({ yaw, pitch }) => {
            (window as unknown as { __setAngle: (y: number, p: number) => void }).__setAngle(yaw, pitch);
          },
          { yaw: angles[a][0], pitch: angles[a][1] }
        );
        const ap = path.join(tmpDir, `angle_${a}.png`);
        await page.screenshot({ path: ap, omitBackground: omitBg });
        anglePaths.push(ap);
      }
      const pOut = path.join(getStudioSubdir('frames'), `${path.basename(outputPath, ext)}-angles.png`);
      const fi: string[] = [];
      for (const ap of anglePaths) fi.push('-i', ap);
      const pr = await runCommand(
        ffmpeg,
        [
          '-y',
          ...fi,
          '-filter_complex',
          anglePaths
            .map((_, i) => `color=c=#141418:s=360x360[bg${i}];[${i}:v]scale=360:360:force_original_aspect_ratio=decrease[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2[t${i}]`)
            .join(';') + ';[t0][t1][t2][t3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0[sheet]',
          '-map', '[sheet]',
          '-frames:v', '1',
          pOut,
        ],
        30_000
      );
      if (pr.code === 0 && fs.existsSync(pOut)) previewSheetPath = pOut;
    }

    // Optional real binary .glb export for Blender/Roblox/Unity/Windows 3D Viewer!
    if (input.exportGlb) {
      const b64 = await page.evaluate(async () => {
        return (window as unknown as { __exportGlbBase64: () => Promise<string> }).__exportGlbBase64();
      });
      glbPath = path.join(outDir, `${path.basename(outputPath, ext)}.glb`);
      fs.writeFileSync(glbPath, Buffer.from(b64, 'base64'));
    }
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => assetServer.close(() => resolve()));
  }

  try {
    if (!isStill) {
      const pattern = path.join(tmpDir, 'frame_%05d.png');
      const args = ['-y', '-framerate', String(fps), '-i', pattern];
      if (outFmt === 'mov_alpha') {
        args.push('-c:v', 'qtrle', '-pix_fmt', 'argb', outputPath);
      } else if (outFmt === 'mp4') {
        const bg = (input.backgroundColor || '#05080f').replace('#', '');
        args.push(
          '-f', 'lavfi', '-t', String(durationSec), '-i', `color=c=0x${bg}:s=${width}x${height}:r=${fps}`,
          '-filter_complex', '[1:v][0:v]overlay=0:0,format=yuv420p[outv]',
          '-map', '[outv]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart',
          outputPath
        );
      } else {
        args.push(
          '-c:v', 'libvpx-vp9',
          '-pix_fmt', 'yuva420p',
          '-deadline', 'good',
          '-cpu-used', '4',
          '-row-mt', '1',
          '-threads', '0',
          '-crf', '22',
          '-b:v', '0',
          '-auto-alt-ref', '0',
          outputPath
        );
      }
      const enc = await runCommand(ffmpeg, args, 180_000);
      if (enc.code !== 0) {
        throw new Error(`FFmpeg 3D encode failed: ${enc.stderr.slice(-800)}`);
      }
    }

    logEvent('success', 'vfx', 'model3d_complete', `Created 3D model ${path.basename(outputPath)}${glbPath ? ' + .glb export' : ''}.`, {
      outputPath,
      glbPath,
      previewSheetPath,
    });

    return {
      outputPath,
      previewSheetPath,
      glbPath,
      format: outFmt,
      width,
      height,
      fps,
      durationSec,
      framesRendered: totalFrames,
      hasAlpha: outFmt === 'png_alpha' || outFmt === 'webm_alpha' || outFmt === 'mov_alpha',
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
