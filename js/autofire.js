// 玩家武器自动射击（默认开启）
// 规则：
//  - 每件武器默认自动索敌、解算提前量并开火，玩家不必同时操纵多件武器；
//  - 玩家进入某件武器的手动操控（第一人称/战术视图）期间，只有这件武器的自动射击暂停，退出操控后自动恢复；
//  - 玩家可在武器栏单独关闭/开启任意一件武器的自动射击（关闭后只能手动操控射击）。
// 近防炮本身始终自动拦截，但同样可以在武器栏关闭（关闭后不拦截、不耗弹）。
import * as THREE from '../lib/three.module.js';
import { TT, rangeOf, ROCKET_SPEED, TORPEDO_SPEED } from './data.js?v=0.1.3';
import { clamp, angDiff } from './naval.js?v=0.1.3';
import { aimRotaryAt, muzzleSpeedOf, predictAimPoint, launchMissile, rollAimBias, rollTorpLead, torpJitter, updateAAAuto } from './weaponsys.js?v=0.1.3';

const VISUAL_RANGE = 450; // 无雷达时的目视探测距离
const AUTO_SKILL = 3;     // 玩家自动火控的等效技能等级：和同级别 AI 一样有瞄准误差，不会百发百中
const V3 = (x, y, z) => new THREE.Vector3(x, y, z);

function countAlive(ship, type) { let n = 0; for (const b of ship.blocks) if (b.alive && b.type === type) n++; return n; }

// 这件武器此刻是否处于自动射击状态（未被关闭，且没有被玩家手动接管）
// 联机对局禁用自动攻击系统，因此一律返回 false
export function isAutoActive(game, b) {
  if (game && game.netMode) return false;
  if (!b.alive || b.autoOn === false) return false;
  if (game.fp && game.fp.b === b) return false; // 玩家接管中 → 自动暂时退出
  return true;
}

// 每个固定模拟步调用一次（仅玩家舰 / 主机代管的客机舰）
export function updateAutoFire(game, ship, dt, manualId = null) {
  if (!ship.alive || ship.sinking || ship.status !== 'ok') return;
  // 联机对局（PvP）：禁用全部自动进攻（舰炮/火箭/垂发对海/鱼雷/深弹/防空炮对海/舰载机自动任务）；
  // 防御系统保持自动：近防炮在 weaponsys 中自动拦截，SAM 只自动拦截来袭导弹，防空炮只对空/反导
  const pvp = !!game.netMode;
  const detect = Math.max(ship.radarRange, VISUAL_RANGE);

  // 自动索敌：探测范围内最近的一艘仍有战斗力的敌舰
  let target = null, targetDist = Infinity;
  if (!pvp) {
    for (const s of game.ships) {
      if (s === ship || s.team === ship.team) continue;
      if (s.status !== 'ok' || s.sinking) continue;
      const d = Math.hypot(s.x - ship.x, s.z - ship.z);
      if (d > detect || d >= targetDist) continue;
      // 被岛屿山脉挡住视线的目标不可见、不可自动瞄准
      if (game.losBlocked && game.losBlocked(ship.pos, s.pos)) continue;
      target = s; targetDist = d;
    }
  }
  const tv = target ? V3(target.velSX || 0, 0, target.velSZ || 0) : null;
  const boiler = 1 + 0.05 * countAlive(ship, 'boiler');
  const reactor = ship.missileBoost ? ship.missileBoost() : 1;

  for (const b of ship.blocks) {
    if (!b.alive) continue;
    const info = TT[b.type];
    if (!info || info.cat !== 'weapon') continue;
    if (b.type === 'ciws' || b.type === 'radar' || b.type === 'fighter') continue; // 近防炮在 weaponsys 中自动拦截；雷达不参与射击；战斗机由 air.js 控制
    const manual = manualId != null ? manualId === b.id : !!(game.fp && game.fp.b === b);
    let gc = ship.gunControl.get(b.id);
    if (!gc) { gc = { firing: false }; ship.gunControl.set(b.id, gc); }

    if (pvp) {
      // SAM：只做防御性自动拦截（来袭导弹），绝不自动对海攻击
      if (b.type === 'sam') {
        if (b.autoSamT === undefined) b.autoSamT = 0.8 + Math.random() * 1.2;
        b.autoSamT = Math.max(0, b.autoSamT - dt);
        if (b.autoSamT > 0 || b.ammo <= 0) continue;
        let intercept = null;
        if (ship.hasRadar) {
          const rr = Math.min(ship.radarRange, 560);
          const incoming = game.weapons.incomingFor(ship.team, ship.pos, rr).filter(o => o.w.kind === 'missile' && o.w.state !== 'boost' && o.d <= rr);
          if (incoming.length) { incoming.sort((a, c) => a.d - c.d); intercept = incoming[0].w; }
        }
        if (intercept && launchMissile(game, ship, b, intercept, { cruiseAlt: 36 })) {
          b.autoSamT = 2.8 + Math.random() * 1.2;
          game.sfx.missile(ship.pos);
        }
        continue;
      }
      // 防空炮：只自动对空 / 拦截来袭弹药（不自动对海）；玩家手动接管时交给手动
      if (b.type === 'aa') {
        if (!manual) updateAAAuto(game, ship, b, dt, { skill: AUTO_SKILL, shipTarget: null });
        continue;
      }
      // 其余进攻武器：全部禁用自动（手动操控中的武器保持玩家自己的开火状态）
      if (!manual) gc.firing = false;
      continue;
    }

    // 自动已关闭或正被玩家接管：旋转武器停火（被接管时由玩家手动开火，关闭时保持沉默）
    if (b.autoOn === false || manual) {
      if (!manual) gc.firing = false;
      continue;
    }

    if (b.type === 'gun') {
      const range = rangeOf('gun', b.params) * boiler;
      if (!target || targetDist > range || b.ammo <= 0) { gc.firing = false; continue; }
      const sp = muzzleSpeedOf(b) * boiler;
      // 火控误差（与 AI 同一套模型，见 weaponsys.rollAimBias）：提前量偏差 + 方位/俯仰偏差，定期重新装订
      if (!b.autoBias || b.autoBias.t < game.time) b.autoBias = rollAimBias('gun', AUTO_SKILL, game.time);
      const lead = predictAimPoint(ship, b, target, sp);
      lead.x = target.x + (lead.x - target.x) * b.autoBias.lf;
      lead.z = target.z + (lead.z - target.z) * b.autoBias.lf;
      aimRotaryAt(ship, b, lead, sp);
      const c = ship.ctrl(b);
      c.wantYaw += b.autoBias.y;
      c.wantPitch = clamp(c.wantPitch + b.autoBias.p, b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 0.8);
      gc.firing = Math.abs(angDiff(c.yaw, c.wantYaw)) < 0.06 && Math.abs(c.pitch - c.wantPitch) < 0.05;
    } else if (b.type === 'rocket') {
      const range = rangeOf('rocket', b.params) * 0.62;
      if (!target || targetDist > range || b.ammo <= 0) { gc.firing = false; continue; }
      if (!b.autoBias || b.autoBias.t < game.time) b.autoBias = rollAimBias('rocket', AUTO_SKILL, game.time);
      const lead = predictAimPoint(ship, b, target, ROCKET_SPEED);
      aimRotaryAt(ship, b, lead, ROCKET_SPEED);
      const c = ship.ctrl(b);
      c.wantYaw += b.autoBias.y;
      c.wantPitch = clamp(c.wantPitch + b.autoBias.p, b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 0.8);
      gc.firing = Math.abs(angDiff(c.yaw, c.wantYaw)) < 0.1;
    } else if (b.type === 'vls') {
      if (b.autoVlsT === undefined) b.autoVlsT = 1.2 + Math.random() * 2.0;
      b.autoVlsT = Math.max(0, b.autoVlsT - dt);
      if (b.autoVlsT > 0 || b.ammo <= 0) continue;
      const range = rangeOf('vls', b.params) * reactor * 0.95;
      if (!target || targetDist > range) continue;
      if (launchMissile(game, ship, b, target, { cruiseAlt: 14 })) {
        b.autoVlsT = 8.5 + Math.random() * 2.5;
        game.sfx.missile(ship.pos);
      }
    } else if (b.type === 'sam') {
      if (b.autoSamT === undefined) b.autoSamT = 0.8 + Math.random() * 1.2;
      b.autoSamT = Math.max(0, b.autoSamT - dt);
      if (b.autoSamT > 0 || b.ammo <= 0) continue;
      // 优先拦截来袭导弹（需雷达）
      let intercept = null;
      if (ship.hasRadar) {
        const rr = Math.min(ship.radarRange, 560);
        const incoming = game.weapons.incomingFor(ship.team, ship.pos, rr).filter(o => o.w.kind === 'missile' && o.w.state !== 'boost' && o.d <= rr);
        if (incoming.length) { incoming.sort((a, c) => a.d - c.d); intercept = incoming[0].w; }
      }
      if (intercept) {
        if (launchMissile(game, ship, b, intercept, { cruiseAlt: 36 })) {
          b.autoSamT = 2.8 + Math.random() * 1.2;
          game.sfx.missile(ship.pos);
        }
        continue;
      }
      // 没有来袭导弹时，对射程/探测范围内的最近敌舰进行对海打击（间隔更长，省弹用于防空）
      const range = Math.min(rangeOf('sam', b.params) * 0.8, detect);
      if (target && targetDist <= range) {
        if (launchMissile(game, ship, b, target, { cruiseAlt: 16 })) {
          b.autoSamT = 8.5 + Math.random() * 2.5;
          game.sfx.missile(ship.pos);
        }
      }
    } else if (b.type === 'torpedo') {
      if (b.autoTorpT === undefined) b.autoTorpT = 1.0 + Math.random() * 1.5;
      b.autoTorpT = Math.max(0, b.autoTorpT - dt);
      if (b.autoTorpT > 0 || !target || b.ammo <= 0) continue;
      if (targetDist > 420 || targetDist < 20) continue;
      const c = ship.ctrl(b);
      const mz = ship.muzzleWorld(b, c);
      const dirYaw = Math.atan2(-mz.dir.z, mz.dir.x); // 该鱼雷管的固定发射方向
      // 鱼雷射击误差（与 AI 同一套模型）：航速估计偏差 + 出管角度随机抖动
      const lead = V3(target.x, 2, target.z).addScaledVector(tv, targetDist / TORPEDO_SPEED * 0.75 * rollTorpLead(AUTO_SKILL));
      const ab = Math.atan2(-(lead.z - ship.z), lead.x - ship.x);
      const d2 = angDiff(dirYaw, ab);
      if (Math.abs(d2) > 0.42) continue; // 目标不在射界内，等转向
      const dir = mz.dir.clone();
      dir.applyAxisAngle(V3(0, 1, 0), clamp(d2, -0.35, 0.35) + (Math.random() - 0.5) * 2 * torpJitter(AUTO_SKILL)).normalize();
      b.tubeIdx = (b.tubeIdx + 1) % Math.max(1, (b.meta.tubes || []).length);
      game.weapons.spawn(ship, 'torpedo', mz.pos, dir, { range: rangeOf('torpedo', b.params), team: ship.team });
      b.ammo--;
      game.effects.muzzle(mz.pos, 1.5, 0x99ddff);
      game.effects.smoke(mz.pos, 1.9, 0xeeeeee, 1.0);
      game.sfx.torpedo(mz.pos);
      if (ship.isPlayer) game.playerShotsFired?.();
      b.autoTorpT = 7.5 + Math.random() * 2.0;
    } else if (b.type === 'aa') {
      // 防空炮自动火控：优先敌机 → 来袭弹药 → 海面目标；关闭自动或玩家接管时停火
      updateAAAuto(game, ship, b, dt, { skill: AUTO_SKILL, shipTarget: target });
    } else if (b.type === 'depth') {
      if (b.autoDepthT === undefined) b.autoDepthT = 1.0 + Math.random();
      b.autoDepthT = Math.max(0, b.autoDepthT - dt);
      if (b.autoDepthT > 0 || !target || b.ammo <= 0) continue;
      if (targetDist > 95) continue;
      const c = ship.ctrl(b);
      const mz = ship.muzzleWorld(b, c);
      game.weapons.spawn(ship, 'depth', mz.pos, mz.dir, { team: ship.team });
      b.ammo--; b.autoDepthT = 2.6;
      if (ship.isPlayer) game.playerShotsFired?.();
    }
  }
}
