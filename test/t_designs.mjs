const base = new URL('../js/', import.meta.url).href;
const m = await import(base + 'designs.js');
const sd = await import(base + 'shipdata.js');
for (const t of [1,2,3,4,5]) {
  for (const seed of [t, t * 13 + 5, t + 100]) {
    const ship = m.makeShip(t, seed);
    const st = sd.fullStats(ship);
    const cnt = {};
    for (const b of ship.blocks) { const k = b.type === 'gun' ? `gun${b.params.caliber}` : b.type; cnt[k] = (cnt[k]||0)+1; }
    console.log(`T${t}/${seed} blocks=${st.count} W=${st.weight.toFixed(0)}t ammo=${st.ammoWeight.toFixed(0)} wl=${st.waterlineY.toFixed(2)} H=${st.maxY} sunk=${st.sunk} draft=${st.draft.toFixed(2)} free=${st.freeboard.toFixed(2)} v=${st.speed.toFixed(1)} turn=${st.turnDeg.toFixed(1)}°/s thrust=${st.thrust.toFixed(0)} stab=${st.stability.toFixed(2)}`);
    console.log('   ', Object.entries(cnt).filter(([k,v])=>!['hull','wood','deck','light','armor1','armor2','armor3','glass'].includes(k)).map(([k,v])=>k+'×'+v).join(' '));
  }
}
