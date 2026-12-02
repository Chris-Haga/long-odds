import fs from 'node:fs';
let s = fs.readFileSync('src/data.js', 'utf8');
const FP = {
  rivet_pup: '1', twin_tack: 'I2', burr_grinder: 'I2', sporeling: '1', cling_burr: '1', puffcap: 'I2', spark_mote: '1', glint_moth: '1', tell_bead: '1',
  coil_hound: 'I2', pocket_mortar: 'L3', grease_monk: '1', thornspitter: 'I2', tar_bloom: 'L3', cinder_thistle: '1', sun_lens: 'I2', arc_eel: 'I3', flashbulb: '1',
  rust_hewer: 'I2', picket_rifle: 'I3', rivet_organ: 'L3', thorn_warden: 'L3', smolder_gourd: 'I2', prism_wisp: 'L3', glass_heron: 'I3', seer_lantern: 'I2',
  anvil_saint: 'O', slag_kettle: 'L3', pyre_thistle: 'T', mire_matron: 'S', storm_orrery: 'O', verdict_lens: 'L',
  hailmaker: 'J', rot_monarch: 'T', old_mangrove: 'Z', corona_loom: 'O', quiet_comet: 'I4',
  cathedral_engine: 'X5', plumb_line: 'I4', gnasher_mill: 'O', cinder_regent: 'T', mirefather: 'P5', briar_sovereign: 'Z', null_cantor: 'L', aurora_spindle: 'P5',
  long_shot: 'P5', slow_green: 'X5', ninth_sun: 'X5',
};
let n = 0;
s = s.replace(/\{ id: '([a-z_]+)', name: ('[^']*'|"[^"]*"), rarity:/g, (m, id, name) => {
  if (!FP[id]) throw new Error('no fp ' + id);
  n++;
  return `{ id: '${id}', name: ${name}, footprint: '${FP[id]}', rarity:`;
});
if (n !== 48) throw new Error('count ' + n);
fs.writeFileSync('src/data.js', s);
console.log('units tagged', n);
