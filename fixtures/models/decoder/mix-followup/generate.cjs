'use strict';

const { main } = require('../../generate.cjs');

// X20 Pro AW FCC 1.6.8, stock Mixes editor. Use the same Bench curve after every mix list.
const taps = (...points) => points.map(([x, y]) => ['tap', x, y]);
const add = (x, y) => taps([706, 391], [226, 442], [652, 169], [400, 270], [x, y]);
const thr = add(685, 337);
const test = add(294, 410);
const offset = add(490, 413);
const ail = add(490, 177);
const activate = taps([500, 145], [405, 302], [405, 303], [35, 32]);
const appendKnown = taps([35, 32], [547, 90], [100, 335], [340, 320], [35, 32]);
const selectRates = taps([500, 200], [350, 287], [380, 247], [222, 247], [405, 302],
  [405, 303], [35, 32], [500, 247], [350, 287]);
const selectChannel = [['longPress', 500, 200], ...taps([350, 314], [500, 200], [300, 303], [350, 364],
      [500, 264], [350, 214], [35, 32])];
const ch4 = taps([500, 364], [350, 365], [630, 302]);
const outputCount = n => taps([500, 258], ...Array(n - 1).fill([658, 447]), [630, 302]);
const rangeMin = taps([355, 200], [760, 445], [350, 238]);
const fs1 = { category: 'function_switch', member: 0 };
const bench = { index: 0, type: 'curve' };
const rates = { defaultCurve: bench, multiCurves: [{ activeCondition: fs1, curve: bench }] };
const stock = {
  activeCondition: { category: 'always_on', member: 0 },
  activeFlightModes: Array.from({ length: 20 }, (_, index) => index),
  channels: [null],
};
const weighted = { ...stock, curve: { defaultCurve: null, multiCurves: [] } };
const mix18 = { ...weighted, key: 'ail_to_rud', name: 'Ail => Rud', weights: [20] };
const mix26 = { ...weighted, key: 'rud_to_ail', name: 'Rud => Ail', channels: [null, null], weights: [50, 50] };
const mix29 = { ...weighted, key: 'thr_to_ele', name: 'Thr => Ele', weights: [10] };
const mix31 = {
  ...stock, key: 'test', name: 'Test mix', activeCondition: null, channels: [1, 2, 3, 4],
  slowUp: 10, slowDown: 10, range: { min: 0, max: 0 }, offset: 0, delayUp: 0, delayMid: 0, delayDown: 0,
};
const mix32 = { ...stock, key: 'offset', name: 'Offset', offset: 0, reverse: 0 };

function capture(id, description, actions, mixes, compare = 'curve-custom', seed = 'curve-custom') {
  const readback = { mixes };
  if (seed === 'curve-custom') readback['curves.0.name'] = 'Bench curve';
  else readback['telemetry.sensors.length'] = 4;
  return { id, description, seed, compare, fixture: { actions }, readback, reopen: true };
}

main([
  capture('k29-default', 'Add Thr => Ele.', thr, [mix29]),
  capture('k29-output', 'Assign CH3.', [...thr, ...taps([500, 412], [350, 314], [630, 302])],
    [{ ...mix29, channels: [3] }], 'k29-default'),
  capture('k29-k26-curves', 'Select Bench curve by default and on FS1, then append Rud => Ail.',
    [...thr, ...selectRates, ...appendKnown], [{ ...mix29, curve: rates }, mix26], 'k29-default'),
  capture('k29-k26-activation-weight', 'Set FS1 and −200 weight before Rud => Ail.',
    [...thr, ...activate, ...taps([500, 365], [760, 445], [350, 214], [630, 302]), ...appendKnown],
    [{ ...mix29, activeCondition: fs1, weights: [-200] }, mix26], 'k29-default'),
  capture('k31-default', 'Add Test mix.', test, [mix31]),
  capture('k31-activation', 'Activate Test mix on FS1.', [...test, ...activate],
    [{ ...mix31, activeCondition: fs1 }], 'k31-default'),
  capture('k31-k26-curve', 'Append Rud => Ail after Test mix.', [...test, ...activate, ...appendKnown],
    [{ ...mix31, activeCondition: fs1 }, mix26], 'k31-activation'),
  capture('k31-offset', 'Set Test mix minimum to −100% and offset to −2%.',
    [...test, ...rangeMin, ...taps([500, 260], [500, 445], [500, 445])],
    [{ ...mix31, range: { min: -100, max: 0 }, offset: -2 }], 'k31-default'),
  capture('k31-slow-up', 'Set Test mix slow up to 25.0 seconds.',
    [...test, ...taps([500, 317], [760, 445], [350, 289])], [{ ...mix31, slowUp: 250 }], 'k31-default'),
  capture('k31-range-max', 'Set the Test mix range maximum to +100%.',
    [...test, ...taps([495, 200], [760, 445], [350, 289])],
    [{ ...mix31, range: { min: 0, max: 100 } }], 'k31-default'),
  capture('k31-slow-down', 'Set Test mix slow down to 0.9 seconds.',
    [...test, ...taps([500, 378], [500, 445])], [{ ...mix31, slowDown: 9 }], 'k31-default'),
  capture('k31-delay-up', 'Set Test mix delay up to the native maximum of 5.0 seconds.',
    [...test, ...taps([500, 434], [760, 445], [350, 289])], [{ ...mix31, delayUp: 50 }], 'k31-default'),
  capture('k31-delay-mid', 'Set Test mix delay mid to 0.3 seconds.',
    [...test, ['scroll'], ...taps([500, 270], [653, 445], [653, 445], [653, 445])],
    [{ ...mix31, delayMid: 3 }], 'k31-default'),
  capture('k31-delay-down', 'Set Test mix delay down to 0.4 seconds.',
    [...test, ['scroll'], ...taps([500, 333], [653, 445], [653, 445], [653, 445], [653, 445])],
    [{ ...mix31, delayDown: 4 }], 'k31-default'),
  capture('k32-default', 'Add Offset.', offset, [mix32]),
  capture('k32-channel', 'Use CH2 as the offset value and write to CH4.',
    [...offset, ...selectChannel, ...ch4],
    [{ ...mix32, channels: [4], offset: { category: 'channel', member: 1 } }], 'k32-default'),
  capture('k32-negative-channel', 'Set negative CH2 as Offset, activate on FS1 and reverse CH4.',
    [...offset, ...activate, ...selectChannel, ['longPress', 500, 200],
      ...taps([350, 339], [530, 264], [530, 264], [35, 32], [450, 316]), ...ch4],
    [{ ...mix32, activeCondition: fs1, channels: [4],
      offset: { category: 'channel', member: 1, options: 1 }, reverse: 1 }], 'k32-channel'),
  capture('k32-count8', 'Use eight Offset outputs.', [...offset, ...outputCount(8)],
    [{ ...mix32, channels: Array(8).fill(null) }], 'k32-default'),
  capture('k32-count9', 'Use nine Offset outputs and reverse the eighth and ninth.',
    [...offset, ...outputCount(9), ...Array(6).fill(['scroll']), ...taps([450, 288], [450, 394])],
    [{ ...mix32, channels: Array(9).fill(null), reverse: 384 }], 'k32-count8'),
  capture('k18-default', 'Add Ail => Rud.', ail, [mix18]),
  capture('k18-rates', 'Select Bench curve by default and on FS1 with two Ail => Rud outputs.',
    [...ail, ...activate, ...selectRates, ...taps([500, 355], [658, 447], [630, 302])],
    [{ ...mix18, activeCondition: fs1, channels: [null, null], curve: rates, weights: [20, 20] }], 'k18-default'),
  capture('k32-k18-k26-curves', 'Set FS1, +200 and CH4 reversed on Offset, then FS1, +200 and CH3 on Ail => Rud.',
    [...offset, ...activate, ...taps([500, 200], [760, 445], [350, 264], [630, 301], [450, 316]), ...ch4,
      ...taps([35, 32], [547, 90], [490, 177], [340, 265]), ...activate,
      ...taps([500, 365], [760, 445], [350, 264], [630, 302], [500, 412], [350, 314], [630, 302]), ...appendKnown],
    [{ ...mix32, activeCondition: fs1, channels: [4], offset: 200, reverse: 1 },
      { ...mix18, activeCondition: fs1, channels: [3], weights: [200] }, mix26]),
  capture('k32-k18-telemetry', 'Add Offset and Ail => Rud before four S.Port sensors.',
    [...offset, ...taps([35, 32], [547, 90], [490, 177], [340, 265])],
    [mix32, mix18], 'throttle-before', 'throttle-before'),
]);
