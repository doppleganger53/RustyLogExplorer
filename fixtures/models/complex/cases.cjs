'use strict';

// Native Mixes menus on the pinned X20 Pro AW FCC ETHOS 1.6.8 runtime.
const taps = (...points) => points.map(([x, y]) => ['tap', x, y]);
const addMix = taps([706, 391], [226, 442], [652, 169], [400, 270]);
const addCamber = [...addMix, ...taps([300, 255])];
const addRudToAil = [...addMix, ...taps([100, 335])];
const appendRudToAil = taps([35, 32], [547, 90], [100, 335], [340, 265]);
const alwaysOn = { category: 'always_on', member: 0 };
const fs1 = { category: 'function_switch', member: 0 };
const benchCurve = { index: 0, type: 'curve' };
const noCurve = { defaultCurve: null, multiCurves: [] };

function camber(count = 3, overrides = {}) {
  return {
    key: 'camber', name: 'Camber', activeCondition: alwaysOn, curve: noCurve, input: null,
    channels: Array(count).fill(null), weights: Array(count).fill(10), ...overrides,
  };
}

function rudToAil(count = 2, overrides = {}) {
  return {
    key: 'rud_to_ail', name: 'Rud => Ail', activeCondition: alwaysOn, curve: noCurve,
    channels: Array(count).fill(null), weights: Array(count).fill(50), ...overrides,
  };
}

function mixCase(id, description, actions, mixes, { seed = 'default', compare = seed, after = {} } = {}) {
  const readback = { 'mixes.length': mixes.length, ...after };
  for (const [slot, mix] of mixes.entries()) {
    for (const [field, value] of Object.entries(mix)) readback[`mixes.${slot}.${field}`] = value;
  }
  return { id, description, seed, compare, fixture: { actions }, readback, reopen: true };
}

const camberSettings = taps(
  [500, 200], [400, 304], [400, 215], [35, 32], // Select the first analog input.
  [500, 248], [350, 287], // Select Bench curve.
  [500, 460], [350, 364], // Assign CH4.
  [630, 302], [500, 330], [760, 445], [350, 214], // Set first weight to -200.
);
const rudToAilSettings = taps(
  [500, 95], [42, 305], [736, 451], // Append Q to the name.
  [500, 145], [405, 302], [405, 303], [35, 32], // Select FS1.
  [500, 412], [350, 314], [630, 302], // Assign CH3.
);

const mixCases = [
  mixCase('mix-camber', 'Add the stock Camber mix.', addCamber, [camber()]),
  mixCase('mix-camber-min', 'Set Camber to its native minimum of one output.',
    [...addCamber, ...taps([500, 355], [760, 445], [350, 240])], [camber(1)], { compare: 'mix-camber' }),
  mixCase('mix-camber-max', 'Set Camber to its native maximum of 12 outputs.',
    [...addCamber, ...taps([500, 355], [760, 445], [350, 290])], [camber(12)], { compare: 'mix-camber' }),
  mixCase('mix-rud-to-ail', 'Add the stock Rud => Ail mix.', addRudToAil, [rudToAil()]),
  mixCase('mix-rud-to-ail-min', 'Set Rud => Ail to its native minimum of one output.',
    [...addRudToAil, ...taps([500, 307], [760, 445], [350, 240])], [rudToAil(1)], { compare: 'mix-rud-to-ail' }),
  mixCase('mix-rud-to-ail-max', 'Set Rud => Ail to its native maximum of four outputs.',
    [...addRudToAil, ...taps([500, 307], [760, 445], [350, 290])], [rudToAil(4)], { compare: 'mix-rud-to-ail' }),
  mixCase('mix-rud-to-ail-max-weight', 'Set the first Rud => Ail weight to +200.',
    [...addRudToAil, ...taps([500, 365], [760, 445], [350, 264])],
    [rudToAil(2, { weights: [200, 50] })], { compare: 'mix-rud-to-ail' }),
  mixCase('mix-rud-to-ail-curve-rates', 'Select Bench curve as the default and on the FS1 conditional row.',
    [...addRudToAil, ...taps([500, 200], [350, 287], [380, 247], [222, 247],
      [405, 302], [405, 303], [35, 32], [500, 247], [350, 287])],
    [rudToAil(2, { curve: { defaultCurve: benchCurve, multiCurves: [{ activeCondition: fs1, curve: benchCurve }] } })],
    { seed: 'curve-custom', after: { 'curves.0.name': 'Bench curve' } }),
  mixCase('mix-camber-rud-to-ail-settings', 'Save both mixes with assigned destinations, Camber input, weight and curve, and Rud => Ail name and activation.',
    [...addCamber, ...camberSettings, ...appendRudToAil, ...rudToAilSettings],
    [camber(3, {
      channels: [4, null, null], weights: [-200, 10, 10], input: { category: 'analog', member: 0 },
      curve: { ...noCurve, defaultCurve: benchCurve },
    }), rudToAil(2, { name: 'Rud => AilQ', channels: [3, null], activeCondition: fs1 })],
    { seed: 'curve-custom', after: { 'curves.0.name': 'Bench curve' } }),
  mixCase('mix-camber-rud-to-ail-telemetry', 'Add both stock mixes to the four-sensor S.Port model.',
    [...addCamber, ...appendRudToAil], [camber(), rudToAil()], {
      seed: 'throttle-before', after: {
        'telemetry.sensors.length': 4,
        'telemetry.sensors.0.key.appId': 0x6803,
        'telemetry.sensors.0.name': 'Throttle amps',
        'telemetry.sensors.3.key.subId': 4,
        'telemetry.sensors.3.name': 'Throttle pos',
      },
    }),
];

module.exports = { mixCases };
