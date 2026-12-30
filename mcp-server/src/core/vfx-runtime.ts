/**
 * Zero-dependency browser Motion-Graphics & VFX runtime (`window.YTVFX`)
 * injected automatically into custom_canvas and custom_html renders.
 * Gives AI agents After-Effects-style easings, spring physics, keyframes,
 * deterministic noise, particles, lightning bolts, lens flares, 3D projection,
 * and kinetic typography in one-line calls.
 */
export const YTVFX_RUNTIME_JS = `
(() => {
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const lerp = (a, b, t) => a + (b - a) * t;
  const invLerp = (a, b, v) => (b === a ? 0 : clamp((v - a) / (b - a), 0, 1));

  const ease = {
    linear: (t) => t,
    inQuad: (t) => t * t,
    outQuad: (t) => 1 - (1 - t) * (1 - t),
    inOutQuad: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
    inCubic: (t) => t * t * t,
    outCubic: (t) => 1 - Math.pow(1 - t, 3),
    inOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
    inExpo: (t) => (t === 0 ? 0 : Math.pow(2, 10 * t - 10)),
    outExpo: (t) => (t === 1 ? 1 : 1 - Math.pow(2, -10 * t)),
    inOutExpo: (t) => (t === 0 ? 0 : t === 1 ? 1 : t < 0.5 ? Math.pow(2, 20 * t - 10) / 2 : (2 - Math.pow(2, -20 * t + 10)) / 2),
    inBack: (t) => { const c1 = 1.70158, c3 = c1 + 1; return c3 * t * t * t - c1 * t * t; },
    outBack: (t) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); },
    inOutBack: (t) => { const c1 = 1.70158, c2 = c1 * 1.525; return t < 0.5 ? (Math.pow(2 * t, 2) * ((c2 + 1) * 2 * t - c2)) / 2 : (Math.pow(2 * t - 2, 2) * ((c2 + 1) * (t * 2 - 2) + c2) + 2) / 2; },
    outElastic: (t) => {
      if (t === 0 || t === 1) return t;
      return Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
    },
    outBounce: (t) => {
      const n1 = 7.5625, d1 = 2.75;
      if (t < 1 / d1) return n1 * t * t;
      if (t < 2 / d1) return n1 * (t -= 1.5 / d1) * t + 0.75;
      if (t < 2.5 / d1) return n1 * (t -= 2.25 / d1) * t + 0.9375;
      return n1 * (t -= 2.625 / d1) * t + 0.984375;
    },
  };

  function spring(t, stiffness = 180, damping = 16) {
    if (t <= 0) return 0;
    const w0 = Math.sqrt(stiffness);
    const zeta = damping / (2 * w0);
    if (zeta < 1) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
    }
    return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
  }

  // Keyframe interpolator: kf(t, [[time, value, easingName?], ...])
  function kf(t, frames) {
    if (!frames || frames.length === 0) return 0;
    if (t <= frames[0][0]) return frames[0][1];
    const last = frames[frames.length - 1];
    if (t >= last[0]) return last[1];
    for (let i = 0; i < frames.length - 1; i++) {
      const a = frames[i], b = frames[i + 1];
      if (t >= a[0] && t <= b[0]) {
        const u = invLerp(a[0], b[0], t);
        const fn = ease[b[2] || 'inOutCubic'] || ease.linear;
        return lerp(a[1], b[1], fn(u));
      }
    }
    return last[1];
  }

  function rng(seed = 1337) {
    let a = seed >>> 0;
    return () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hash2(x, y) {
    const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function noise2D(x, y) {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy), b = hash2(ix + 1, iy);
    const c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
    return lerp(lerp(a, b, ux), lerp(c, d, ux), uy);
  }

  function fbm(x, y, octaves = 4) {
    let sum = 0, amp = 0.5, freq = 1;
    for (let i = 0; i < octaves; i++) {
      sum += amp * noise2D(x * freq, y * freq);
      freq *= 2.02;
      amp *= 0.5;
    }
    return sum;
  }

  function hexToRgb(hex) {
    const h = String(hex || '#FFFFFF').replace('#', '');
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    return [parseInt(full.slice(0, 2), 16) || 0, parseInt(full.slice(2, 4), 16) || 0, parseInt(full.slice(4, 6), 16) || 0];
  }

  function hexToRgba(hex, a = 1) {
    const [r, g, b] = hexToRgb(hex);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + clamp(a, 0, 1).toFixed(3) + ')';
  }

  function lerpColor(hexA, hexB, t) {
    const a = hexToRgb(hexA), b = hexToRgb(hexB), u = clamp(t, 0, 1);
    return 'rgb(' + Math.round(lerp(a[0], b[0], u)) + ',' + Math.round(lerp(a[1], b[1], u)) + ',' + Math.round(lerp(a[2], b[2], u)) + ')';
  }

  function project3D(x, y, z, rx = 0, ry = 0, rz = 0, fov = 700, cx = 0, cy = 0) {
    const cxR = Math.cos(rx), sxR = Math.sin(rx);
    const cyR = Math.cos(ry), syR = Math.sin(ry);
    const czR = Math.cos(rz), szR = Math.sin(rz);
    let y1 = y * cxR - z * sxR, z1 = y * sxR + z * cxR;
    let x2 = x * cyR + z1 * syR, z2 = -x * syR + z1 * cyR;
    let x3 = x2 * czR - y1 * szR, y3 = x2 * szR + y1 * czR;
    const scale = fov / Math.max(40, fov + z2);
    return { x: cx + x3 * scale, y: cy + y3 * scale, z: z2, scale };
  }

  function lightningBolt(ctx, x1, y1, x2, y2, seed = 1, opts = {}) {
    const r = rng(seed);
    const steps = opts.segments || 14;
    const jitter = opts.jitter || 42;
    const color = opts.color || '#00F5FF';
    const width = opts.width || 4;
    const pts = [{ x: x1, y: y1 }];
    for (let i = 1; i < steps; i++) {
      const u = i / steps;
      const env = Math.sin(u * Math.PI);
      pts.push({
        x: lerp(x1, x2, u) + (r() - 0.5) * jitter * 2 * env,
        y: lerp(y1, y2, u) + (r() - 0.5) * jitter * 2 * env,
      });
    }
    pts.push({ x: x2, y: y2 });
    const drawPath = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    };
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = hexToRgba(color, 0.35);
    ctx.shadowColor = color;
    ctx.shadowBlur = width * 7;
    ctx.lineWidth = width * 3.5;
    drawPath();
    ctx.strokeStyle = color;
    ctx.shadowBlur = width * 3;
    ctx.lineWidth = width * 1.4;
    drawPath();
    ctx.strokeStyle = '#FFFFFF';
    ctx.shadowBlur = 0;
    ctx.lineWidth = Math.max(1.2, width * 0.5);
    drawPath();
    ctx.restore();
    return pts;
  }

  function lensFlare(ctx, x, y, radius = 260, color = '#00F5FF', alpha = 0.85) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
    g.addColorStop(0, hexToRgba('#FFFFFF', alpha));
    g.addColorStop(0.18, hexToRgba(color, alpha * 0.72));
    g.addColorStop(0.55, hexToRgba(color, alpha * 0.16));
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    // Anamorphic horizontal streak
    const streakW = radius * 3.6;
    const sg = ctx.createLinearGradient(x - streakW, y, x + streakW, y);
    sg.addColorStop(0, 'rgba(0,0,0,0)');
    sg.addColorStop(0.42, hexToRgba(color, alpha * 0.28));
    sg.addColorStop(0.5, hexToRgba('#FFFFFF', alpha * 0.95));
    sg.addColorStop(0.58, hexToRgba(color, alpha * 0.28));
    sg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = sg;
    ctx.fillRect(x - streakW, y - radius * 0.08, streakW * 2, radius * 0.16);
    ctx.restore();
  }

  function glowText(ctx, text, x, y, opts = {}) {
    ctx.save();
    ctx.font = (opts.weight || '900') + ' ' + (opts.size || 72) + 'px ' + (opts.font || '"Segoe UI", Impact, sans-serif');
    ctx.textAlign = opts.align || 'center';
    ctx.textBaseline = opts.baseline || 'middle';
    if (opts.strokeWidth) {
      ctx.lineWidth = opts.strokeWidth;
      ctx.strokeStyle = opts.strokeColor || '#000000';
      ctx.lineJoin = 'round';
      ctx.strokeText(text, x, y);
    }
    ctx.shadowColor = opts.glowColor || opts.color || '#FFFFFF';
    ctx.shadowBlur = opts.blur ?? 28;
    ctx.fillStyle = opts.color || '#FFFFFF';
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  function kineticText(ctx, text, x, y, t, opts = {}) {
    const mode = opts.mode || 'stagger_up';
    const size = opts.size || 76;
    const stagger = opts.stagger ?? 0.045;
    const words = mode === 'word_pop' ? text.split(/\\s+/) : text.split('');
    ctx.save();
    ctx.font = (opts.weight || '900') + ' ' + size + 'px ' + (opts.font || 'Impact, "Segoe UI", sans-serif');
    ctx.textBaseline = 'middle';
    const gap = mode === 'word_pop' ? size * 0.26 : (opts.tracking || 0);
    const widths = words.map(w => ctx.measureText(w).width);
    const totalW = widths.reduce((a, b) => a + b, 0) + Math.max(0, words.length - 1) * gap;
    let cx = x - totalW / 2;
    const color = opts.color || '#FFFFFF';
    const accent = opts.accent || '#FFE500';
    for (let i = 0; i < words.length; i++) {
      const localT = t - i * stagger;
      const p = clamp(localT / (opts.animDur || 0.35), 0, 1);
      const wMid = cx + widths[i] / 2;
      if (p > 0) {
        ctx.save();
        let dy = 0, sc = 1, alpha = p;
        if (mode === 'stagger_up') { dy = (1 - ease.outBack(p)) * size * 0.9; }
        else if (mode === 'word_pop') { sc = 0.4 + 0.6 * ease.outBack(p); }
        else if (mode === 'wave') { dy = Math.sin(t * 7 + i * 0.6) * size * 0.16; alpha = clamp(t * 4, 0, 1); }
        ctx.globalAlpha = clamp(alpha, 0, 1);
        ctx.translate(wMid, y + dy);
        ctx.scale(sc, sc);
        ctx.textAlign = 'center';
        ctx.lineWidth = Math.max(2, size * 0.09);
        ctx.strokeStyle = '#000000';
        ctx.lineJoin = 'round';
        ctx.strokeText(words[i], 0, 0);
        ctx.shadowColor = accent;
        ctx.shadowBlur = opts.blur ?? 14;
        ctx.fillStyle = p < 0.72 && mode !== 'wave' ? accent : color;
        ctx.fillText(words[i], 0, 0);
        ctx.restore();
      }
      cx += widths[i] + gap;
    }
    ctx.restore();
  }

  function createEmitter(opts = {}) {
    const r = rng(opts.seed || 777);
    const count = opts.count || 90;
    const colors = opts.colors || ['#FFFFFF', '#00F5FF', '#FFE500'];
    const particles = Array.from({ length: count }, () => ({
      angle: (opts.direction ?? -Math.PI / 2) + (r() - 0.5) * (opts.spread ?? Math.PI * 2),
      speed: lerp(opts.minSpeed ?? 120, opts.maxSpeed ?? 650, r()),
      size: lerp(opts.minSize ?? 4, opts.maxSize ?? 14, r()),
      rot: r() * Math.PI * 2,
      vrot: (r() - 0.5) * 14,
      delay: r() * (opts.emitWindow ?? 0.15),
      life: lerp((opts.life ?? 1.2) * 0.6, opts.life ?? 1.2, r()),
      color: colors[Math.floor(r() * colors.length)],
    }));
    const ox = opts.originX ?? 540, oy = opts.originY ?? 960;
    const gravity = opts.gravity ?? 260, drag = opts.drag ?? 1.2;
    const shape = opts.shape || 'circle';
    return {
      draw(ctx, t) {
        for (const p of particles) {
          const lt = t - p.delay;
          if (lt <= 0 || lt > p.life) continue;
          const u = lt / p.life;
          const travel = (p.speed / Math.max(0.01, drag)) * (1 - Math.exp(-drag * lt));
          const x = ox + Math.cos(p.angle) * travel;
          const y = oy + Math.sin(p.angle) * travel + 0.5 * gravity * lt * lt;
          const alpha = clamp(1 - Math.pow(u, 1.5), 0, 1);
          const sz = p.size * (1 - u * 0.35);
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.translate(x, y);
          ctx.rotate(p.rot + p.vrot * lt);
          ctx.fillStyle = p.color;
          ctx.shadowColor = p.color;
          ctx.shadowBlur = opts.blur ?? 12;
          if (shape === 'spark') {
            ctx.fillRect(-sz * 1.4, -sz * 0.25, sz * 2.8, sz * 0.5);
          } else if (shape === 'confetti' || shape === 'shard') {
            ctx.fillRect(-sz * 0.6, -sz * 0.32, sz * 1.2, sz * 0.64);
          } else if (shape === 'ring') {
            ctx.strokeStyle = p.color;
            ctx.lineWidth = Math.max(1.5, sz * 0.28);
            ctx.beginPath(); ctx.arc(0, 0, sz * (1 + u * 2), 0, Math.PI * 2); ctx.stroke();
          } else {
            ctx.beginPath(); ctx.arc(0, 0, sz * 0.5, 0, Math.PI * 2); ctx.fill();
          }
          ctx.restore();
        }
      },
    };
  }

  function godRays(ctx, cx, cy, count = 16, radius = 900, color = '#00F5FF', t = 0, alpha = 0.22) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < count; i++) {
      const baseAng = (i / count) * Math.PI * 2 + t * 0.14;
      const spread = (Math.PI / count) * (0.28 + 0.22 * Math.sin(t * 1.9 + i * 2.1));
      const len = radius * (0.65 + 0.35 * Math.sin(t * 1.3 + i * 1.7));
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, len);
      g.addColorStop(0, hexToRgba(color, alpha * (0.65 + 0.35 * Math.sin(t * 2.5 + i))));
      g.addColorStop(0.55, hexToRgba(color, alpha * 0.2));
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, len, baseAng - spread, baseAng + spread);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function energyField(ctx, cx, cy, radius = 260, t = 0, color = '#00F5FF', audio = null) {
    const bass = audio && audio.bass ? audio.bass : 0;
    const pulse = 1 + bass * 0.18 + Math.sin(t * 3.5) * 0.04;
    const r = radius * pulse;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let layer = 0; layer < 3; layer++) {
      const lr = r * (0.85 + layer * 0.16);
      ctx.beginPath();
      const segs = 96;
      for (let i = 0; i <= segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        const w =
          Math.sin(ang * (5 + layer * 2) + t * (2.6 - layer * 0.6)) * (8 + bass * 20) +
          Math.cos(ang * (9 - layer) - t * (3.8 + layer * 0.4)) * (5 + bass * 10);
        const px = cx + Math.cos(ang) * (lr + w);
        const py = cy + Math.sin(ang) * (lr + w);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.strokeStyle = layer === 0 ? '#FFFFFF' : hexToRgba(color, 0.72 - layer * 0.2);
      ctx.shadowColor = color;
      ctx.shadowBlur = 24 - layer * 5;
      ctx.lineWidth = layer === 0 ? 3 : 5 - layer;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawSpherePoints3D(ctx, cx, cy, radius = 200, count = 90, rx = 0, ry = 0, rz = 0, color = '#00F5FF', t = 0, audio = null) {
    const bass = audio && audio.bass ? audio.bass : 0;
    const scaleR = radius * (1 + bass * 0.12);
    const phi = Math.PI * (3 - Math.sqrt(5));
    const pts = [];
    for (let i = 0; i < count; i++) {
      const y = 1 - (i / Math.max(1, count - 1)) * 2;
      const rad = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = phi * i;
      const x = Math.cos(theta) * rad * scaleR;
      const z = Math.sin(theta) * rad * scaleR;
      pts.push(project3D(x, y * scaleR, z, rx, ry + t * 0.85, rz, 780, cx, cy));
    }
    // Neural connection edges between nearby projected points
    ctx.save();
    ctx.lineWidth = 1.25;
    const maxDist = scaleR * 0.56;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const dx = pts[i].x - pts[j].x, dy = pts[i].y - pts[j].y;
        const d = Math.hypot(dx, dy);
        if (d < maxDist) {
          const depthA = clamp((pts[i].scale + pts[j].scale - 1.2) * 0.85, 0.08, 0.55);
          ctx.strokeStyle = hexToRgba(color, (1 - d / maxDist) * depthA);
          ctx.beginPath();
          ctx.moveTo(pts[i].x, pts[i].y);
          ctx.lineTo(pts[j].x, pts[j].y);
          ctx.stroke();
        }
      }
    }
    pts.sort((a, b) => a.z - b.z);
    for (const p of pts) {
      const sz = Math.max(1.8, 4.4 * p.scale + bass * 2.5);
      const a = clamp(p.scale * 0.9, 0.25, 1);
      ctx.fillStyle = hexToRgba(p.z < 0 ? '#FFFFFF' : color, a);
      ctx.shadowColor = color;
      ctx.shadowBlur = p.z < 0 ? 14 : 6;
      ctx.beginPath();
      ctx.arc(p.x, p.y, sz, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    return pts;
  }

  function drawOrbitalRings3D(ctx, cx, cy, radius = 260, count = 3, t = 0, color = '#00F5FF', accent = '#FFE500') {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let r = 0; r < count; r++) {
      const rr = radius * (0.9 + r * 0.14);
      const rx = 0.9 + r * 0.55 + Math.sin(t * 0.7 + r) * 0.25;
      const ry = t * (0.9 + r * 0.35) * (r % 2 === 0 ? 1 : -1);
      const segs = 72;
      ctx.beginPath();
      for (let i = 0; i <= segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        const p = project3D(Math.cos(ang) * rr, Math.sin(ang) * rr, 0, rx, ry, r * 0.6, 800, cx, cy);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.closePath();
      ctx.strokeStyle = hexToRgba(r % 2 === 0 ? color : accent, 0.65 - r * 0.1);
      ctx.shadowColor = r % 2 === 0 ? color : accent;
      ctx.shadowBlur = 18;
      ctx.lineWidth = 3;
      ctx.stroke();
      // Orbiting photon bead
      const bAng = t * (2.8 - r * 0.5) + r * 2.1;
      const bp = project3D(Math.cos(bAng) * rr, Math.sin(bAng) * rr, 0, rx, ry, r * 0.6, 800, cx, cy);
      ctx.fillStyle = '#FFFFFF';
      ctx.shadowBlur = 24;
      ctx.beginPath();
      ctx.arc(bp.x, bp.y, 7 * bp.scale, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawCube3D(ctx, cx, cy, size = 160, rx = 0, ry = 0, rz = 0, color = '#00F5FF', lineWidth = 3) {
    const h = size / 2;
    const verts = [[-h,-h,-h],[h,-h,-h],[h,h,-h],[-h,h,-h],[-h,-h,h],[h,-h,h],[h,h,h],[-h,h,h]]
      .map(([x,y,z]) => project3D(x, y, z, rx, ry, rz, 750, cx, cy));
    const edges = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
    ctx.save();
    ctx.strokeStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 18;
    ctx.lineWidth = lineWidth;
    for (const [a, b] of edges) {
      ctx.beginPath();
      ctx.moveTo(verts[a].x, verts[a].y);
      ctx.lineTo(verts[b].x, verts[b].y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function hudReticle(ctx, cx, cy, radius = 180, t = 0, label = '', color = '#00F5FF') {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = hexToRgba(color, 0.85);
    ctx.shadowColor = color;
    ctx.shadowBlur = 16;
    // Outer spinning segmented arcs
    ctx.save();
    ctx.rotate(t * 0.9);
    ctx.lineWidth = 3.5;
    for (let i = 0; i < 4; i++) {
      ctx.beginPath();
      ctx.arc(0, 0, radius, i * Math.PI / 2 + 0.16, i * Math.PI / 2 + 1.15);
      ctx.stroke();
    }
    ctx.restore();
    // Inner counter-spinning dashed ticks
    ctx.save();
    ctx.rotate(-t * 1.3);
    ctx.lineWidth = 2;
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      const r0 = radius * (i % 6 === 0 ? 0.78 : 0.84);
      const r1 = radius * 0.91;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
      ctx.stroke();
    }
    ctx.restore();
    // Corner brackets
    ctx.lineWidth = 2.5;
    const b = radius * 1.18, s = 26;
    for (const [sx, sy] of [[-1,-1],[1,-1],[1,1],[-1,1]]) {
      ctx.beginPath();
      ctx.moveTo(sx * (b - s), sy * b);
      ctx.lineTo(sx * b, sy * b);
      ctx.lineTo(sx * b, sy * (b - s));
      ctx.stroke();
    }
    if (label) {
      ctx.shadowBlur = 12;
      ctx.font = '800 22px monospace';
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.fillText(label, 0, radius * 1.34);
    }
    ctx.restore();
  }

  function morphBlob(ctx, cx, cy, radius = 190, t = 0, color = '#00F5FF', audio = null) {
    const bass = audio && audio.bass ? audio.bass : 0;
    const segs = 72;
    ctx.save();
    const g = ctx.createRadialGradient(cx - radius * 0.25, cy - radius * 0.25, radius * 0.1, cx, cy, radius * 1.3);
    g.addColorStop(0, '#FFFFFF');
    g.addColorStop(0.38, hexToRgba(color, 0.88));
    g.addColorStop(1, hexToRgba(color, 0.08));
    ctx.fillStyle = g;
    ctx.shadowColor = color;
    ctx.shadowBlur = 38;
    ctx.beginPath();
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const n = fbm(Math.cos(a) * 1.4 + t * 0.65, Math.sin(a) * 1.4 + t * 0.55, 3);
      const r = radius * (0.76 + n * 0.42 + bass * 0.18);
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function animatedCounter(ctx, targetVal, t, startSec = 0, durSec = 1.0, x = 0, y = 0, opts = {}) {
    const p = ease.outExpo(invLerp(startSec, startSec + Math.max(0.05, durSec), t));
    const cur = targetVal * p;
    const decimals = opts.decimals ?? 0;
    const formatted = (opts.prefix || '') + cur.toFixed(decimals) + (opts.suffix || '');
    glowText(ctx, formatted, x, y, {
      size: opts.size || 96,
      color: opts.color || '#FFFFFF',
      glowColor: opts.glowColor || '#00F5FF',
      blur: opts.blur ?? 26,
      strokeWidth: opts.strokeWidth ?? 6,
      font: opts.font || 'Impact, "Segoe UI Black", sans-serif',
    });
  }

  function glitchSlice(ctx, sourceCanvas, t, intensity = 1) {
    const W = sourceCanvas.width, H = sourceCanvas.height;
    const r = rng(404 + Math.floor(t * 24) * 37);
    const slices = Math.round(6 + 10 * intensity);
    for (let i = 0; i < slices; i++) {
      const sy = Math.floor(r() * H);
      const sh = Math.floor(6 + r() * (H * 0.08));
      const dx = Math.floor((r() - 0.5) * 64 * intensity);
      ctx.drawImage(sourceCanvas, 0, sy, W, sh, dx, sy, W, sh);
    }
  }

  function chromaticSplit(ctx, sourceCanvas, shiftPx = 8) {
    const W = sourceCanvas.width, H = sourceCanvas.height;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.55;
    ctx.drawImage(sourceCanvas, -shiftPx, 0, W, H);
    ctx.drawImage(sourceCanvas, shiftPx, 0, W, H);
    ctx.restore();
  }

  function cameraShake(ctx, t, intensity = 1, seed = 101) {
    const k = intensity * 14;
    const dx = (fbm(t * 9.5 + seed, seed * 0.13, 3) - 0.5) * 2 * k;
    const dy = (fbm(seed * 0.27, t * 10.3 + seed, 3) - 0.5) * 2 * k;
    const rot = (fbm(t * 7.2 + seed * 1.7, t * 3.1, 2) - 0.5) * 0.032 * intensity;
    ctx.translate(dx, dy);
    ctx.rotate(rot);
    return { dx, dy, rot };
  }

  function chromaticAberration(ctx, sourceCanvas, shiftPx = 6) {
    const W = sourceCanvas.width, H = sourceCanvas.height;
    const s = Math.max(1, Math.round(shiftPx));
    const tmp = document.createElement('canvas');
    tmp.width = W; tmp.height = H;
    const tc = tmp.getContext('2d');
    tc.drawImage(sourceCanvas, 0, 0);
    const src = tc.getImageData(0, 0, W, H);
    const out = tc.createImageData(W, H);
    const sd = src.data, od = out.data;
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const i = (row + x) * 4;
        const xr = Math.min(W - 1, x + s);
        const xb = Math.max(0, x - s);
        od[i] = sd[(row + xr) * 4];
        od[i + 1] = sd[i + 1];
        od[i + 2] = sd[(row + xb) * 4 + 2];
        od[i + 3] = Math.max(sd[(row + xr) * 4 + 3], sd[i + 3], sd[(row + xb) * 4 + 3]);
      }
    }
    ctx.putImageData(out, 0, 0);
  }

  function bloomPass(ctx, sourceCanvas, strength = 0.65, blurPx = 18) {
    const W = sourceCanvas.width, H = sourceCanvas.height;
    const tmp = document.createElement('canvas');
    tmp.width = W; tmp.height = H;
    const tc = tmp.getContext('2d');
    tc.filter = 'blur(' + Math.max(2, blurPx) + 'px) brightness(1.35)';
    tc.drawImage(sourceCanvas, 0, 0);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = clamp(strength, 0, 1.5);
    ctx.drawImage(tmp, 0, 0);
    ctx.restore();
  }

  function anamorphicFlare(ctx, x, y, opts = {}) {
    const color = opts.color || '#00F5FF';
    const radius = opts.radius || 280;
    const alpha = opts.alpha ?? 0.9;
    const ghosts = opts.ghosts ?? 4;
    lensFlare(ctx, x, y, radius, color, alpha);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    // Cinema star rays
    for (let i = 0; i < 6; i++) {
      const ang = (i / 6) * Math.PI + (opts.rotation || 0);
      const len = radius * (i % 2 === 0 ? 1.5 : 0.9);
      const g = ctx.createLinearGradient(x - Math.cos(ang) * len, y - Math.sin(ang) * len, x + Math.cos(ang) * len, y + Math.sin(ang) * len);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.5, hexToRgba('#FFFFFF', alpha * 0.48));
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.strokeStyle = g;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x - Math.cos(ang) * len, y - Math.sin(ang) * len);
      ctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
      ctx.stroke();
    }
    // Secondary optical ghost rings
    const cx = ctx.canvas.width * 0.5, cy = ctx.canvas.height * 0.5;
    for (let gIdx = 1; gIdx <= ghosts; gIdx++) {
      const f = gIdx * 0.42;
      const gx = lerp(x, cx * 2 - x, f), gy = lerp(y, cy * 2 - y, f);
      const gr = radius * (0.14 + (gIdx % 3) * 0.08);
      ctx.strokeStyle = hexToRgba(gIdx % 2 === 0 ? color : '#FF66CC', alpha * 0.22);
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(gx, gy, gr, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }

  function smokePlume(ctx, x, y, t = 0, opts = {}) {
    const count = opts.count || 24;
    const color = opts.color || '#cbd5e1';
    const spread = opts.spread || 180;
    const rise = opts.rise || 340;
    const maxR = opts.maxRadius || 120;
    const alpha = opts.alpha ?? 0.28;
    const r = rng(opts.seed || 303);
    ctx.save();
    for (let i = 0; i < count; i++) {
      const life = ((t * (0.35 + r() * 0.35) + r()) % 1);
      const px = x + (r() - 0.5) * spread * (0.4 + life) + Math.sin(t * 1.4 + i) * 35 * life;
      const py = y - life * rise;
      const rad = maxR * (0.35 + life * 0.95);
      const a = Math.sin(life * Math.PI) * alpha;
      const g = ctx.createRadialGradient(px, py, rad * 0.1, px, py, rad);
      g.addColorStop(0, hexToRgba(color, a));
      g.addColorStop(0.6, hexToRgba(color, a * 0.4));
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(px, py, rad, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function fireField(ctx, x, y, w = 360, h = 280, t = 0, opts = {}) {
    const count = opts.count || 42;
    const r = rng(opts.seed || 666);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < count; i++) {
      const u = ((t * (1.1 + r() * 0.9) + r()) % 1);
      const fx = x + (r() - 0.5) * w * (1 - u * 0.55) + Math.sin(t * 7 + i * 2.1) * 18 * u;
      const fy = y - u * h;
      const rad = (24 + r() * 44) * (1 - u * 0.68);
      const g = ctx.createRadialGradient(fx, fy, 0, fx, fy, rad);
      g.addColorStop(0, hexToRgba('#FFFFFF', (1 - u) * 0.85));
      g.addColorStop(0.3, hexToRgba('#FFCC33', (1 - u) * 0.72));
      g.addColorStop(0.7, hexToRgba(opts.color || '#FF4500', (1 - u) * 0.35));
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(fx, fy, rad, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function waterRipple(ctx, cx, cy, t = 0, opts = {}) {
    const rings = opts.rings || 5;
    const maxR = opts.maxRadius || 320;
    const color = opts.color || '#00E5FF';
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < rings; i++) {
      const p = ((t * (opts.speed || 0.75) + i / rings) % 1);
      const r = maxR * ease.outCubic(p);
      const a = (1 - p) * (opts.alpha ?? 0.7);
      ctx.strokeStyle = hexToRgba(color, a);
      ctx.shadowColor = color;
      ctx.shadowBlur = 16;
      ctx.lineWidth = Math.max(1, (1 - p) * 6);
      ctx.beginPath();
      ctx.ellipse(cx, cy, r, r * (opts.aspect ?? 0.42), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function bezierPoint(p0, p1, p2, p3, t) {
    const u = 1 - t;
    return {
      x: u*u*u*p0[0] + 3*u*u*t*p1[0] + 3*u*t*t*p2[0] + t*t*t*p3[0],
      y: u*u*u*p0[1] + 3*u*u*t*p1[1] + 3*u*t*t*p2[1] + t*t*t*p3[1],
    };
  }

  function drawTrail(ctx, pts, opts = {}) {
    if (!pts || pts.length < 2) return;
    const color = opts.color || '#00F5FF';
    const maxW = opts.width || 16;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (let i = 1; i < pts.length; i++) {
      const u = i / (pts.length - 1);
      ctx.strokeStyle = hexToRgba(color, u * (opts.alpha ?? 0.9));
      ctx.shadowColor = color;
      ctx.shadowBlur = maxW * 1.4;
      ctx.lineWidth = Math.max(1, maxW * u);
      ctx.beginPath();
      ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
      ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function card3D(ctx, x, y, w, h, opts = {}) {
    const skewX = opts.skewX ?? 0;
    const skewY = opts.skewY ?? -0.06;
    const accent = opts.accent || '#00F5FF';
    const radius = opts.radius ?? 22;
    ctx.save();
    ctx.translate(x, y);
    ctx.transform(1, skewY, skewX, 1, 0, 0);
    const rr = () => {
      ctx.beginPath();
      ctx.roundRect(-w / 2, -h / 2, w, h, radius);
    };
    ctx.fillStyle = opts.bg || 'rgba(10,14,24,0.82)';
    ctx.shadowColor = accent;
    ctx.shadowBlur = opts.blur ?? 28;
    rr(); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = hexToRgba(accent, 0.72);
    ctx.lineWidth = opts.borderWidth ?? 2.5;
    rr(); ctx.stroke();
    if (typeof opts.draw === 'function') opts.draw(ctx, w, h);
    ctx.restore();
  }

  function filmOverlay(ctx, w, h, t = 0, opts = {}) {
    const grain = opts.grain ?? 0.08;
    const scanlines = opts.scanlines ?? 0.06;
    if (scanlines > 0) {
      ctx.save();
      ctx.fillStyle = 'rgba(0,0,0,' + scanlines.toFixed(3) + ')';
      for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1.5);
      ctx.restore();
    }
    if (grain > 0) {
      const r = rng(900 + Math.floor(t * 30) * 19);
      ctx.save();
      for (let i = 0; i < 420; i++) {
        const gx = r() * w, gy = r() * h;
        ctx.fillStyle = r() > 0.5 ? 'rgba(255,255,255,' + grain + ')' : 'rgba(0,0,0,' + grain + ')';
        ctx.fillRect(gx, gy, 2.5, 2.5);
      }
      ctx.restore();
    }
  }

  window.YTVFX = {
    clamp, lerp, invLerp, ease, spring, kf, rng, noise2D, fbm,
    hexToRgba, lerpColor, project3D, lightningBolt, lensFlare, glowText, kineticText, createEmitter,
    godRays, energyField, drawSpherePoints3D, drawOrbitalRings3D, drawCube3D,
    hudReticle, morphBlob, animatedCounter, glitchSlice, chromaticSplit,
    cameraShake, chromaticAberration, bloomPass, anamorphicFlare, smokePlume, fireField,
    waterRipple, bezierPoint, drawTrail, card3D, filmOverlay,
  };
})();
`;

export const SHADER_TEMPLATES: Record<string, string> = {
  plasma: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = (uv - 0.5) * vec2(u_resolution.x / u_resolution.y, 1.0);
  float v = sin(p.x * 7.0 + u_time * 2.2) + sin(p.y * 6.0 - u_time * 1.8) + sin((p.x + p.y) * 5.0 + u_time * 2.6);
  float r = length(p);
  float glow = smoothstep(0.95, 0.05, r) * (0.5 + 0.5 * sin(v * 2.0));
  vec3 col = mix(u_accent, vec3(1.0), pow(glow, 2.2));
  float alpha = clamp(glow * sin(u_progress * 3.14159) * 1.35, 0.0, 1.0);
  gl_FragColor = vec4(col * alpha, alpha);
}`,
  aurora_sweep: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  float wave = sin(uv.x * 6.283 + u_time * 1.7) * 0.14 + sin(uv.x * 11.0 - u_time * 2.3) * 0.06;
  float band = exp(-pow((uv.y - (0.5 + wave)) * 5.0, 2.0));
  vec3 col = mix(u_accent, vec3(0.4, 1.0, 0.85), uv.x);
  float fade = smoothstep(0.0, 0.15, u_progress) * smoothstep(1.0, 0.85, u_progress);
  float a = clamp(band * 0.85 * fade, 0.0, 1.0);
  gl_FragColor = vec4(col * a, a);
}`,
  portal_ring: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution) / min(u_resolution.x, u_resolution.y);
  float d = length(uv);
  float ang = atan(uv.y, uv.x);
  float targetR = mix(0.05, 0.42, smoothstep(0.0, 0.45, u_progress));
  float wobble = 0.018 * sin(ang * 10.0 - u_time * 8.0) + 0.01 * cos(ang * 17.0 + u_time * 12.0);
  float ring = exp(-pow((d - targetR - wobble) * 28.0, 2.0));
  float halo = exp(-pow((d - targetR) * 8.0, 2.0)) * 0.55;
  vec3 col = mix(u_accent, vec3(1.0), ring * 0.9);
  float fade = smoothstep(0.0, 0.1, u_progress) * smoothstep(1.0, 0.82, u_progress);
  float a = clamp((ring + halo) * fade, 0.0, 1.0);
  gl_FragColor = vec4(col * a, a);
}`,
  neon_grid: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec2 p = vec2((uv.x - 0.5) * 2.0, (0.52 - uv.y));
  if (p.y <= 0.02) { gl_FragColor = vec4(0.0); return; }
  vec2 g = vec2(p.x / p.y, 1.0 / p.y + u_time * 2.4) * 1.4;
  vec2 f = abs(fract(g - 0.5) - 0.5);
  float thick = 0.055 + p.y * 0.04;
  float lx = 1.0 - smoothstep(0.0, thick, f.x);
  float ly = 1.0 - smoothstep(0.0, thick, f.y);
  float line = max(lx, ly);
  float horiz = exp(-p.y * 2.2);
  float fade = smoothstep(0.0, 0.12, u_progress) * smoothstep(1.0, 0.88, u_progress);
  float a = clamp(line * smoothstep(0.02, 0.12, p.y) * horiz * 1.25 * fade, 0.0, 1.0);
  gl_FragColor = vec4(u_accent * a, a);
}`,
  fire_vortex: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
uniform float u_bass;
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.0-2.0*f);return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float s=0.0,a=0.5;for(int i=0;i<5;i++){s+=a*noise(p);p*=2.05;a*=0.5;}return s;}
void main(){
  vec2 uv=(gl_FragCoord.xy-0.5*u_resolution)/min(u_resolution.x,u_resolution.y);
  float r=length(uv), ang=atan(uv.y,uv.x);
  float swirl=ang+3.4/(r+0.25)-u_time*2.6;
  float n=fbm(vec2(cos(swirl)*2.2,sin(swirl)*2.2)+r*4.5-u_time*1.8);
  float ring=exp(-pow((r-0.28-u_bass*0.08)*5.0,2.0));
  float energy=n*ring*2.1;
  vec3 col=mix(vec3(1.0,0.22,0.03),mix(u_accent,vec3(1.0,0.96,0.82),clamp(energy,0.0,1.0)),clamp(energy*0.8,0.0,1.0));
  float fade=smoothstep(0.0,0.12,u_progress)*smoothstep(1.0,0.85,u_progress);
  float a=clamp(energy*fade,0.0,1.0);
  gl_FragColor=vec4(col*a,a);
}`,
  liquid_chrome: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
void main(){
  vec2 uv=gl_FragCoord.xy/u_resolution;
  vec2 p=(uv-0.5)*vec2(u_resolution.x/u_resolution.y,1.0)*3.2;
  for(int i=1;i<5;i++){
    float fi=float(i);
    p.x+=0.45/fi*sin(fi*p.y+u_time*1.4+fi);
    p.y+=0.45/fi*cos(fi*p.x+u_time*1.2+fi*1.7);
  }
  float spec=pow(0.5+0.5*sin(p.x*3.0+p.y*2.5),3.0);
  vec3 col=mix(vec3(0.06,0.09,0.16),u_accent,0.5+0.5*cos(p.x+p.y))+vec3(1.0)*spec*0.9;
  float mask=smoothstep(0.62,0.15,length(uv-0.5));
  float fade=smoothstep(0.0,0.15,u_progress)*smoothstep(1.0,0.85,u_progress);
  float a=clamp((0.35+spec*0.75)*mask*fade,0.0,1.0);
  gl_FragColor=vec4(col*a,a);
}`,
  cyber_tunnel: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
uniform float u_bass;
void main(){
  vec2 uv=(gl_FragCoord.xy-0.5*u_resolution)/min(u_resolution.x,u_resolution.y);
  float r=max(0.02,length(uv));
  float a0=atan(uv.y,uv.x)/3.14159*6.0;
  float z=1.2/r+u_time*3.2;
  float gx=abs(fract(a0)-0.5);
  float gz=abs(fract(z)-0.5);
  float lines=max(1.0-smoothstep(0.0,0.07,gx),1.0-smoothstep(0.0,0.08,gz));
  float depth=smoothstep(0.03,0.48,r);
  vec3 col=mix(u_accent,vec3(1.0),lines*0.5+u_bass*0.3);
  float fade=smoothstep(0.0,0.1,u_progress)*smoothstep(1.0,0.88,u_progress);
  float a=clamp(lines*depth*1.15*fade,0.0,1.0);
  gl_FragColor=vec4(col*a,a);
}`,
  caustic_water: `
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform vec3 u_accent;
void main(){
  vec2 uv=gl_FragCoord.xy/u_resolution;
  vec2 p=uv*5.5;
  float c=0.0;
  for(int i=0;i<4;i++){
    float fi=float(i)+1.0;
    p+=vec2(sin(p.y*fi+u_time*1.3),cos(p.x*fi-u_time*1.1))*0.45;
    c+=1.0/max(0.15,abs(sin(p.x+u_time)+cos(p.y-u_time)));
  }
  float glow=clamp(pow(c*0.08,2.0),0.0,1.0);
  vec3 col=mix(u_accent,vec3(0.9,0.98,1.0),glow);
  float fade=smoothstep(0.0,0.15,u_progress)*smoothstep(1.0,0.85,u_progress);
  float a=clamp(glow*0.92*fade,0.0,1.0);
  gl_FragColor=vec4(col*a,a);
}`,
};
