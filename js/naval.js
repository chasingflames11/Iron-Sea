// 海战通用：海面、波浪、天空、爆炸与音效
import * as THREE from '../lib/three.module.js';

// ---------- 波浪（GPU 与 CPU 共用同一套公式） ----------
export const WAVE = { A1: 0.35, k1: 0.16, w1: 1.3, d1x: 1.0, d1z: 0.35, A2: 0.18, k2: 0.32, w2: 1.9, d2x: -0.4, d2z: 0.9, A3: 0.08, k3: 0.6, w3: 2.7, d3x: 0.7, d3z: -0.6 };

export function waveHeight(x, z, t) {
  let y = 0;
  y += WAVE.A1 * Math.sin(WAVE.k1 * (x * WAVE.d1x + z * WAVE.d1z) + WAVE.w1 * t);
  y += WAVE.A2 * Math.sin(WAVE.k2 * (x * WAVE.d2x + z * WAVE.d2z) + WAVE.w2 * t);
  y += WAVE.A3 * Math.sin(WAVE.k3 * (x * WAVE.d3x + z * WAVE.d3z) + WAVE.w3 * t);
  return y;
}

// 着色器直接输出所给颜色（不做线性→sRGB 转换），用 sRGB 分量直写，得到明亮的白天海面/天空
const sc = (hex) => new THREE.Color().setRGB(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);

export function createOcean(scene) {
  const SIZE = 6000, SEG = 180;
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, SEG, SEG);
  geo.rotateX(-Math.PI / 2);
  // 船体舱室遮挡：把各舰「未进水的空气舱格」写入一张占用图集，海面着色器在舱内丢弃片元，
  // 这样低于水面但没进水的舱室不会透出海面（进水的舱格才显示水）
  const OCC_N = 8, ATLAS_W = 2048, ATLAS_H = 1024;
  const atlasData = new Uint8Array(ATLAS_W * ATLAS_H * 4);
  const atlasTex = new THREE.DataTexture(atlasData, ATLAS_W, ATLAS_H, THREE.RGBAFormat, THREE.UnsignedByteType);
  atlasTex.magFilter = THREE.NearestFilter; atlasTex.minFilter = THREE.NearestFilter;
  atlasTex.generateMipmaps = false; atlasTex.needsUpdate = true;
  const occInv = Array.from({ length: OCC_N }, () => new THREE.Matrix4());
  const occOff = Array.from({ length: OCC_N }, () => new THREE.Vector4());
  const occDim = Array.from({ length: OCC_N }, () => new THREE.Vector4());
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uCam: { value: new THREE.Vector3() },
      uSunDir: { value: new THREE.Vector3(0.4, 0.6, 0.3).normalize() },
      uSunColor: { value: sc(0xfff8ea) },
      uDeep: { value: sc(0x2382b4) },
      uShallow: { value: sc(0x5fc0dd) },
      uSky: { value: sc(0xc4e6f7) },
      uFog: { value: sc(0xd9ecf8) },
      uFogDensity: { value: 0.0011 },
      uOcc: { value: atlasTex },
      uOccReady: { value: 0 },
      uOccShipCount: { value: 0 },
      uOccShipInv: { value: occInv },
      uOccShipOff: { value: occOff },
      uOccShipDim: { value: occDim },
      uAtlasSize: { value: new THREE.Vector2(ATLAS_W, ATLAS_H) },
      ...WAVE,
    },
    vertexShader: /* glsl */`
      uniform float uTime, A1, k1, w1, d1x, d1z, A2, k2, w2, d2x, d2z, A3, k3, w3, d3x, d3z;
      varying vec3 vWorld; varying vec3 vNormal; varying float vHeight;
      float h1(vec2 p){ return A1*sin(k1*dot(p, vec2(d1x,d1z)) + w1*uTime) + A2*sin(k2*dot(p, vec2(d2x,d2z)) + w2*uTime) + A3*sin(k3*dot(p, vec2(d3x,d3z)) + w3*uTime); }
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.0);
        float h = h1(wp.xz);
        // 解析法线
        float e = 0.6;
        float hx = h1(wp.xz + vec2(e, 0.0));
        float hz = h1(wp.xz + vec2(0.0, e));
        vec3 n = normalize(vec3(h - hx, e, h - hz));
        wp.y = h;
        vWorld = wp.xyz; vNormal = n; vHeight = h;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */`
      uniform float uTime, uFogDensity;
      uniform vec3 uCam, uSunDir, uSunColor, uDeep, uShallow, uSky, uFog;
      uniform sampler2D uOcc;
      uniform float uOccReady, uOccShipCount;
      uniform mat4 uOccShipInv[8];
      uniform vec4 uOccShipOff[8];
      uniform vec4 uOccShipDim[8];
      uniform vec2 uAtlasSize;
      varying vec3 vWorld; varying vec3 vNormal; varying float vHeight;
      // 程序化细波法线扰动
      vec3 ripple(vec2 p){
        float t = uTime;
        vec2 g = vec2(0.0);
        g += vec2(0.9,0.3) * cos(dot(p, vec2(0.9,0.3))*3.1 + t*3.3) * 0.10;
        g += vec2(-0.4,0.8) * cos(dot(p, vec2(-0.4,0.8))*5.3 - t*4.1) * 0.07;
        g += vec2(0.6,-0.7) * cos(dot(p, vec2(0.6,-0.7))*9.7 + t*5.9) * 0.05;
        g += vec2(0.2,0.9) * cos(dot(p, vec2(0.2,0.9))*17.0 + t*7.3) * 0.03;
        g += vec2(-0.8,-0.1) * cos(dot(p, vec2(-0.8,-0.1))*31.0 - t*9.1) * 0.02;
        return vec3(-g.x, 1.0, -g.y);
      }
      void main(){
        // 船舱遮挡：海面片元落在尚未进水的空气舱格内 → 丢弃，避免干舱里透出海面
        if (uOccReady > 0.5) {
          for (int i = 0; i < 8; i++) {
            if (float(i) >= uOccShipCount) break;
            vec3 lp = (uOccShipInv[i] * vec4(vWorld, 1.0)).xyz;
            vec3 cc = floor(lp + uOccShipOff[i].xyz);
            vec4 dm = uOccShipDim[i];
            if (cc.x >= 0.0 && cc.x < dm.x && cc.y >= 0.0 && cc.y < dm.y && cc.z >= 0.0 && cc.z < dm.z) {
              vec2 uv = (vec2(dm.w + cc.x + cc.z * dm.x, uOccShipOff[i].w + cc.y) + 0.5) / uAtlasSize;
              if (texture2D(uOcc, uv).r > 0.5) discard;
            }
          }
        }
        vec3 n = normalize(vNormal + ripple(vWorld.xz) - vec3(0.0,1.0,0.0));
        vec3 V = normalize(uCam - vWorld);
        float dist = length(uCam - vWorld);
        float atten = exp(-dist * 0.004);
        n = normalize(mix(vec3(0.0,1.0,0.0), n, 0.35 + 0.65*atten));
        vec3 L = normalize(uSunDir);
        float fres = pow(1.0 - max(dot(n, V), 0.0), 4.0);
        vec3 base = mix(uDeep, uShallow, clamp(vHeight * 0.5 + 0.45, 0.0, 1.0));
        vec3 R = reflect(-V, n);
        float spec = pow(max(dot(R, L), 0.0), 180.0) * 2.5;
        float glit = pow(max(dot(R, L), 0.0), 12.0) * 0.25;
        vec3 col = mix(base, uSky, fres * 0.85);
        // 远处水面与天空雾融合
        float fogF = 1.0 - exp(-dist*dist*uFogDensity*uFogDensity);
        vec3 skycol = mix(uSky, uFog, 0.5);
        col = mix(col, skycol, fogF);
        col += uSunColor * (spec + glit) * (1.0 - fogF*0.7);
        // 浪峰泡沫
        float foam = smoothstep(0.42, 0.55, vHeight) * 0.35 * atten;
        col = mix(col, vec3(0.95,0.98,1.0), foam);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  scene.add(mesh);
  return {
    mesh, mat,
    update(camPos, t, ships) {
      mat.uniforms.uTime.value = t;
      mat.uniforms.uCam.value.copy(camPos);
      // 海面跟随相机（按网格对齐，避免水平漂移）
      const step = SIZE / SEG;
      mesh.position.x = Math.round(camPos.x / (step * 4)) * step * 4;
      mesh.position.z = Math.round(camPos.z / (step * 4)) * step * 4;

      // 船舱遮挡图集：把每艘船「未进水的空气舱格」排入图集并上传世界矩阵倒数
      let count = 0, cx = 0, cy = 0, rowH = 0, copied = false;
      if (ships && ships.length) {
        for (const s of ships) {
          if (count >= OCC_N) break;
          const occ = s && s._occ;
          if (!occ || !occ.any || !occ.rows || !s.body) continue;
          const w = occ.Lx * occ.Lz, h = occ.Ly;
          if (w > ATLAS_W || h > ATLAS_H) continue;
          if (cx + w > ATLAS_W) { cx = 0; cy += rowH + 1; rowH = 0; }
          if (cy + h > ATLAS_H) break;
          if (occ.dirty || occ.slotX !== cx || occ.slotY !== cy || occ.slotW !== w) {
            for (let iy = 0; iy < h; iy++) {
              for (let k = 0; k < w; k++) {
                const v = occ.rows[iy * w + k];
                const di = ((cy + iy) * ATLAS_W + (cx + k)) * 4;
                atlasData[di] = v; atlasData[di + 1] = v; atlasData[di + 2] = v; atlasData[di + 3] = 255;
              }
            }
            occ.slotX = cx; occ.slotY = cy; occ.slotW = w; occ.dirty = false; copied = true;
          }
          s.body.updateWorldMatrix(true, false);
          occInv[count].copy(s.body.matrixWorld).invert();
          occOff[count].set(occ.ox, occ.oy, occ.oz, cy);
          occDim[count].set(occ.Lx, occ.Ly, occ.Lz, cx);
          count++;
          cx += w + 1; rowH = Math.max(rowH, h);
        }
      }
      if (copied) atlasTex.needsUpdate = true;
      mat.uniforms.uOccShipCount.value = count;
      mat.uniforms.uOccReady.value = count > 0 ? 1 : 0;
    },
  };
}

export function createSky(scene) {
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(4000, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: {
        top: { value: sc(0x6aaee8) }, horizon: { value: sc(0xe6f4fc) }, bottom: { value: sc(0x8fbddc) },
        sunDir: { value: new THREE.Vector3(0.4, 0.45, 0.3).normalize() }, sunCol: { value: sc(0xfff6dc) },
      },
      vertexShader: `varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position + cameraPosition*0.0, 1.0); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `uniform vec3 top, horizon, bottom, sunDir, sunCol; varying vec3 vDir; void main(){ vec3 d = normalize(vDir); float h = d.y; vec3 c = h > 0.0 ? mix(horizon, top, pow(h, 0.6)) : mix(horizon, bottom, pow(-h, 0.5)); float s = pow(max(dot(d, sunDir), 0.0), 600.0) * 2.0 + pow(max(dot(d, sunDir), 0.0), 24.0) * 0.25; c += sunCol * s; gl_FragColor = vec4(c, 1.0); }`,
    })
  );
  sky.frustumCulled = false;
  scene.add(sky);
  return sky;
}

// ---------- 爆炸与粒子 ----------
export class Effects {
  constructor(scene) {
    this.scene = scene;
    this.pool = [];
    this.active = [];
    this.smokeTex = makeSmokeTexture();
    this.ringTex = makeRingTexture();
    for (let i = 0; i < 900; i++) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.smokeTex, transparent: true, depthWrite: false, blending: THREE.NormalBlending, opacity: 0 }));
      sp.visible = false; scene.add(sp); this.pool.push(sp);
    }
    this.lights = [];
  }

  // 取一个空闲精灵；ring=true 时换成冲击波环贴图
  _take(ring) {
    const sp = this.pool.pop();
    if (!sp) return null;
    const tex = ring ? this.ringTex : this.smokeTex;
    if (sp.material.map !== tex) { sp.material.map = tex; sp.material.needsUpdate = true; }
    sp.visible = true;
    return sp;
  }

  // 通用粒子精灵：s0→s1 尺寸、op0 不透明度、color→color2 变色、dur 寿命、vel/grav/drag 运动
  _emit(o) {
    const sp = this._take(!!o.ring);
    if (!sp) return null;
    sp.position.copy(o.pos);
    sp.material.blending = o.add ? THREE.AdditiveBlending : THREE.NormalBlending;
    sp.material.opacity = o.op0 ?? 0.85;
    sp.material.color.set(o.color ?? 0xffffff);
    const s0 = o.s0 ?? 0.5;
    sp.scale.setScalar(s0);
    const a = {
      sp, life: 0, delay: o.delay || 0, dur: o.dur ?? 0.5, s0, s1: o.s1 ?? s0 * 1.8,
      op0: o.op0 ?? 0.85, opPow: o.opPow ?? 1,
      vel: o.vel ? o.vel.clone() : new THREE.Vector3((Math.random() - 0.5) * 0.8, 1.2 + Math.random(), (Math.random() - 0.5) * 0.8),
      grav: o.grav ?? 0, drag: o.drag ?? 0, ease: o.ease ?? 1,
      c0: o.color != null ? new THREE.Color(o.color) : null,
      c1: o.color2 != null ? new THREE.Color(o.color2) : null,
    };
    if (a.delay > 0) sp.visible = false;
    this.active.push(a);
    return sp;
  }

  // 单团火光（炮口焰 / 尾焰 / 轻量爆点）
  fireball(pos, size = 1, color = 0xff8822) {
    this._emit({ pos, add: true, color, color2: 0x551500, s0: size * 0.55, s1: size * 1.55, dur: 0.3 + size * 0.055, op0: 1, opPow: 1.2, vel: new THREE.Vector3((Math.random() - 0.5) * 0.6, 1.0 + Math.random() * 0.8, (Math.random() - 0.5) * 0.6), drag: 1.0 });
  }

  smoke(pos, size = 1, color = 0x555555, dur = 1.5, vel) {
    this._emit({ pos, color, s0: size * 0.5, s1: size * 2.0, dur, op0: 0.8, vel: vel || new THREE.Vector3((Math.random() - 0.5) * 0.8, 1.2 + Math.random(), (Math.random() - 0.5) * 0.8), drag: 0.55 });
  }

  // 水面落弹水花：冲天白色水柱 + 四散水珠 + 扩散白色浪圈 + 残留泡沫（比旧版明显得多）
  splash(pos, size = 1) {
    const s = Math.max(0.4, size);
    const base = pos.clone(); if (base.y < 0.05) base.y = 0.05;
    // 中心水柱：2~3 根高低错落的白柱
    const cols = s >= 1.4 ? 3 : 2;
    for (let i = 0; i < cols; i++) {
      const spread = i === 0 ? 0 : (i === 1 ? 0.35 : -0.35) * s;
      this._emit({
        pos: base.clone().add(new THREE.Vector3(spread * (Math.random() - 0.5) * 2 + spread, 0.15, (Math.random() - 0.5) * s * 0.5)),
        color: 0xf7fcff, s0: s * (0.42 + i * 0.08), s1: s * (1.1 + Math.random() * 0.45),
        dur: 0.62 + Math.random() * 0.4 + s * 0.06, op0: 0.96, opPow: 0.8,
        vel: new THREE.Vector3((Math.random() - 0.5) * 1.6, (7.5 + Math.random() * 4.5 + s * 2.6) * (i === 0 ? 1 : 0.72), (Math.random() - 0.5) * 1.6),
        grav: 14, drag: 0.55,
      });
    }
    // 溅射水珠：向四周斜上方抛出的细碎白点
    const n = Math.min(22, Math.round(7 + s * 5));
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, r0 = s * (0.15 + Math.random() * 0.55);
      const vy = (5.0 + Math.random() * 5.5) * (0.7 + s * 0.42);
      this._emit({
        pos: base.clone().add(new THREE.Vector3(Math.cos(a) * r0, 0.15, Math.sin(a) * r0)),
        color: 0xeef9ff, s0: s * 0.24, s1: s * (0.55 + Math.random() * 0.45),
        dur: 0.55 + Math.random() * 0.55, op0: 0.92, opPow: 1.05,
        vel: new THREE.Vector3(Math.cos(a) * (2.2 + Math.random() * 3.2) * (0.6 + s * 0.4), vy, Math.sin(a) * (2.2 + Math.random() * 3.2) * (0.6 + s * 0.4)),
        grav: 12.5, drag: 0.5,
      });
    }
    // 水面白色浪圈（两圈：快扩散的亮圈 + 慢扩散的淡圈）
    this._emit({ pos: base.clone().add(new THREE.Vector3(0, 0.12, 0)), ring: true, color: 0xffffff, s0: s * 0.55, s1: s * (3.4 + s * 1.3), dur: 0.72, op0: 0.95, opPow: 1.15, vel: new THREE.Vector3(0, 0, 0), ease: 1 });
    this._emit({ pos: base.clone().add(new THREE.Vector3(0, 0.1, 0)), ring: true, color: 0xdcf2ff, s0: s * 0.4, s1: s * (6.0 + s * 1.8), dur: 1.25, op0: 0.55, opPow: 1.4, vel: new THREE.Vector3(0, 0, 0), ease: 1, delay: 0.06 });
    // 残留翻滚泡沫
    for (let i = 0; i < 2; i++) {
      const a = Math.random() * Math.PI * 2, r0 = s * (0.25 + Math.random() * 0.5);
      this._emit({
        pos: base.clone().add(new THREE.Vector3(Math.cos(a) * r0, 0.2, Math.sin(a) * r0)),
        color: 0xf3fbff, s0: s * 0.55, s1: s * (1.5 + Math.random() * 0.7),
        dur: 1.25 + Math.random() * 0.6, op0: 0.6, opPow: 1.5,
        vel: new THREE.Vector3((Math.random() - 0.5) * 0.7, 0.35 + Math.random() * 0.35, (Math.random() - 0.5) * 0.7), drag: 0.8,
      });
    }
  }

  muzzle(pos, size = 0.4, color = 0xffcc66) {
    this._emit({ pos, add: true, color: 0xfff4d4, color2: color, s0: size * 1.5, s1: size * 3.6, dur: 0.1, op0: 1, vel: new THREE.Vector3(0, 0.3, 0), ease: 1 });
    this._emit({ pos, add: true, color, s0: size * 1.0, s1: size * 4.0, dur: 0.17, op0: 0.85, opPow: 1.4, vel: new THREE.Vector3(0, 0.5, 0), ease: 1 });
  }

  // 完整爆炸：核心闪光 + 多团火球 + 冲击波环 + 破片火花 + 翻滚浓烟（+水面水柱）
  explosion(pos, scale = 1, opts = {}) {
    const s = clamp(scale, 0.5, 6);
    const col = opts.color ?? 0xffa22a;
    const core = opts.core ?? 0xfff6d0;
    const p = pos.clone();
    this._emit({ pos: p, add: true, color: core, s0: s * 1.3, s1: s * 5.2, dur: 0.15, op0: 1, vel: new THREE.Vector3(0, 0.4, 0), ease: 1, opPow: 1 });
    const nf = Math.max(3, Math.min(8, Math.round(3 + s * 1.2)));
    for (let i = 0; i < nf; i++) {
      const off = new THREE.Vector3((Math.random() - 0.5) * s * 1.2, (Math.random() - 0.35) * s * 0.8, (Math.random() - 0.5) * s * 1.2);
      const sz = s * (1.65 + Math.random() * 1.5);
      // 火球用普通混合：白天亮背景下叠加混合会被“洗白”，普通混合才看得出橙红火焰
      this._emit({ pos: p.clone().add(off), color: i === 0 ? 0xffeaa0 : (i % 2 ? 0xffc247 : col), color2: 0x7a1e00, s0: sz * 0.55, s1: sz * 1.35, dur: 0.44 + Math.random() * 0.32 + s * 0.05, op0: 1, opPow: 1.2, vel: new THREE.Vector3((Math.random() - 0.5) * 2.2, 1.6 + Math.random() * 2.4, (Math.random() - 0.5) * 2.2), drag: 0.9 });
    }
    this._emit({ pos: p.clone(), add: true, ring: true, color: 0xffe2b8, s0: s * 0.8, s1: s * 9.0, dur: 0.45, op0: 0.85, opPow: 1.7, vel: new THREE.Vector3(0, 0.3, 0), ease: 1 });
    const ns = Math.max(6, Math.min(22, Math.round(6 + s * 2.6)));
    for (let i = 0; i < ns; i++) {
      const a = Math.random() * Math.PI * 2, e = Math.random() * 1.1, v = (7 + Math.random() * 12) * (0.5 + s * 0.42);
      this._emit({ pos: p.clone().add(new THREE.Vector3((Math.random() - 0.5) * s * 0.8, Math.random() * s * 0.5, (Math.random() - 0.5) * s * 0.8)), add: true, color: 0xffd27a, color2: 0xff5a18, s0: 0.2 + s * 0.26, s1: 0.06 + s * 0.06, dur: 0.55 + Math.random() * 0.55, op0: 1, opPow: 0.7, vel: new THREE.Vector3(Math.cos(a) * Math.cos(e) * v, Math.sin(e) * v + 3.0, Math.sin(a) * Math.cos(e) * v), grav: 16, drag: 0.2, ease: 0 });
    }
    const nm = Math.max(4, Math.min(12, Math.round(4 + s * 1.5)));
    for (let i = 0; i < nm; i++) {
      this._emit({ pos: p.clone().add(new THREE.Vector3((Math.random() - 0.5) * s * 1.8, Math.random() * s * 0.9 + s * 0.35, (Math.random() - 0.5) * s * 1.8)), color: i % 3 === 0 ? 0x232323 : 0x3c3c3c, s0: s * 0.7 + 0.4, s1: s * (2.4 + Math.random() * 1.7), dur: 1.8 + Math.random() * 1.8, op0: 0.72, opPow: 1.2, delay: 0.16 + Math.random() * 0.14, vel: new THREE.Vector3((Math.random() - 0.5) * 1.6, 2.0 + Math.random() * 2.4, (Math.random() - 0.5) * 1.6), drag: 0.5 });
    }
    if (opts.water) this.waterBoom(p, Math.min(4.5, s * 0.85));
  }

  // 水面/水下爆炸：冲天水柱 + 外扩水幔 + 多圈白色泡沫环 + 水雾
  waterBoom(pos, scale = 1) {
    const s = clamp(scale, 0.6, 5.5);
    const base = pos.clone(); if (base.y < 0.1) base.y = 0.1;
    const n = Math.min(24, Math.round(8 + s * 3.4));
    // 中心粗水柱（更高、更粗，3~4 根）
    const nc = Math.min(6, 3 + Math.floor(s * 0.5));
    for (let i = 0; i < nc; i++) {
      this._emit({ pos: base.clone().add(new THREE.Vector3((Math.random() - 0.5) * s * 0.7, 0.3, (Math.random() - 0.5) * s * 0.7)), color: 0xf8fdff, s0: s * 0.85 + 0.5, s1: s * (2.9 + Math.random() * 1.1), dur: 1.25 + Math.random() * 0.55, op0: 1, opPow: 0.72, vel: new THREE.Vector3((Math.random() - 0.5) * 1.4, (17 + Math.random() * 9) * (0.55 + s * 0.26), (Math.random() - 0.5) * 1.4), grav: 13.5, drag: 0.32 });
    }
    // 外扩水幔：一圈斜向外上方喷出的水柱（王冠状）
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.3, r = s * (0.35 + Math.random() * 0.95);
      this._emit({ pos: base.clone().add(new THREE.Vector3(Math.cos(a) * r, 0.2 + Math.random() * 0.5, Math.sin(a) * r)), color: 0xf2fbff, s0: s * 0.55 + 0.32, s1: s * (2.0 + Math.random() * 1.3), dur: 1.05 + Math.random() * 0.75, op0: 0.98, opPow: 0.76, vel: new THREE.Vector3(Math.cos(a) * r * 1.05, (12 + Math.random() * 15) * (0.5 + s * 0.3), Math.sin(a) * r * 1.05), grav: 12.5, drag: 0.42 });
    }
    // 水雾：低矮大团的淡白雾，慢慢散开
    for (let i = 0; i < 4; i++) {
      const a = Math.random() * Math.PI * 2, r = Math.random() * s * 0.9;
      this._emit({ pos: base.clone().add(new THREE.Vector3(Math.cos(a) * r, 1.0 + Math.random() * s * 0.4, Math.sin(a) * r)), color: 0xf6fcff, s0: s * 0.9 + 0.4, s1: s * (3.2 + Math.random() * 1.2), dur: 1.7 + Math.random() * 0.8, op0: 0.62, opPow: 1.5, vel: new THREE.Vector3((Math.random() - 0.5) * 1.6, 2.2 + Math.random() * 2.2, (Math.random() - 0.5) * 1.6), grav: 2.0, drag: 0.7, delay: 0.08 });
    }
    // 多圈扩散的白色泡沫浪环
    this._emit({ pos: base.clone().add(new THREE.Vector3(0, 0.15, 0)), ring: true, color: 0xffffff, s0: s * 0.9, s1: s * 10.5, dur: 0.95, op0: 0.92, opPow: 1.25, vel: new THREE.Vector3(0, 0, 0), ease: 1 });
    this._emit({ pos: base.clone().add(new THREE.Vector3(0, 0.12, 0)), ring: true, color: 0xd8f0ff, s0: s * 0.7, s1: s * 15.5, dur: 1.7, op0: 0.62, opPow: 1.45, vel: new THREE.Vector3(0, 0, 0), ease: 1, delay: 0.12 });
  }

  update(dt) {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const a = this.active[i];
      if (a.delay > 0) { a.delay -= dt; if (a.delay > 0) continue; a.sp.visible = true; }
      a.life += dt;
      const t = a.life / a.dur;
      if (t >= 1) { a.sp.visible = false; this.pool.push(a.sp); this.active.splice(i, 1); continue; }
      if (a.grav) a.vel.y -= a.grav * dt;
      if (a.drag) a.vel.multiplyScalar(Math.max(0, 1 - a.drag * dt));
      a.sp.position.addScaledVector(a.vel, dt);
      const g = a.ease === 1 ? 1 - (1 - t) * (1 - t) : t;
      a.sp.scale.setScalar(a.s0 + (a.s1 - a.s0) * g);
      a.sp.material.opacity = a.op0 * (a.opPow === 1 ? (1 - t) : Math.pow(1 - t, a.opPow));
      if (a.c0) {
        a.sp.material.color.copy(a.c0);
        if (a.c1) a.sp.material.color.lerp(a.c1, t * t); // 颜色后段才变暗，爆炸前期更亮
      }
    }
  }
}

// 冲击波环贴图（中间透明、边缘一圈亮环）
function makeRingTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(64, 64, 26, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,0)');
  g.addColorStop(0.58, 'rgba(255,255,255,0.04)');
  g.addColorStop(0.8, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.9, 'rgba(255,255,255,0.45)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

function makeSmokeTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 2, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.4, 'rgba(255,255,255,0.6)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

// ---------- 音效（WebAudio 合成，无外部素材） ----------
export class Sfx {
  constructor() {
    this.ctx = null; this.enabled = true; this.vol = 0.5; this.lastGun = 0; this.noiseBuf = null; this.listener = null;
  }
  init() {
    if (this.ctx) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain(); this.master.gain.value = this.vol; this.master.connect(this.ctx.destination);
      const len = this.ctx.sampleRate * 1.5;
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.noiseBuf = buf;
    } catch (e) { this.enabled = false; }
  }
  resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); }
  setVol(v) { this.vol = v; if (this.master) this.master.gain.value = v; }
  // 基于位置的衰减
  att(pos) {
    if (!this.listener) return 1;
    const d = pos ? pos.distanceTo(this.listener) : 0;
    return 1 / (1 + d / 60);
  }
  noise(dur, freq, gain, type = 'lowpass', q = 0.7, when = 0, freqEnd) {
    if (!this.ctx || !this.enabled || gain < 0.004) return;
    const t = this.ctx.currentTime + when;
    const src = this.ctx.createBufferSource(); src.buffer = this.noiseBuf;
    const f = this.ctx.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(freq, t); f.Q.value = q;
    if (freqEnd) f.frequency.exponentialRampToValueAtTime(freqEnd, t + dur);
    const g = this.ctx.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    src.connect(f); f.connect(g); g.connect(this.master); src.start(t); src.stop(t + dur + 0.05);
  }
  tone(freq, dur, gain, type = 'sine', when = 0, freqEnd) {
    if (!this.ctx || !this.enabled || gain < 0.004) return;
    const t = this.ctx.currentTime + when;
    const o = this.ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t);
    if (freqEnd) o.frequency.exponentialRampToValueAtTime(freqEnd, t + dur);
    const g = this.ctx.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    o.connect(g); g.connect(this.master); o.start(t); o.stop(t + dur + 0.05);
  }
  gun(pos, size = 1) {
    const a = this.att(pos);
    const now = performance.now(); if (now - this.lastGun < 35) return; this.lastGun = now;
    const g = Math.min(1, 0.55 * size * a);
    this.noise(0.35, 1400 * size, g, 'lowpass', 0.8, 0, 180);
    this.tone(90 * size, 0.25, g * 0.9, 'sine', 0, 40);
  }
  ciws(pos) {
    const a = this.att(pos);
    this.noise(0.06, 2600, 0.25 * a, 'bandpass', 1.5);
  }
  explosion(pos, size = 1) {
    const a = this.att(pos);
    const g = Math.min(1, 0.85 * Math.min(2, 0.5 + size * 0.3) * a);
    this.noise(0.9 + size * 0.15, 500 / Math.max(0.5, size * 0.6), g, 'lowpass', 0.6, 0, 60);
    this.tone(70 / Math.max(0.7, size * 0.6), 0.6, g, 'sine', 0, 28);
  }
  splash(pos, size = 1, gainMul = 1) {
    const a = this.att(pos);
    this.noise(0.55, 2600, 0.5 * gainMul * a, 'highpass', 0.5, 0, 700);
  }
  missile(pos) { const a = this.att(pos); this.noise(1.3, 600, 0.4 * a, 'bandpass', 0.8, 0, 2600); }
  torpedo(pos) { const a = this.att(pos); this.noise(0.7, 300, 0.4 * a, 'lowpass', 1, 0, 1400); }
  hit(pos, size = 1) { const a = this.att(pos); this.noise(0.25, 1800, 0.35 * a * size, 'bandpass', 1.2); this.tone(160, 0.12, 0.25 * a, 'square', 0, 60); }
  click() { this.tone(880, 0.05, 0.12, 'triangle'); }
  warn() { this.tone(520, 0.15, 0.2, 'square'); this.tone(420, 0.15, 0.2, 'square', 0.18); }
  lock() { this.tone(1320, 0.08, 0.15, 'square'); this.tone(1760, 0.12, 0.15, 'square', 0.1); }
}

// 简单距离球体/圆柱命中检测辅助
export function distPointSeg(p, a, b) {
  const ab = b.clone().sub(a); const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / Math.max(1e-6, ab.lengthSq())));
  return p.distanceTo(a.clone().addScaledVector(ab, t));
}

export function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
export function angleLerp(a, b, t) { return a + ((((b - a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI) * t; }
export function angDiff(a, b) { return ((((b - a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI; }
