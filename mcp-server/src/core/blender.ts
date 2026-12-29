import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getStudioSubdir, requireFfmpeg, runCommand, safeFileName } from './media-bin.js';
import { logEvent } from './store.js';

export interface BlenderInfo {
  available: boolean;
  path?: string;
  version?: string;
}

let cachedBlender: BlenderInfo | null = null;

export function detectBlender(force = false): BlenderInfo {
  if (cachedBlender && !force) return cachedBlender;

  const candidates: string[] = [];
  if (process.env.BLENDER_PATH && fs.existsSync(process.env.BLENDER_PATH)) {
    candidates.push(process.env.BLENDER_PATH);
  }
  if (process.platform === 'win32') {
    const roots = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Blender Foundation'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Blender Foundation'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Blender Foundation'),
    ];
    for (const root of roots) {
      if (!root || !fs.existsSync(root)) continue;
      const dirs = fs.readdirSync(root).sort().reverse(); // prefer newest version e.g. 5.3 > 4.2
      for (const d of dirs) {
        const exe = path.join(root, d, 'blender.exe');
        if (fs.existsSync(exe)) candidates.push(exe);
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Blender.app/Contents/MacOS/Blender');
  } else {
    candidates.push('/usr/bin/blender', '/usr/local/bin/blender', '/snap/bin/blender');
  }
  candidates.push('blender');

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['--version'], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 6000,
      });
      const m = out.match(/Blender\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i);
      if (m) {
        cachedBlender = { available: true, path: bin, version: m[1] };
        return cachedBlender;
      }
    } catch {
      // try next
    }
  }
  cachedBlender = { available: false };
  return cachedBlender;
}

export interface BlenderRenderInput {
  preset?: string;
  modelPath?: string; // .blend, .glb, .gltf, .obj, .fbx
  blenderScript?: string; // Custom bpy Python script executed inside Blender after clearing scene (or modifying loaded .blend)
  color?: string;
  accentColor?: string;
  materialPreset?: string;
  showInternalCore?: boolean;
  textureEffect?: string;
  lighting?: string;
  animation?: 'turntable_360' | 'hero_float' | 'explode_parts' | 'static_still';
  cameraMove?: 'static' | 'orbit_360' | 'dolly_in' | 'dolly_out' | 'crane_up' | 'low_hero_pan' | 'handheld_drift';
  groundFloor?: 'none' | 'matte_shadow' | 'glossy_mirror';
  bloom?: boolean;
  dofFstop?: number;
  renderEngine?: 'EEVEE' | 'CYCLES';
  samples?: number;
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
  outputFormat?: 'png_alpha' | 'png' | 'webm_alpha' | 'mov_alpha' | 'prores_alpha' | 'mp4';
  backgroundColor?: string;
  exportGlb?: boolean;
  createPreviewSheet?: boolean;
  outputFileName?: string;
  outputPath?: string;
}

function hexToLinearRgb(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!hex) return fallback;
  const clean = hex.replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return fallback;
  const toLin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return [
    toLin(parseInt(full.slice(0, 2), 16)),
    toLin(parseInt(full.slice(2, 4), 16)),
    toLin(parseInt(full.slice(4, 6), 16)),
  ];
}

function buildBlenderPythonScript(cfg: {
  preset: string;
  modelPath?: string;
  blenderScript?: string;
  baseColor: [number, number, number];
  accentColor: [number, number, number];
  materialPreset: string;
  showInternalCore: boolean;
  textureEffect: string;
  lighting: string;
  animation: string;
  cameraMove: string;
  groundFloor: string;
  bloom: boolean;
  dofFstop: number;
  renderEngine: string;
  samples: number;
  width: number;
  height: number;
  fps: number;
  totalFrames: number;
  isStill: boolean;
  transparent: boolean;
  bgColor: [number, number, number];
  framesDir: string;
  stillPath: string;
  anglesDir?: string;
  glbPath?: string;
}): string {
  return `import bpy, json, math, os, sys
from mathutils import Vector, Euler

CFG = json.loads(${JSON.stringify(JSON.stringify(cfg))})

def pick_engine(scene, pref):
    items = [e.identifier for e in scene.render.bl_rna.properties['engine'].enum_items]
    if pref == 'CYCLES' and 'CYCLES' in items:
        scene.render.engine = 'CYCLES'
        scene.cycles.samples = int(CFG['samples'])
        # Auto-enable GPU Cycles (OPTIX -> CUDA -> HIP -> ONEAPI -> METAL) with clean CPU fallback
        used_gpu = False
        try:
            prefs = bpy.context.preferences.addons['cycles'].preferences
            for dev_type in ('OPTIX', 'CUDA', 'HIP', 'ONEAPI', 'METAL'):
                try:
                    prefs.compute_device_type = dev_type
                    prefs.get_devices()
                    devs = [d for d in prefs.devices if d.type != 'CPU']
                    if devs:
                        for d in prefs.devices:
                            d.use = (d.type != 'CPU')
                        scene.cycles.device = 'GPU'
                        used_gpu = True
                        break
                except Exception:
                    continue
        except Exception:
            pass
        if not used_gpu:
            scene.cycles.device = 'CPU'
        try:
            scene.cycles.use_denoising = True
        except Exception:
            pass
    else:
        for cand in ('BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE'):
            if cand in items:
                scene.render.engine = cand
                if hasattr(scene, 'eevee'):
                    if hasattr(scene.eevee, 'taa_render_samples'):
                        scene.eevee.taa_render_samples = max(16, int(CFG['samples']))
                    if hasattr(scene.eevee, 'use_raytracing'):
                        scene.eevee.use_raytracing = False
                break

def set_bsdf(bsdf, name, val):
    if name in bsdf.inputs:
        bsdf.inputs[name].default_value = val

def make_pbr_mat(name, preset, base_rgb, accent_rgb, tx_fx='none'):
    m = bpy.data.materials.new(name=name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputMaterial')
    bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
    nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])

    set_bsdf(bsdf, 'Base Color', (*base_rgb, 1.0))
    p = preset or 'brushed_steel'
    if p in ('brushed_steel', 'titanium', 'anodized_aluminum', 'polished_chrome', 'gold', 'copper', 'rose_gold'):
        set_bsdf(bsdf, 'Metallic', 1.0)
        set_bsdf(bsdf, 'Roughness', 0.06 if p == 'polished_chrome' else 0.16 if p == 'gold' else 0.24)
        set_bsdf(bsdf, 'Coat Weight', 0.2)
    elif p in ('clear_glass', 'tinted_glass', 'frosted_glass', 'water_liquid', 'ice_crystal'):
        set_bsdf(bsdf, 'Metallic', 0.0)
        set_bsdf(bsdf, 'Roughness', 0.32 if p == 'frosted_glass' else 0.14 if p == 'ice_crystal' else 0.04)
        set_bsdf(bsdf, 'Transmission Weight', 0.85 if p != 'tinted_glass' else 0.72)
        set_bsdf(bsdf, 'Alpha', 0.28 if p == 'clear_glass' else 0.34 if p == 'tinted_glass' else 0.56 if p == 'frosted_glass' else 0.58 if p == 'ice_crystal' else 0.45)
        set_bsdf(bsdf, 'IOR', 1.333 if p == 'water_liquid' else 1.31 if p == 'ice_crystal' else 1.52)
        set_bsdf(bsdf, 'Coat Weight', 0.85)
        set_bsdf(bsdf, 'Coat Roughness', 0.04)
        if p == 'ice_crystal':
            set_bsdf(bsdf, 'Emission Color', (*accent_rgb, 1.0))
            set_bsdf(bsdf, 'Emission Strength', 0.35)
        m.use_backface_culling = False
        if hasattr(m, 'surface_render_method'):
            m.surface_render_method = 'BLENDED'
        if hasattr(m, 'use_raytrace_refraction'):
            m.use_raytrace_refraction = True
    elif p == 'glossy_plastic':
        set_bsdf(bsdf, 'Metallic', 0.0)
        set_bsdf(bsdf, 'Roughness', 0.16)
        set_bsdf(bsdf, 'Coat Weight', 1.0)
        set_bsdf(bsdf, 'Coat Roughness', 0.05)
    elif p == 'emissive_neon':
        set_bsdf(bsdf, 'Base Color', (*accent_rgb, 1.0))
        set_bsdf(bsdf, 'Emission Color', (*accent_rgb, 1.0))
        set_bsdf(bsdf, 'Emission Strength', 6.5)
        set_bsdf(bsdf, 'Roughness', 0.2)
    elif p == 'carbon_fiber':
        set_bsdf(bsdf, 'Metallic', 0.45)
        set_bsdf(bsdf, 'Roughness', 0.30)
        set_bsdf(bsdf, 'Coat Weight', 0.85)
    else: # matte_obsidian / plastic / ceramic
        set_bsdf(bsdf, 'Metallic', 0.25 if p == 'matte_obsidian' else 0.0)
        set_bsdf(bsdf, 'Roughness', 0.46 if p == 'matte_obsidian' else 0.22 if p == 'ceramic' else 0.65)
        set_bsdf(bsdf, 'Coat Weight', 0.55 if p == 'ceramic' else 0.15)

    # Procedural bump / texture effects (100% real Blender shader nodes!)
    if tx_fx in ('brushed_linear', 'condensation_droplets', 'frost_ice', 'scratched_wear', 'carbon_weave', 'noise_grain'):
        tc = nt.nodes.new('ShaderNodeTexCoord')
        mp = nt.nodes.new('ShaderNodeMapping')
        nt.links.new(tc.outputs['Object'], mp.inputs['Vector'])
        bump = nt.nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value = 0.28 if tx_fx == 'condensation_droplets' else 0.14
        bump.inputs['Distance'].default_value = 0.015
        if tx_fx == 'brushed_linear':
            mp.inputs['Scale'].default_value = (1.5, 1.5, 48.0)
            tex = nt.nodes.new('ShaderNodeTexNoise')
            tex.inputs['Scale'].default_value = 28.0
            tex.inputs['Detail'].default_value = 8.0
            nt.links.new(mp.outputs['Vector'], tex.inputs['Vector'])
            nt.links.new(tex.outputs['Fac'], bump.inputs['Height'])
        elif tx_fx == 'condensation_droplets':
            tex = nt.nodes.new('ShaderNodeTexVoronoi')
            tex.inputs['Scale'].default_value = 34.0
            nt.links.new(mp.outputs['Vector'], tex.inputs['Vector'])
            ramp = nt.nodes.new('ShaderNodeValToRGB')
            ramp.color_ramp.elements[0].position = 0.0
            ramp.color_ramp.elements[0].color = (1, 1, 1, 1)
            ramp.color_ramp.elements[1].position = 0.24
            ramp.color_ramp.elements[1].color = (0, 0, 0, 1)
            nt.links.new(tex.outputs['Distance'], ramp.inputs['Fac'])
            nt.links.new(ramp.outputs['Color'], bump.inputs['Height'])
        elif tx_fx == 'carbon_weave':
            tex = nt.nodes.new('ShaderNodeTexChecker')
            tex.inputs['Scale'].default_value = 42.0
            nt.links.new(mp.outputs['Vector'], tex.inputs['Vector'])
            nt.links.new(tex.outputs['Fac'], bump.inputs['Height'])
        else:
            tex = nt.nodes.new('ShaderNodeTexNoise')
            tex.inputs['Scale'].default_value = 45.0
            tex.inputs['Detail'].default_value = 10.0
            nt.links.new(mp.outputs['Vector'], tex.inputs['Vector'])
            nt.links.new(tex.outputs['Fac'], bump.inputs['Height'])
        nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])
    return m

def add_smooth(obj, levels=2):
    mod = obj.modifiers.new('Subsurf', 'SUBSURF')
    mod.levels = levels
    mod.render_levels = levels
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.shade_smooth()

def create_lathe_object(name, profile_rz, segments=96, mat=None):
    mesh = bpy.data.meshes.new(name)
    verts = []
    faces = []
    n_rings = len(profile_rz)
    for r, z in profile_rz:
        for s in range(segments):
            ang = 2.0 * math.pi * s / segments
            verts.append((r * math.cos(ang), r * math.sin(ang), z))
    for i in range(n_rings - 1):
        for s in range(segments):
            ns = (s + 1) % segments
            a = i * segments + s
            b = i * segments + ns
            c = (i + 1) * segments + ns
            d = (i + 1) * segments + s
            faces.append((a, b, c, d))
    mesh.from_pydata(verts, [], faces)
    import bmesh
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    for poly in mesh.polygons:
        poly.use_smooth = True
    if mat:
        obj.data.materials.append(mat)
    return obj

def setup_studio(scene):
    world = bpy.data.worlds.new('StudioWorld')
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get('Background')
    if bg:
        if CFG['lighting'] == 'studio_bright':
            bg.inputs['Color'].default_value = (0.85, 0.90, 0.96, 1.0)
            bg.inputs['Strength'].default_value = 0.85
        else:
            bg.inputs['Color'].default_value = (0.08, 0.13, 0.22, 1.0)
            bg.inputs['Strength'].default_value = 0.55 if CFG['transparent'] else 0.45

    def add_area(name, loc, target, energy, color, size_x, size_y):
        ld = bpy.data.lights.new(name=name, type='AREA')
        ld.energy = energy
        ld.color = color
        ld.shape = 'RECTANGLE'
        ld.size = size_x
        ld.size_y = size_y
        obj = bpy.data.objects.new(name, ld)
        bpy.context.collection.objects.link(obj)
        obj.location = loc
        direction = Vector(target) - obj.location
        obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        return obj

    # Real photographic 3-point softbox lighting!
    add_area('KeySoftbox', (3.8, -3.5, 2.4), (0, 0, 0.1), 280.0, (1.0, 0.98, 0.96), 2.2, 4.6)
    add_area('FillSoftbox', (-4.2, -2.8, 1.4), (0, 0, 0.1), 175.0, (0.65, 0.86, 1.0), 2.8, 4.2)
    add_area('RimCyan', (-2.4, 3.4, 2.0), (0, 0, 0.2), 280.0, CFG['accentColor'], 1.4, 4.8)
    add_area('TopStrip', (0.0, -0.8, 5.2), (0, 0, 0.0), 140.0, (1.0, 1.0, 1.0), 3.0, 1.5)

def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)

def build_preset(root, preset):
    base_rgb = tuple(CFG['baseColor'])
    accent_rgb = tuple(CFG['accentColor'])
    tx = CFG['textureEffect'] or 'brushed_linear'
    body_mat = make_pbr_mat('MainBody', 'tinted_glass' if CFG['showInternalCore'] else CFG['materialPreset'], base_rgb, accent_rgb, tx)
    steel_mat = make_pbr_mat('Steel', 'brushed_steel', (0.68, 0.72, 0.78), accent_rgb, 'brushed_linear')
    obs_mat = make_pbr_mat('Obsidian', 'matte_obsidian', (0.03, 0.04, 0.06), accent_rgb, 'noise_grain')
    neon_mat = make_pbr_mat('Neon', 'emissive_neon', accent_rgb, accent_rgb, 'none')
    explode = []

    if preset == 'water_bottle':
        prof = [
            (0.01, -1.48), (0.40, -1.48), (0.50, -1.40), (0.56, -1.24),
            (0.56, 0.45), (0.55, 0.62), (0.49, 0.80), (0.41, 0.94),
            (0.40, 1.08), (0.37, 1.08), (0.37, 0.92), (0.46, 0.76), (0.49, 0.45), (0.49, -1.30), (0.01, -1.30)
        ]
        body = create_lathe_object('BottleBody', prof, 96, body_mat)
        body.parent = root
        explode.append((body, (0, 0, -0.35)))

        # Foot bumper ring
        bpy.ops.mesh.primitive_torus_add(major_radius=0.50, minor_radius=0.045, major_segments=64, minor_segments=16, location=(0, 0, -1.42))
        foot = bpy.context.active_object
        foot.data.materials.append(obs_mat)
        foot.parent = root
        explode.append((foot, (0, 0, -0.75)))

        # Stainless collar + glowing LED filter status ring
        collar = create_lathe_object('SteelCollar', [(0.40, 1.02),(0.435, 1.02),(0.435, 1.19),(0.40, 1.19)], 96, steel_mat)
        collar.parent = root
        explode.append((collar, (0, 0, 0.55)))
        bpy.ops.mesh.primitive_torus_add(major_radius=0.435, minor_radius=0.018, major_segments=72, minor_segments=16, location=(0, 0, 1.21))
        led = bpy.context.active_object
        led.data.materials.append(neon_mat)
        led.parent = root
        explode.append((led, (0, 0, 0.85)))

        # Precision chamfered cap + ergonomic recessed grip + sculpted carry loop
        cap_prof = [(0.01, 1.22),(0.425, 1.22),(0.44, 1.26),(0.44, 1.60),(0.41, 1.66),(0.01, 1.66)]
        cap = create_lathe_object('Cap', cap_prof, 96, obs_mat)
        cap.parent = root
        explode.append((cap, (0, 0, 1.25)))
        bpy.ops.mesh.primitive_torus_add(major_radius=0.31, minor_radius=0.042, major_segments=64, minor_segments=16, location=(0, 0, 1.66), rotation=(math.pi/2, 0, 0))
        loop = bpy.context.active_object
        loop.data.materials.append(steel_mat)
        loop.parent = root
        explode.append((loop, (0, 0, 1.65)))

        # Internal multi-stage carbon filter core!
        if CFG['showInternalCore'] or CFG['animation'] == 'explode_parts':
            filt = create_lathe_object('FilterCore', [(0.01, -0.15),(0.24, -0.15),(0.25, -0.08),(0.25, 0.90),(0.22, 0.95),(0.01, 0.95)], 72, steel_mat)
            filt.parent = root
            explode.append((filt, (0, 0, 0.35)))
            for zz in (0.02, 0.38, 0.74):
                bpy.ops.mesh.primitive_torus_add(major_radius=0.256, minor_radius=0.022, major_segments=64, minor_segments=14, location=(0, 0, zz))
                ring = bpy.context.active_object
                ring.data.materials.append(neon_mat)
                ring.parent = root
                explode.append((ring, (0, 0, 0.35)))
            bpy.ops.mesh.primitive_cylinder_add(radius=0.045, depth=1.1, vertices=32, location=(0, 0, -0.68))
            straw = bpy.context.active_object
            straw.data.materials.append(make_pbr_mat('Straw', 'frosted_glass', (0.4, 0.9, 1.0), accent_rgb))
            straw.parent = root
            explode.append((straw, (0, 0, -0.05)))
    elif preset == 'gem_crystal':
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=0.95, location=(0, 0, 0.1))
        gem = bpy.context.active_object
        gem.scale = (0.85, 1.25, 0.85)
        gem.data.materials.append(make_pbr_mat('Crystal', 'ice_crystal', base_rgb, accent_rgb, 'frost_ice'))
        gem.parent = root
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=0.38, location=(0, 0, 0.1))
        core = bpy.context.active_object
        core.data.materials.append(neon_mat)
        core.parent = root
    elif preset == 'soda_can':
        prof = [(0.01,-1.1),(0.44,-1.1),(0.55,-0.98),(0.57,-0.88),(0.57,0.88),(0.53,1.03),(0.49,1.10),(0.01,1.10)]
        can = create_lathe_object('SodaCan', prof, 96, make_pbr_mat('CanMat', CFG['materialPreset'] or 'anodized_aluminum', base_rgb, accent_rgb, 'condensation_droplets'))
        can.parent = root
        bpy.ops.mesh.primitive_torus_add(major_radius=0.495, minor_radius=0.028, major_segments=64, minor_segments=14, location=(0, 0, 1.10))
        rim = bpy.context.active_object
        rim.data.materials.append(steel_mat)
        rim.parent = root
    else:
        # Clean beveled cylinder/sphere hero fallback
        bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=0.85, location=(0, 0, 0))
        sp = bpy.context.active_object
        sp.data.materials.append(body_mat)
        add_smooth(sp, 1)
        sp.parent = root
    return explode

# Load existing .blend or clear scene
model_path = CFG.get('modelPath')
if model_path and model_path.lower().endswith('.blend'):
    bpy.ops.wm.open_mainfile(filepath=model_path)
else:
    clear_scene()

scene = bpy.context.scene
root = bpy.data.objects.new('YouAndTikRoot', None)
bpy.context.collection.objects.link(root)
explode_items = []

if model_path and not model_path.lower().endswith('.blend'):
    ext = os.path.splitext(model_path)[1].lower()
    if ext in ('.glb', '.gltf'):
        bpy.ops.import_scene.gltf(filepath=model_path)
    elif ext == '.obj':
        bpy.ops.wm.obj_import(filepath=model_path)
    elif ext == '.fbx':
        bpy.ops.import_scene.fbx(filepath=model_path)
    for o in list(bpy.context.selected_objects):
        o.parent = root
elif CFG.get('blenderScript'):
    ns = {'bpy': bpy, 'root': root, 'make_pbr_mat': make_pbr_mat, 'create_lathe_object': create_lathe_object, 'math': math, 'Vector': Vector}
    exec(CFG['blenderScript'], ns)
elif not model_path:
    explode_items = build_preset(root, CFG['preset'])

setup_studio(scene)

# Camera auto-framed cleanly to bounding box of root children!
meshes = [o for o in bpy.data.objects if o.type == 'MESH']
if meshes:
    min_c = Vector((1e9, 1e9, 1e9))
    max_c = Vector((-1e9, -1e9, -1e9))
    for o in meshes:
        for corner in o.bound_box:
            wc = o.matrix_world @ Vector(corner)
            min_c.x = min(min_c.x, wc.x); min_c.y = min(min_c.y, wc.y); min_c.z = min(min_c.z, wc.z)
            max_c.x = max(max_c.x, wc.x); max_c.y = max(max_c.y, wc.y); max_c.z = max(max_c.z, wc.z)
    ctr = (min_c + max_c) * 0.5
    span = max(max_c.z - min_c.z, max_c.x - min_c.x, 1.0)
else:
    ctr = Vector((0, 0, 0))
    span = 2.6

cam_data = bpy.data.cameras.new('StudioCam')
cam_data.lens = 50.0
cam_obj = bpy.data.objects.new('StudioCam', cam_data)
bpy.context.collection.objects.link(cam_obj)
scene.camera = cam_obj
cam_dist = span * 2.55
cam_obj.location = (0.0, -cam_dist, ctr.z + span * 0.14)
cam_dir = ctr - cam_obj.location
cam_obj.rotation_euler = cam_dir.to_track_quat('-Z', 'Y').to_euler()

# Optional shallow Depth-of-Field bokeh focused cleanly on the hero subject
if CFG.get('dofFstop', 0) > 0:
    cam_data.dof.use_dof = True
    cam_data.dof.focus_distance = cam_dist
    cam_data.dof.aperture_fstop = float(CFG['dofFstop'])

# Optional studio pedestal floor (glossy_mirror or matte_shadow)
if CFG.get('groundFloor') in ('glossy_mirror', 'matte_shadow') and meshes:
    bpy.ops.mesh.primitive_cylinder_add(radius=span * 1.4, depth=0.04, vertices=72, location=(ctr.x, ctr.y, min_c.z - 0.025))
    fl = bpy.context.active_object
    fl_mat = make_pbr_mat('StudioFloor', 'polished_chrome' if CFG['groundFloor'] == 'glossy_mirror' else 'matte_obsidian', (0.03, 0.04, 0.06), tuple(CFG['accentColor']), 'none')
    fl.data.materials.append(fl_mat)

# Optional Hollywood Compositor Fog-Glow Bloom (guarded across Blender 4.x & 5.x)
if CFG.get('bloom', True):
    try:
        scene.use_nodes = True
        nt = getattr(scene, 'node_tree', None)
        if nt and nt.nodes:
            rl = next((n for n in nt.nodes if n.type == 'R_LAYERS'), None)
            comp = next((n for n in nt.nodes if n.type == 'COMPOSITE'), None)
            if rl and comp:
                glare = nt.nodes.new('CompositorNodeGlare')
                glare.glare_type = 'FOG_GLOW'
                if hasattr(glare, 'quality'):
                    glare.quality = 'HIGH'
                if hasattr(glare, 'threshold'):
                    glare.threshold = 1.15
                if hasattr(glare, 'mix'):
                    glare.mix = -0.35
                nt.links.new(rl.outputs['Image'], glare.inputs['Image'])
                nt.links.new(glare.outputs['Image'], comp.inputs['Image'])
    except Exception:
        pass

def apply_camera_move(p, t_sec):
    cm = CFG.get('cameraMove', 'static')
    e = 4*p*p*p if p < 0.5 else 1 - pow(-2*p + 2, 3) / 2
    r = cam_dist
    ang = 0.0
    z_off = span * 0.14
    if cm == 'orbit_360':
        ang = p * math.pi * 2
    elif cm == 'dolly_in':
        r = cam_dist * (1.28 - 0.36 * e)
        ang = (e - 0.5) * 0.25
    elif cm == 'dolly_out':
        r = cam_dist * (0.86 + 0.38 * e)
    elif cm == 'crane_up':
        z_off = span * (-0.18 + 0.72 * e)
        ang = (e - 0.5) * 0.3
    elif cm == 'low_hero_pan':
        z_off = -span * 0.16
        ang = -0.5 + e * 1.0
        r = cam_dist * 0.94
    elif cm == 'handheld_drift':
        ang = math.sin(t_sec * 1.1) * 0.12
        z_off = span * (0.14 + math.cos(t_sec * 0.85) * 0.06)
    cam_obj.location = (ctr.x + math.sin(ang) * r, ctr.y - math.cos(ang) * r, ctr.z + z_off)
    cam_obj.rotation_euler = (ctr - cam_obj.location).to_track_quat('-Z', 'Y').to_euler()

# Render settings
pick_engine(scene, CFG['renderEngine'])
scene.render.resolution_x = int(CFG['width'])
scene.render.resolution_y = int(CFG['height'])
scene.render.resolution_percentage = 100
scene.render.fps = int(CFG['fps'])
scene.render.film_transparent = bool(CFG['transparent'])
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGBA' if CFG['transparent'] else 'RGB'
try:
    scene.view_settings.view_transform = 'AgX'
except Exception:
    scene.view_settings.view_transform = 'Filmic'

# Export optional .glb
if CFG.get('glbPath'):
    bpy.ops.export_scene.gltf(filepath=CFG['glbPath'], export_format='GLB')

base_locs = {o.name: o.location.copy() for o, _ in explode_items}

if CFG['isStill']:
    root.rotation_euler = (0.0, 0.0, -0.35)
    scene.render.filepath = CFG['stillPath']
    bpy.ops.render.render(write_still=True)
else:
    total = int(CFG['totalFrames'])
    for f in range(total):
        p = f / max(1, total - 1)
        apply_camera_move(p, f / max(1, int(CFG['fps'])))
        if CFG['animation'] == 'explode_parts':
            e = math.sin(p * math.pi)
            root.rotation_euler = (0.0, 0.0, -0.35 + p * 0.9)
            for o, off in explode_items:
                bl = base_locs[o.name]
                o.location = (bl.x + off[0]*e, bl.y + off[1]*e, bl.z + off[2]*e)
        elif CFG['animation'] == 'hero_float':
            root.rotation_euler = (0.0, 0.0, -0.35 + math.sin(p * math.pi * 2) * 0.35)
            root.location = (0.0, 0.0, math.sin(p * math.pi * 2) * 0.14)
        elif CFG['animation'] == 'turntable_360':
            root.rotation_euler = (0.0, 0.0, p * math.pi * 2)
        scene.render.filepath = os.path.join(CFG['framesDir'], f'frame_{f:05d}.png')
        bpy.ops.render.render(write_still=True)

# 4-angle QA preview sheet frames
if CFG.get('anglesDir'):
    os.makedirs(CFG['anglesDir'], exist_ok=True)
    for o, _ in explode_items:
        o.location = base_locs[o.name]
    root.location = (0, 0, 0)
    angles = [(0, 0.0), (0.65, 0.12), (math.pi, 0.0), (-0.85, 0.25)]
    scene.render.resolution_x = 360
    scene.render.resolution_y = 360
    for idx, (yaw, pitch) in enumerate(angles):
        root.rotation_euler = (pitch, 0.0, yaw)
        scene.render.filepath = os.path.join(CFG['anglesDir'], f'angle_{idx}.png')
        bpy.ops.render.render(write_still=True)
`;
}

export async function renderWithBlender(input: BlenderRenderInput): Promise<{
  outputPath: string;
  previewSheetPath?: string;
  glbPath?: string;
  blenderVersion: string;
  renderEngine: string;
  format: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  framesRendered: number;
  hasAlpha: boolean;
}> {
  const info = detectBlender();
  if (!info.available || !info.path) {
    throw new Error('Blender is not installed on this machine. Install Blender (https://www.blender.org) or use engine="babylon" in create_3d_model.');
  }

  const outFmt = input.outputFormat ?? 'png_alpha';
  const isStill = outFmt === 'png' || outFmt === 'png_alpha';
  const transparent = outFmt === 'png_alpha' || outFmt === 'webm_alpha' || outFmt === 'mov_alpha' || outFmt === 'prores_alpha';
  const width = Math.max(128, Math.min(3840, Math.round(input.width ?? (isStill ? 1024 : 720))));
  const height = Math.max(128, Math.min(3840, Math.round(input.height ?? (isStill ? 1024 : 1280))));
  const fps = isStill ? 1 : Math.max(12, Math.min(60, Math.round(input.fps ?? 24)));
  const durationSec = isStill ? 0 : Math.max(0.2, Math.min(60, input.durationSec ?? 3.0));
  const totalFrames = isStill ? 1 : Math.max(2, Math.round(durationSec * fps));
  const ext = isStill ? '.png' : outFmt === 'mov_alpha' || outFmt === 'prores_alpha' ? '.mov' : outFmt === 'mp4' ? '.mp4' : '.webm';

  const outDir = getStudioSubdir('models');
  const stem = input.preset || (input.modelPath ? path.basename(input.modelPath, path.extname(input.modelPath)) : 'blender-3d');
  const fileName = safeFileName(input.outputFileName || `blender-${stem}-${Date.now()}${ext}`, ext);
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-blender-'));
  const framesDir = path.join(tmpDir, 'frames');
  const anglesDir = input.createPreviewSheet !== false ? path.join(tmpDir, 'angles') : undefined;
  fs.mkdirSync(framesDir, { recursive: true });

  const glbPath = input.exportGlb ? path.join(outDir, `${path.basename(outputPath, ext)}.glb`) : undefined;
  const pyPath = path.join(tmpDir, 'render.py');
  const pyCode = buildBlenderPythonScript({
    preset: input.preset || 'water_bottle',
    modelPath: input.modelPath ? path.resolve(input.modelPath) : undefined,
    blenderScript: input.blenderScript,
    baseColor: hexToLinearRgb(input.color, [0.04, 0.14, 0.28]),
    accentColor: hexToLinearRgb(input.accentColor, [0.0, 0.85, 1.0]),
    materialPreset: input.materialPreset || 'brushed_steel',
    showInternalCore: Boolean(input.showInternalCore),
    textureEffect: input.textureEffect || 'brushed_linear',
    lighting: input.lighting || 'studio_dark',
    animation: input.animation || (isStill ? 'static_still' : 'turntable_360'),
    cameraMove: input.cameraMove || 'static',
    groundFloor: input.groundFloor || 'none',
    bloom: Boolean(input.bloom),
    dofFstop: input.dofFstop ?? 0,
    renderEngine: input.renderEngine || 'EEVEE',
    samples: Math.max(8, Math.min(256, Math.round(input.samples ?? (input.renderEngine === 'CYCLES' ? 32 : 24)))),
    width,
    height,
    fps,
    totalFrames,
    isStill,
    transparent,
    bgColor: hexToLinearRgb(input.backgroundColor, [0.01, 0.02, 0.04]),
    framesDir,
    stillPath: outputPath,
    anglesDir,
    glbPath,
  });
  fs.writeFileSync(pyPath, pyCode, 'utf8');

  logEvent('info', 'vfx', 'blender_start', `Rendering with Blender ${info.version} (${input.renderEngine || 'EEVEE'}, ${width}x${height}, ${outFmt})...`, {
    preset: input.preset,
    outputPath,
  });

  try {
    const res = await runCommand(info.path, ['--background', '--factory-startup', '--python-exit-code', '1', '--python', pyPath], 600_000);
    if (res.code !== 0) {
      throw new Error(`Blender render failed: ${(res.stderr || res.stdout).slice(-900)}`);
    }

    const ffmpeg = await requireFfmpeg();
    if (!isStill) {
      const pattern = path.join(framesDir, 'frame_%05d.png');
      const args = ['-y', '-framerate', String(fps), '-i', pattern];
      if (outFmt === 'mov_alpha') args.push('-c:v', 'qtrle', '-pix_fmt', 'argb', outputPath);
      else if (outFmt === 'prores_alpha') args.push('-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', outputPath);
      else if (outFmt === 'mp4') {
        const bg = (input.backgroundColor || '#05080f').replace('#', '');
        args.push('-f', 'lavfi', '-t', String(durationSec), '-i', `color=c=0x${bg}:s=${width}x${height}:r=${fps}`, '-filter_complex', '[1:v][0:v]overlay=0:0,format=yuv420p[outv]', '-map', '[outv]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart', outputPath);
      } else {
        args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-threads', '0', '-crf', '22', '-b:v', '0', '-auto-alt-ref', '0', outputPath);
      }
      const enc = await runCommand(ffmpeg, args, 180_000);
      if (enc.code !== 0) throw new Error(`FFmpeg Blender encode failed: ${enc.stderr.slice(-600)}`);
    }

    let previewSheetPath: string | undefined;
    if (anglesDir && fs.existsSync(anglesDir)) {
      const angFiles = [0, 1, 2, 3].map((i) => path.join(anglesDir, `angle_${i}.png`)).filter((p) => fs.existsSync(p));
      if (angFiles.length === 4) {
        const pOut = path.join(getStudioSubdir('frames'), `${path.basename(outputPath, ext)}-blender-angles.png`);
        const fi: string[] = [];
        for (const f of angFiles) fi.push('-i', f);
        const pr = await runCommand(
          ffmpeg,
          [
            '-y',
            ...fi,
            '-filter_complex',
            angFiles.map((_, i) => `color=c=#141418:s=360x360[bg${i}];[${i}:v]scale=360:360:force_original_aspect_ratio=decrease[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2[t${i}]`).join(';') + ';[t0][t1][t2][t3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0[sheet]',
            '-map', '[sheet]',
            '-frames:v', '1',
            pOut,
          ],
          30_000
        );
        if (pr.code === 0 && fs.existsSync(pOut)) previewSheetPath = pOut;
      }
    }

    logEvent('success', 'vfx', 'blender_complete', `Blender ${info.version} render complete -> ${path.basename(outputPath)}.`, {
      outputPath,
      glbPath,
      previewSheetPath,
    });

    return {
      outputPath,
      previewSheetPath,
      glbPath,
      blenderVersion: info.version || 'unknown',
      renderEngine: input.renderEngine || 'EEVEE',
      format: outFmt,
      width,
      height,
      fps,
      durationSec,
      framesRendered: totalFrames,
      hasAlpha: transparent,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
