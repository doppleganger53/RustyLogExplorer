'use strict';

const { main } = require('../../generate.cjs');

// Native Mixes menu, X20 Pro AW FCC 1.6.8. Compare each edit with the same stock mix.
const taps = (...points) => points.map(([x, y]) => ['tap', x, y]);
const add = taps([706, 391], [226, 442], [652, 169], [400, 270]);
const ele = [...add, ...taps([685, 258])];
const rud = [...add, ...taps([285, 337])];
const activate = taps([500, 145], [405, 302], [405, 303], [35, 32]);
const input = taps([500, 200], [500, 224], [350, 164], [35, 32]);
const ch4 = taps([500, 460], [350, 364]);
const ch3 = taps([500, 412], [350, 314], [630, 302]);
const negative = taps([630, 302], [500, 330], [760, 445], [350, 214]);
const appendRud = taps([35, 32], [547, 90], [285, 337], [340, 265]);
const appendKnown = taps([35, 32], [547, 90], [100, 335], [340, 320], [35, 32]);

const fs1 = { category: 'function_switch', member: 0 };
const analog = member => ({ category: 'analog', member });
const bench = { index: 0, type: 'curve' };
const rates = { defaultCurve: bench, multiCurves: [{ activeCondition: fs1, curve: bench }] };
const stock = {
  activeCondition: { category: 'always_on', member: 0 },
  curve: { defaultCurve: null, multiCurves: [] },
};
const outputs = count => ({ channels: Array(count).fill(null), weights: Array(count).fill(10) });
const mix23 = { ...stock, key: 'ele_to_camber', name: 'Ele => Camber', input: analog(1), ...outputs(2) };
const mix27 = { ...stock, key: 'rud_to_ele', name: 'Rud => Ele', ...outputs(1) };
const mix26 = { ...stock, key: 'rud_to_ail', name: 'Rud => Ail', channels: [null, null], weights: [50, 50] };

function capture(id, description, actions, mixes, compare, seed = 'curve-custom') {
  const readback = { 'mixes.length': mixes.length };
  for (const [i, mix] of mixes.entries()) {
    for (const [key, value] of Object.entries(mix)) readback[`mixes.${i}.${key}`] = value;
  }
  if (seed === 'curve-custom') readback['curves.0.name'] = 'Bench curve';
  else readback['telemetry.sensors.length'] = 4;
  return { id, description, seed, compare: compare || seed, fixture: { actions }, readback, reopen: true };
}

main([
  capture('k23-default', 'Add Ele => Camber.', ele, [mix23]),
  capture('k23-input', 'Change the explicit input from analog 1 to analog 0.',
    [...ele, ...input], [{ ...mix23, input: analog(0) }], 'k23-default'),
  capture('k23-activation', 'Activate Ele => Camber with FS1.',
    [...ele, ...activate], [{ ...mix23, activeCondition: fs1 }], 'k23-default'),
  capture('k23-output-order', 'Assign CH4 then CH2.',
    [...ele, ...ch4, ...taps([630, 302]), ['scroll'], ...taps([500, 442], [350, 264])],
    [{ ...mix23, channels: [4, 2] }], 'k23-default'),
  capture('k23-curves', 'Select Bench curve by default and on FS1.',
    [...ele, ...taps([500, 248], [350, 287], [380, 296], [222, 296], [405, 302], [405, 303],
      [35, 32], [500, 297], [350, 287])], [{ ...mix23, curve: rates }], 'k23-default'),
  capture('k23-min', 'Reduce Ele => Camber to one output.',
    [...ele, ...taps([500, 355], [760, 445], [350, 240])], [{ ...mix23, ...outputs(1) }], 'k23-default'),
  capture('k23-max', 'Increase Ele => Camber to eight outputs.',
    [...ele, ...taps([500, 355], [760, 445], [350, 290])], [{ ...mix23, ...outputs(8) }], 'k23-default'),
  capture('k27-default', 'Add Rud => Ele.', rud, [mix27]),
  capture('k27-activation', 'Activate Rud => Ele with FS1.',
    [...rud, ...activate], [{ ...mix27, activeCondition: fs1 }], 'k27-default'),
  capture('k27-output', 'Assign CH3.',
    [...rud, ...ch3], [{ ...mix27, channels: [3] }], 'k27-default'),
  capture('k27-weight', 'Set the Rud => Ele weight to +200.',
    [...rud, ...taps([500, 365], [760, 445], [350, 264])], [{ ...mix27, weights: [200] }], 'k27-default'),
  capture('k27-curves', 'Select Bench curve by default and on FS1.',
    [...rud, ...taps([500, 200], [350, 287], [380, 247], [222, 247], [405, 302], [405, 303],
      [35, 32], [500, 247], [350, 287])], [{ ...mix27, curve: rates }], 'k27-default'),
  capture('k27-max', 'Increase Rud => Ele to four outputs.',
    [...rud, ...taps([500, 307], [760, 445], [350, 290])], [{ ...mix27, ...outputs(4) }], 'k27-default'),
  capture('k23-k27-k26-curves', 'Assign FS1 and outputs, change Ele input and weight, then append Rud => Ail.',
    [...ele, ...activate, ...input, ...ch4, ...negative, ...appendRud, ...activate, ...ch3, ...appendKnown],
    [{ ...mix23, activeCondition: fs1, input: analog(0), channels: [4, null], weights: [-200, 10] },
      { ...mix27, activeCondition: fs1, channels: [3] }, mix26]),
  capture('k23-k27-telemetry', 'Add both stock mixes before four S.Port sensors.',
    [...ele, ...appendRud], [mix23, mix27], undefined, 'throttle-before'),
]);
