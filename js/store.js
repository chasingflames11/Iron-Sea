// 本地存档（localStorage）
import { ShipData, fullStats } from './shipdata.js?v=0.1.4';

const K_SAVES = 'ironsea.saves.v1';
const K_CURRENT = 'ironsea.current.v1';
// 存档版本：
// v2 起雷达探测半径量程翻倍（150–900m → 150–1800m），旧存档读取时按比例换算
// v3 起螺旋桨/涡轮机可调朝向，旧存档中它们固定朝船尾 → 转为 dir=2（船尾）
const SAVE_VERSION = 3;

function readJSON(key, def) {
  try { const s = localStorage.getItem(key); return s ? JSON.parse(s) : def; } catch (e) { return def; }
}
function writeJSON(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch (e) { return false; }
}

// 旧存档迁移（每项只迁移一次，迁移后回写版本号）
function migrate(s) {
  if (!s) return false;
  const v = s.version || 1;
  if (v >= SAVE_VERSION) return false;
  if (v < 2) {
    for (const b of s.blocks || []) {
      if (b.type !== 'radar') continue;
      const r = Number(b.params?.range);
      if (!Number.isFinite(r)) continue;
      b.params.range = Math.max(150, Math.min(1800, Math.round(r * 2 / 10) * 10));
    }
  }
  if (v < 3) {
    // 旧版螺旋桨/涡轮机没有朝向（dir 恒为 0，模型与喷流固定朝船尾）；新版朝向 2 = 船尾
    for (const b of s.blocks || []) {
      if (b.type === 'propeller' || b.type === 'turbine') b.dir = 2;
    }
  }
  s.version = SAVE_VERSION;
  return true;
}

export function listSaves() {
  const o = readJSON(K_SAVES, {});
  return Object.keys(o).map(name => {
    const s = o[name];
    let stats = s.stats || null;
    return { name, time: s.time || 0, blocks: s.blocks?.length || 0, stats, meta: s.meta || {} };
  }).sort((a, b) => (b.time || 0) - (a.time || 0));
}

export function saveShip(name, sd) {
  const o = readJSON(K_SAVES, {});
  const st = fullStats(sd);
  o[name] = {
    version: SAVE_VERSION,
    time: Date.now(),
    blocks: sd.blocks,
    nextId: sd.nextId,
    meta: sd.meta || {},
    stats: { weight: st.weight, speed: st.speed, turn: st.turn, draft: st.draft, count: st.count, sunk: !!st.sunk },
  };
  return writeJSON(K_SAVES, o);
}

export function loadSave(name) {
  const o = readJSON(K_SAVES, {});
  const s = o[name];
  if (!s) return null;
  if (migrate(s)) writeJSON(K_SAVES, o);
  const sd = new ShipData();
  for (const b of s.blocks || []) sd.add(b.type, b.x, b.y, b.z, b.params, b.ammo, b.dir || 0);
  sd.meta = { ...(s.meta || {}), name };
  return sd;
}

export function deleteSave(name) {
  const o = readJSON(K_SAVES, {});
  delete o[name];
  return writeJSON(K_SAVES, o);
}

// ---------- 导出 / 导入 ----------
// 浏览器 localStorage 按“页面地址（协议 + 主机 + 端口）”隔离：换一个地址打开页面时旧存档不会出现。
// 导出/导入用于跨打开地址、跨电脑迁移船坞存档，也可以把自己的战舰发给别人导入使用。
export function exportData(names) {
  const o = readJSON(K_SAVES, {});
  const pick = {};
  const list = (names && names.length) ? names : Object.keys(o);
  for (const n of list) if (o[n]) pick[n] = o[n];
  return { app: 'iron-sea-saves', version: SAVE_VERSION, exportedAt: Date.now(), saves: pick };
}

function cleanBlock(b, i) {
  if (!b || typeof b !== 'object' || typeof b.type !== 'string') return null;
  const x = Number(b.x), y = Number(b.y), z = Number(b.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return {
    id: Number.isFinite(Number(b.id)) ? Number(b.id) : (i + 1),
    type: b.type, x, y, z, dir: b.dir | 0,
    params: (b.params && typeof b.params === 'object') ? { ...b.params } : {},
    ammo: (b.ammo && typeof b.ammo === 'object') ? { ...b.ammo } : {},
  };
}

// 解析导入文件（支持“导出全部/单船”文件，也支持裸存档对象或数组）；返回 { 存档名: 存档记录 }
export function parseImport(data) {
  const out = {};
  const put = (name, rec) => {
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.blocks)) return;
    const blocks = rec.blocks.map(cleanBlock).filter(Boolean);
    if (!blocks.length) return;
    let nm = String(name || (rec.meta && rec.meta.name) || '导入战舰').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24) || '导入战舰';
    const base = nm; let k = 2;
    while (out[nm]) nm = `${base}(${k++})`;
    out[nm] = {
      version: rec.version || 1,
      time: rec.time || Date.now(),
      blocks,
      nextId: rec.nextId || (blocks.reduce((m, b) => Math.max(m, b.id), 0) + 1),
      meta: { ...(rec.meta || {}), name: nm },
      stats: rec.stats || null,
    };
  };
  if (Array.isArray(data)) {
    for (const rec of data) put(rec && rec.meta && rec.meta.name, rec);
    return out;
  }
  if (!data || typeof data !== 'object') return out;
  if (data.saves && typeof data.saves === 'object' && !Array.isArray(data.saves)) {
    for (const nm of Object.keys(data.saves)) put(nm, data.saves[nm]);
  } else if (Array.isArray(data.blocks)) {
    put(data.name || (data.meta && data.meta.name), data);
  }
  return out;
}

// 导入到当前浏览器的本地存档：重名且内容不同时自动加后缀，不覆盖原存档；内容完全相同则跳过
export function importSaves(parsed) {
  const o = readJSON(K_SAVES, {});
  const added = [], skipped = [];
  for (const nm0 of Object.keys(parsed || {})) {
    const rec = parsed[nm0];
    if (!rec || !Array.isArray(rec.blocks) || !rec.blocks.length) continue;
    let nm = nm0;
    if (o[nm]) {
      if (JSON.stringify(o[nm].blocks || []) === JSON.stringify(rec.blocks)) { skipped.push(nm); continue; }
      const base = String(nm0).replace(/\(\d+\)$/, '');
      let k = 2;
      while (o[nm]) nm = `${base}(${k++})`;
    }
    if (migrate(rec)) rec.version = SAVE_VERSION;
    const sd = new ShipData();
    for (const b of rec.blocks) sd.add(b.type, b.x, b.y, b.z, b.params, b.ammo, b.dir || 0);
    const st = fullStats(sd);
    const meta = { ...(rec.meta || {}), name: nm };
    const stats = { weight: st.weight, speed: st.speed, turn: st.turn, draft: st.draft, count: st.count, sunk: !!st.sunk };
    o[nm] = {
      version: SAVE_VERSION,
      time: rec.time || Date.now(),
      blocks: rec.blocks,
      nextId: rec.nextId,
      meta,
      stats,
    };
    added.push(nm);
  }
  const ok = writeJSON(K_SAVES, o);
  return { ok, added, skipped };
}

export function setCurrent(sd) {
  return writeJSON(K_CURRENT, { version: SAVE_VERSION, blocks: sd.blocks, meta: sd.meta || {} });
}
export function getCurrent() {
  const s = readJSON(K_CURRENT, null);
  if (!s || !s.blocks) return null;
  if (migrate(s)) writeJSON(K_CURRENT, s);
  const sd = new ShipData();
  for (const b of s.blocks || []) {
    sd.add(b.type, b.x, b.y, b.z, b.params, b.ammo, b.dir || 0);
  }
  sd.meta = s.meta || {};
  return sd;
}
