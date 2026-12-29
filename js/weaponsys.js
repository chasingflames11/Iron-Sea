// 武器火控系统（玩家与 AI 共用）
import * as THREE from '../lib/three.module.js';
import { TT, damageOf, rangeOf, fireRate, gunMuzzleSpeed, ROCKET_SPEED, blastOf, specOf } from './data.js?v=0.1.1';
import { waveHeight, clamp, angDiff } from './naval.js?v=0.1.1';

const G = 18;

// 抛射弹道解算（目标在 from 的局部坐标系内，y 向上）
export function ballisticAim(from, target, speed, g = G) {
  const dx = target.x - from.x, dz = target.z - from.z;
  const d = Math.hypot(dx, dz);
  const dy = target.y - from.y;
  let t = d / speed;
  let angle = Math.atan2(dy, d);
  for (let i = 0; i < 5; i++) {
    angle = Math.atan2(dy + 0.5 * g * t * t, d);
    t = d / Math.max(1, Math.cos(angle) * speed);
  }
  const ok = angle <= 1.2 && angle >= -0.3;
  const dir = new THREE.Vector3(Math.cos(angle) * dx / Math.max(0.01, d), Math.sin(angle), Math.cos(angle) * dz / Math.max(0.01, d)).normalize();
  return { dir, flightTime: t, ok, angle };
}

// 把世界坐标目标转换为 ship.body 局部坐标
export function worldToBody(ship, worldPoint) {
  return worldPoint.clone().applyMatrix4(new THREE.Matrix4().copy(ship.body.matrixWorld).invert());
}

// 设置旋转武器瞄准世界坐标中的某点（提前量由 predictAimPoint 算好；弹道平直，不做重力补偿）
export function aimRotaryAt(ship, b, worldPoint, muzzleSpeed) {
  const lp = worldToBody(ship, worldPoint);
  const c = ship.ctrl(b);
  const gx = b.lx + (b.type === 'gun' ? 0.9 : 0), gz = b.lz;
  const gy = b.type === 'aa' ? b.ly + 0.04 : b.ly - b.size[1] / 2 + (b.type === 'gun' ? 0.62 + 0.42 : 0.68 + 0.62);
  const dx = lp.x - gx, dy = lp.y - gy, dz = lp.z - gz;
  const d = Math.hypot(dx, dz);
  c.wantYaw = Math.atan2(-dz, dx);
  c.wantPitch = clamp(Math.atan2(dy, Math.max(0.5, d)), b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 0.8);
}

// 世界系直线瞄准：炮管直接指向目标点（不补偿重力，提前量由调用方加到目标点上），再换算回船体局部系
export function aimRotaryWorld(ship, b, originW, targetW, speed) {
  const wd = new THREE.Vector3().subVectors(targetW, originW);
  if (wd.lengthSq() < 1e-6) return;
  wd.normalize();
  const q = new THREE.Quaternion();
  ship.body.getWorldQuaternion(q); q.invert();
  const dl = wd.applyQuaternion(q).normalize();
  const c = ship.ctrl(b);
  c.wantYaw = Math.atan2(-dl.z, dl.x);
  c.wantPitch = clamp(Math.asin(clamp(dl.y, -1, 1)), b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 0.8);
}

// ===== 火控误差（AI 与玩家自动射击共用；技能 1~5，技能越低误差越大） =====
// 旋转武器（舰炮 / 火箭）一次“诸元装订”的随机偏差：
//   y/p = 炮口方位/俯仰偏差（rad，按角度计 → 距离越远横向散布越大）
//   lf  = 提前量比例（对目标航速/转向估计不准 → 提前量偏大/偏小，目标越快偏差越大）
//   t   = 该次装订的失效时刻；到期后重新随机，所以每次齐射落点都不同
export function rollAimBias(kind, skill, time) {
  if (kind === 'rocket') {
    // 无制导火箭：误差比舰炮略大，一轮齐射不再全部砸在同一点
    const amp = 0.026 - 0.0035 * skill;
    return { t: time + 2.0 + Math.random() * 2.2, y: (Math.random() - 0.5) * 2 * amp, p: (Math.random() - 0.5) * 2 * amp * 0.5, lf: 1 };
  }
  if (kind === 'aa') {
    // 防空炮：近炸引信容错大，方向偏差略小，但仍不是指哪打哪
    const amp = 0.028 - 0.004 * skill;
    return { t: time + 1.4 + Math.random() * 1.8, y: (Math.random() - 0.5) * 2 * amp, p: (Math.random() - 0.5) * 2 * amp * 0.8, lf: 1 };
  }
  const amp = 0.030 - 0.0045 * skill;  // 方位偏差幅度 rad（技能1 ≈ ±1.46°，技能5 ≈ ±0.43°）
  const leadErr = 0.42 - 0.07 * skill; // 提前量比例误差（技能1 ±35%，技能5 ±7%）
  return {
    t: time + 1.8 + Math.random() * 2.4,
    y: (Math.random() - 0.5) * 2 * amp,
    p: (Math.random() - 0.5) * 2 * amp * 0.45,
    lf: 1 + (Math.random() - 0.5) * 2 * leadErr,
  };
}
// 鱼雷：航速估计偏差导致的提前量比例误差（技能1 ±25%，技能5 ±5%）
export function rollTorpLead(skill) {
  return 1 + (Math.random() - 0.5) * 2 * (0.30 - 0.05 * skill);
}
// 鱼雷：出管角度随机抖动幅度 rad（技能1 ±2.5°，技能5 ±0.86°）
export function torpJitter(skill) { return 0.050 - 0.007 * skill; }

// 简单射线-球体/船体 求瞄准点（用于玩家鼠标瞄准）
export function aimPointForWeapon(ship, b, rayOrigin, rayDir, maxRange) {
  // 求射线与海平面 y=0 的交点，再在范围内截断
  let t;
  if (Math.abs(rayDir.y) > 0.02) t = (1.5 - rayOrigin.y) / rayDir.y;
  else t = maxRange;
  t = clamp(t, 2, maxRange);
  return rayOrigin.clone().addScaledVector(rayDir, t);
}

export function muzzleSpeedOf(b) {
  if (b.type === 'gun') return gunMuzzleSpeed(b.params.caliber ?? 127);
  if (b.type === 'rocket') return ROCKET_SPEED;
  if (b.type === 'aa') return (900 + ((b.params.caliber ?? 40) - 30) * 6) * (specOf('aa', b.params)?.speedMul ?? 1);
  return 100;
}

// 每个模拟步：更新 舰炮/火箭炮塔 射击、近防炮自动拦截
export function updateWeaponSystems(game, ship, dt) {
  if (!ship.alive || ship.status === 'dead') return;
  const boilerBonus = 1 + 0.05 * countAlive(ship, 'boiler');
  const reactorBonus = ship.missileBoost ? ship.missileBoost() : 1;
  for (const b of ship.blocks) {
    if (!b.alive) continue;
    b.cd = Math.max(-1, b.cd - dt);
    if (b.type === 'gun') {
      const gc = ship.gunControl.get(b.id);
      const c = ship.ctrl(b);
      if (gc && gc.firing && b.cd <= 0 && b.ammo > 0) {
        const dy = Math.abs(angDiff(c.yaw, c.wantYaw));
        const dp = Math.abs(c.pitch - c.wantPitch);
        if (dy < 0.03 && dp < 0.03) {
          // 开火瞬间把炮管对齐到解算好的射击诸元，保证弹道落点与准星/解算点一致
          c.yaw = c.wantYaw; c.pitch = c.wantPitch;
          if (b.meta.turret) b.meta.turret.rotation.y = c.yaw;
          if (b.meta.pivot) b.meta.pivot.rotation.z = c.pitch;
          const cal = b.params.caliber ?? 127;
          b.cd = 60 / fireRate('gun', b.params);
          const mz = ship.muzzleWorld(b, c);
          const spread = 0.003 + Math.min(0.006, Math.abs(ship.speed) * 0.0005);
          const dir = mz.dir.clone().add(new THREE.Vector3((Math.random() - 0.5) * spread, (Math.random() - 0.5) * spread, (Math.random() - 0.5) * spread)).normalize();
          b.ammo--;
          game.spawnQueue.push({ owner: ship, kind: 'gun', origin: mz.pos, dir, caliber: cal, params: b.params, speedMul: boilerBonus, dmg: damageOf('gun', b.params) });
          game.effects.muzzle(mz.pos, 0.9 + cal / 406 * 1.8);
          game.effects.smoke(mz.pos, 1.2 + cal / 406, 0xcccccc, 1.0, mz.dir.clone().multiplyScalar(5));
          game.sfx.gun(mz.pos, 0.7 + cal / 406 * 0.9);
          if (ship.isPlayer) game.playerShotsFired?.();
          if (b.ammo === 0 && ship.isPlayer) game.toast(`舰炮 ${cal}mm 炮弹耗尽`);
        }
      }
    } else if (b.type === 'aa') {
      // 防空炮：射速快、仰角大、近炸空爆；自动（autofire/AI）与玩家手动都通过 gunControl.firing 触发
      const gc = ship.gunControl.get(b.id);
      const c = ship.ctrl(b);
      if (gc && gc.firing && b.cd <= 0 && b.ammo > 0) {
        const dy = Math.abs(angDiff(c.yaw, c.wantYaw));
        const dp = Math.abs(c.pitch - c.wantPitch);
        if (dy < 0.06 && dp < 0.05) {
          c.yaw = c.wantYaw; c.pitch = c.wantPitch;
          if (b.meta.turret) b.meta.turret.rotation.y = c.yaw;
          if (b.meta.pivot) b.meta.pivot.rotation.z = c.pitch;
          b.cd = 60 / fireRate('aa', b.params);
          const mz = ship.muzzleWorld(b, c);
          const spread = 0.006 + Math.min(0.006, Math.abs(ship.speed) * 0.0004);
          const dir = mz.dir.clone().add(new THREE.Vector3((Math.random() - 0.5) * spread, (Math.random() - 0.5) * spread, (Math.random() - 0.5) * spread)).normalize();
          b.ammo--;
          game.spawnQueue.push({ owner: ship, kind: 'aa', origin: mz.pos, dir, caliber: b.params.caliber ?? 40, params: b.params, srcId: b.id, speedMul: boilerBonus, dmg: damageOf('aa', b.params), blast: blastOf('aa', b.params) });
          game.effects.muzzle(mz.pos, 0.7 + (b.params.caliber ?? 40) / 80, 0xffdd88);
          if (Math.random() < 0.6) game.effects.smoke(mz.pos, 0.8, 0xcfcfcf, 0.55, mz.dir.clone().multiplyScalar(4));
          game.sfx.gun(mz.pos, 0.6);
          if (ship.isPlayer) game.playerShotsFired?.();
          if (b.ammo === 0 && ship.isPlayer) game.toast('防空炮 弹药耗尽');
        }
      }
    } else if (b.type === 'rocket') {
      const gc = ship.gunControl.get(b.id);
      const c = ship.ctrl(b);
      if (gc && gc.firing && b.cd <= 0 && b.ammo > 0) {
        if (Math.abs(angDiff(c.yaw, c.wantYaw)) < 0.05) {
          const n = Math.min(b.params.tubes ?? 4, b.ammo);
          const mz = ship.muzzleWorld(b, c);
          for (let i = 0; i < n; i++) {
            b.ammo--;
            game.spawnQueue.push({ owner: ship, kind: 'rocket', origin: mz.pos.clone(), dir: mz.dir.clone(), dmg: damageOf('rocket', b.params) });
          }
          b.cd = 0.55 * (n / Math.max(1, fireRate('rocket', b.params) / 60));
          game.effects.muzzle(mz.pos, 2.0, 0xffaa33);
          game.effects.smoke(mz.pos, 2.6, 0xbbbbbb, 1.5, mz.dir.clone().multiplyScalar(5));
          game.sfx.gun(mz.pos, 1.6);
          if (ship.isPlayer) { game.playerShotsFired?.(); if (b.ammo === 0) game.toast('火箭炮塔 弹药耗尽'); }
        }
      }
    } else if (b.type === 'ciws') {
      // 近防炮始终自动拦截；若该近防炮的自动射击被关闭（单机），则停止拦截、不消耗弹药；联机防御始终自动
      if (b.autoOn === false && !game.netMode) { b.ciwsBurst = 0; b.ciwsTarget = null; continue; }
      updateCiws(game, ship, b, dt);
    }
  }
}

function countAlive(ship, type) { let n = 0; for (const b of ship.blocks) if (b.alive && b.type === type) n++; return n; }

// 近防炮：自动开机，来袭弹药进入拦截半径即锁定并高射速射击
function updateCiws(game, ship, b, dt) {
  // 拦截圈以本舰船体为准：以近防炮为圆心再外扩半个船长，避免长船另一端被导弹先命中
  const R = (b.params.radar ?? 42) + 4 + Math.max(0, (ship.L || 0) * 0.5);
  if (b.ammo <= 0) { b.ciwsBurst = 0; b.ciwsTarget = null; return; }
  const wp = new THREE.Vector3(b.lx, b.ly, b.lz).applyMatrix4(ship.body.matrixWorld);
  const cands = game.weapons.incomingFor(ship.team, wp, R);
  let best = null, bestD = 1e18;
  for (const o of cands) {
    const w = o.w;
    if (w.kind === 'missile' && w.state === 'boost') continue;
    if (o.d < bestD) { bestD = o.d; best = w; }
  }
  if (!best) { b.ciwsBurst = 0; b.ciwsTarget = null; return; }
  b.ciwsBurst = 1; b.ciwsTarget = best;
  b.ciwsTimer = (b.ciwsTimer ?? 0) - dt;
  const interval = 1 / (fireRate('ciws', b.params) / 60);
  // 拦截弹继承本舰速度，提前量在随舰运动参照系里解算（否则本舰高速行驶时炮弹会系统性打偏）
  const shipVel = new THREE.Vector3(ship.velSX || 0, 0, ship.velSZ || 0);
  let shots = 0, lastDir = null;
  while (b.ciwsTimer <= 0 && b.ammo > 0 && shots < 5) {
    b.ciwsTimer += interval;
    shots++;
    const rel = best.pos.clone().sub(wp);
    const dist = rel.length();
    const t = dist / 340;
    const lead = best.pos.clone().addScaledVector(best.vel, t).addScaledVector(shipVel, -t);
    const dir = lead.sub(wp).normalize();
    const sp = 0.012;
    dir.x += (Math.random() - 0.5) * sp; dir.y += (Math.random() - 0.5) * sp; dir.z += (Math.random() - 0.5) * sp; dir.normalize();
    b.ammo--;
    lastDir = dir;
    game.spawnQueue.push({ owner: ship, kind: 'ciws', origin: wp.clone(), dir, dmg: damageOf('ciws', b.params), carrierVel: shipVel.clone(), params: b.params, srcId: b.id });
  }
  // 每轮点射都喷出明显炮口焰与硝烟（之前只在首发射时闪一下）
  if (shots > 0 && lastDir) {
    const mp = wp.clone().addScaledVector(lastDir, 0.8);
    game.effects.muzzle(mp, 2.0, 0xffcc55);
    game.effects.smoke(mp, 0.85, 0xdedede, 0.5, lastDir.clone().multiplyScalar(7));
    game.sfx.ciws(wp);
  }
  if (b.ammo <= 0 && ship.isPlayer) game.toast('近防炮 弹药耗尽');
}

// 发射一枚导弹类（VLS/SAM）到指定目标（船对象 或 弹药对象）；返回 true 成功
export function launchMissile(game, ship, b, target, opts = {}) {
  if (!b.alive || b.ammo <= 0) return false;
  const c = ship.ctrl(b);
  const mz = ship.muzzleWorld(b, c);
  const reactorBonus = ship.missileBoost ? ship.missileBoost() : 1;
  const type = b.type; // vls | sam
  b.ammo--;
  game.spawnQueue.push({
    owner: ship, team: ship.team, kind: type, origin: mz.pos, dir: mz.dir.clone(),
    target, targetPoint: opts.targetPoint || null,
    speedMul: reactorBonus * (opts.speedMul ?? 1), dmg: opts.dmg ?? damageOf(type, b.params),
    params: b.params, srcId: b.id,
    cruiseAlt: opts.cruiseAlt ?? (type === 'vls' ? 16 : 18),
  });
  game.effects.muzzle(mz.pos, type === 'vls' ? 1.2 : 1.6, 0xffcc66);
  game.effects.smoke(mz.pos, 2.2, 0xdddddd, 1.4);
  game.sfx.gun(mz.pos, 1.2);
  if (ship.isPlayer) { game.playerShotsFired?.(); if (b.ammo === 0) game.toast(`${TT[type].name} 弹药耗尽`); }
  return true;
}

// 目标运动预测：等角速度圆弧外推 + 迭代求提前量点（目标：Warship 或 弹药对象）
export function predictAimPoint(ship, b, target, muzzleSpeed) {
  const isShip = !!target.isWarship;
  const gx = b.lx + (b.type === 'gun' ? 0.9 : 0), gy = b.type === 'aa' ? b.ly + 0.04 : b.ly - b.size[1] / 2 + 0.62 + 0.42, gz = b.lz;
  let t = 0;
  let lead;
  if (isShip) {
    const v = target.speed, w = target.turnRate, h0 = target.heading;
    const x0 = target.x, z0 = target.z;
    const posAt = (tt) => {
      const dh = w * tt;
      if (Math.abs(w) < 0.015) return new THREE.Vector3(x0 + Math.cos(h0) * v * tt, 0, z0 - Math.sin(h0) * v * tt);
      return new THREE.Vector3(x0 + (v / w) * (Math.sin(h0 + dh) - Math.sin(h0)), 0, z0 + (v / w) * (Math.cos(h0 + dh) - Math.cos(h0)));
    };
    lead = posAt(0);
    for (let i = 0; i < 4; i++) {
      lead = posAt(t);
      const lp = worldToBody(ship, lead);
      const d = Math.hypot(lp.x - gx, lp.y - gy, lp.z - gz);
      t = d / Math.max(1, muzzleSpeed);
    }
    lead = posAt(t);
    lead.y = 0.6;
  } else {
    const pos = target.pos;
    const tv = target.vel ? target.vel.clone() : new THREE.Vector3();
    let lp0 = worldToBody(ship, pos);
    t = Math.hypot(lp0.x - gx, lp0.y - gy, lp0.z - gz) / Math.max(1, muzzleSpeed);
    for (let i = 0; i < 3; i++) {
      const lw = pos.clone().addScaledVector(tv, t);
      const lp = worldToBody(ship, lw);
      t = Math.hypot(lp.x - gx, lp.y - gy, lp.z - gz) / Math.max(1, muzzleSpeed);
    }
    lead = pos.clone().addScaledVector(tv, t);
  }
  return lead;
}


// 防空炮自动火控（玩家自动射击与 AI 共用）：优先敌机 → 来袭导弹/炸弹/火箭 → 海面敌舰
export function updateAAAuto(game, ship, b, dt, opts = {}) {
  const skill = opts.skill ?? 3;
  let gc = ship.gunControl.get(b.id);
  if (!gc) { gc = { firing: false }; ship.gunControl.set(b.id, gc); }
  if (!b.alive || b.ammo <= 0) { gc.firing = false; return false; }
  const range = rangeOf('aa', b.params) * 0.92;
  const sp = muzzleSpeedOf(b) * (1 + 0.05 * countAlive(ship, 'boiler'));
  const mw = new THREE.Vector3(b.lx, b.ly + 0.04, b.lz).applyMatrix4(ship.body.matrixWorld);
  const c = ship.ctrl(b);
  let lead = null;
  // 1) 敌方战机（迭代提前量）
  const air = game.air;
  let best = null, bd = range;
  let onShip = false;
  if (air) for (const f of air.list) {
    if (f.dead || f.team === ship.team || !f.airborne) continue;
    const d = f.pos.distanceTo(mw);
    if (d < bd) { bd = d; best = f; }
  }
  if (best) {
    let t = bd / sp;
    for (let i = 0; i < 3; i++) { const p = best.pos.clone().addScaledVector(best.vel, t); t = p.distanceTo(mw) / sp; }
    lead = best.pos.clone().addScaledVector(best.vel, t);
  }
  // 2) 来袭导弹 / 火箭 / 航弹
  if (!lead) {
    const inc = game.weapons.incomingFor(ship.team, mw, Math.min(range, 520)).filter(o => o.w.kind !== 'fighter' && o.w.kind !== 'shell');
    if (inc.length) {
      inc.sort((a, b2) => a.d - b2.d);
      const w = inc[0].w, t = inc[0].d / sp;
      lead = w.pos.clone().addScaledVector(w.vel || new THREE.Vector3(), t);
    }
  }
  // 3) 对海（只在近距离自卫时开火：防空炮没有反舰火控，远距离不浪费弹药打船）
  if (!lead && opts.shipTarget) {
    const st = opts.shipTarget;
    if (st.status === 'ok' && !st.sinking) {
      const d = Math.hypot(st.x - ship.x, st.z - ship.z);
      if (d <= Math.min(300, range * 0.42)) { lead = predictAimPoint(ship, b, st, sp); lead.y = 1.0; onShip = true; }
    }
  }
  if (!lead) { gc.firing = false; return false; }
  if (!b.autoBias || b.autoBias.t < game.time) b.autoBias = rollAimBias('aa', skill, game.time);
  aimRotaryAt(ship, b, lead, sp);
  // 对海射击没有高射指挥仪解算：额外加一层更大的装订误差（对空不受影响）
  let surfY = 0, surfP = 0;
  if (onShip) {
    if (!b.aaSurfBias || b.aaSurfBias.t < game.time) b.aaSurfBias = { t: game.time + 1.4 + Math.random() * 1.4, y: (Math.random() - 0.5) * 0.06, p: (Math.random() - 0.5) * 0.035 };
    surfY = b.aaSurfBias.y; surfP = b.aaSurfBias.p;
  }
  c.wantYaw += b.autoBias.y + surfY;
  c.wantPitch = clamp(c.wantPitch + b.autoBias.p + surfP, b.meta.elevRange?.[0] ?? -0.15, b.meta.elevRange?.[1] ?? 1.5);
  gc.firing = Math.abs(angDiff(c.yaw, c.wantYaw)) < 0.09 && Math.abs(c.pitch - c.wantPitch) < 0.08;
  return gc.firing;
}
