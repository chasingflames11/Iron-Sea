import * as THREE from '../lib/three.module.js';
const base = new URL('../js/', import.meta.url).href;
const ws = await import(base + 'weaponsys.js');
for (const d of [100, 250, 428, 600, 720]) {
  const from = new THREE.Vector3(0, 3, 0);
  const target = new THREE.Vector3(d, 1.2, 0);
  const v = 219 * 1.05;
  const sol = ws.ballisticAim(from, target, v, 18);
  // simulate
  let p = from.clone(), vel = sol.dir.clone().multiplyScalar(v);
  let minY = 999, atD = null, t = 0;
  for (let i = 0; i < 400; i++) {
    const dt = 0.01; vel.y -= 18 * dt; p.addScaledVector(vel, dt); t += dt;
    if (p.x >= d) { atD = p.clone(); break; }
  }
  console.log(`d=${d} angle=${sol.angle.toFixed(4)} ok=${sol.ok} t_predict=${sol.flightTime.toFixed(2)} t_sim=${t.toFixed(2)} y_at_target_x=${atD ? atD.y.toFixed(2) : 'n/a'} (target 1.2) vel=${vel.toArray().map(x=>x.toFixed(1))}`);
}
