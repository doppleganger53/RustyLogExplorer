'use strict';

const { main } = require('../../generate.cjs');

// Native Mixes menu. Coordinates are taps unless prefixed by L for a long press.
const add = '706,391 226,442 652,169 400,270';
const elevator = add + ' 496,100';
const butterfly = add + ' 100,258';
const eleButterfly = elevator + ' 35,32 547,90 95,258 340,265';
const eleFlaps = elevator + ' 35,32 547,90 495,258 340,265';
const throttle = '500,200 400,304 350,214 495,267 355,264 35,32';
const outputs = '500,460 350,214 630,302 scroll 500,335 350,364 630,302 scroll 500,445 350,264 630,302';
const addFlaps = '35,32 547,90 95,180 340,242';
const channel5 = '500,200 400,304 340,365 495,267 355,364 35,32';
const channel6 = '500,200 400,304 340,365 495,267 scroll 350,214 35,32';
const variable = 'L500,420 350,316 500,420 398,304 scroll 350,214 35,32';
const addFree = '35,32 547,90 95,100 340,242';
const renameSafe = '500,94' + ' 735,403'.repeat(8) + ' 65,404 160,356 81,356 321,356 200,308 735,452';
const curve20 = '500,248 350,287 380,296 222,296 405,302 405,303 35,32 500,297 350,287';
const curve22 = '500,258 350,287 380,306 222,306 405,302 405,303 35,32 500,307 350,287';
const weight20 = '500,412 760,445 350,214 630,302';
const weight22 = '500,420 760,445 350,264 630,302';

const on = { category: 'always_on', member: 0 };
const fs1 = { category: 'function_switch', member: 0 };
const noCurve = { defaultCurve: null, multiCurves: [] };
const bench = { index: 0, type: 'curve' };
const rates = { defaultCurve: bench, multiCurves: [{ activeCondition: fs1, curve: bench }] };
const active = { activeCondition: on };
const simple = { ...active, curve: noCurve };
const normal = { defaultValue: 100, rates: [] };
const ele = { ...simple, key: 'elevators', name: 'Elevators', channels: [2], differential: 0, trim: true, weight: normal };
const flap = { ...simple, key: 'flaps', name: 'Flaps', channels: [5, 6], input: null, weights: [30, 30], slowUp: 0, slowDown: 0 };
const free = { ...active, key: 'free', name: 'safe', channels: [{ index: null, invert: false }], input: null, operation: 0,
  actions: [{ activeCondition: on, key: 'weight', weight: normal }] };
const analog = { category: 'analog', member: 2 };
const ch5 = { category: 'channel', member: 4 };
const ch6 = { category: 'channel', member: 5 };
const var1 = { category: 'var', member: 0 };
const butterflyMix = (extra = {}, n = 3) => ({ ...simple, key: 'butterfly', name: 'Butterfly', input: null, channels: Array(n).fill(null),
  weights: Array(n).fill(10), ...extra });
const flapsToEleMix = (extra = {}, n = 1) => ({ ...simple, key: 'flaps_to_ele', name: 'Flaps => Ele', input: null, channels: [2, ...Array(n - 1).fill(null)],
  weights: Array(n).fill(10), ...extra });

function capture(id, description, steps, mixes, compare, seed = 'curve-custom') {
  const actions = steps.join(' ').split(' ').map(token => token === 'scroll' ? ['scroll'] :
    [token.startsWith('L') ? 'longPress' : 'tap', ...token.replace(/^L/, '').split(',').map(Number)]);
  const readback = { 'mixes.length': mixes.length };
  for (const [i, mix] of mixes.entries()) {
    for (const [key, value] of Object.entries(mix)) readback[`mixes.${i}.${key}`] = value;
  }
  if (seed === 'curve-custom') readback['curves.0.name'] = 'Bench curve';
  else readback['vars.length'] = 1;
  return { id, description, seed, compare: compare || seed, fixture: { actions }, readback, reopen: true };
}
main([
  capture('k20-default', 'Add Butterfly before a named curve.', [butterfly], [butterflyMix()]),
  capture('k20-min', 'Choose minimum Butterfly count.', [butterfly, '500,355 760,445 350,240'], [butterflyMix({}, 1)], 'k20-default'),
  capture('k20-max', 'Choose maximum Butterfly count.', [butterfly, '500,355 760,445 350,290'], [butterflyMix({}, 12)], 'k20-default'),
  capture('k20-input', 'Assign analog member 2 as input.', [butterfly, throttle], [butterflyMix({ input: analog })], 'k20-default'),
  capture('k20-wide', 'Change only first Butterfly weight to -200.', [butterfly, throttle, weight20],
    [butterflyMix({ input: analog, weights: [-200, 10, 10] })], 'k20-input'),
  capture('k20-curves', 'Set default and conditional curves.', [butterfly, curve20], [butterflyMix({ curve: rates })], 'k20-default'),
  capture('k22-elevator', 'Create the required basic Elevators mix.', [elevator], [ele]),
  capture('k22-default', 'Append Flaps => Ele.', [eleFlaps], [ele, flapsToEleMix()], 'k22-elevator'),
  capture('k20-ordered', 'Assign CH1, CH4 and CH2 with analog 2 input.', [butterfly, throttle, outputs],
    [butterflyMix({ input: analog, channels: [1, 4, 2] })], 'k20-input'),
  capture('k20-middle', 'Place Butterfly between Elevators and Flaps.', [eleButterfly, addFlaps],
    [ele, butterflyMix({ channels: [2, null, null] }), flap], 'k22-elevator'),
  capture('k20-middle-input', 'Change only Butterfly input.', [eleButterfly, throttle, addFlaps],
    [ele, butterflyMix({ input: analog, channels: [2, null, null] }), flap], 'k20-middle'),
  capture('k22-curves', 'Select conditional and default curves.', [eleFlaps, curve22], [ele, flapsToEleMix({ curve: rates })], 'k22-default'),
  capture('k22-max', 'Choose maximum Flaps => Ele count.', [eleFlaps, '500,365 760,445 350,290'], [ele, flapsToEleMix({}, 4)], 'k22-default'),
  capture('k22-input', 'Set input to CH5.', [eleFlaps, channel5], [ele, flapsToEleMix({ input: ch5 })], 'k22-default'),
  capture('k22-curve', 'Choose default curve.', [eleFlaps, channel5, '500,259 350,287'],
    [ele, flapsToEleMix({ input: ch5, curve: { defaultCurve: bench, multiCurves: [] }})], 'k22-input'),
  capture('k22-wide', 'Change the weight to +200.', [eleFlaps, channel5, '500,259 350,287', weight22],
    [ele, flapsToEleMix({ input: ch5, curve: { defaultCurve: bench, multiCurves: [] }, weights: [200] })], 'k22-curve'),
  capture('k22-free', 'Append Free with synthetic third character f.', [eleFlaps, channel5, '500,259 350,287', weight22, addFree, renameSafe],
    [ele, flapsToEleMix({ input: ch5, curve: { defaultCurve: bench, multiCurves: [] }, weights: [200] }), free], 'k22-wide'),
  capture('k22-var-input', 'Set input to CH6 before choosing a variable weight.', [eleFlaps, channel6], [ele, flapsToEleMix({ input: ch6 })], null, 'variable'),
  capture('k22-var-weight', 'Choose Var1 as weight, retaining CH6 as input.', [eleFlaps, channel6, variable],
    [ele, flapsToEleMix({ input: ch6, weights: [var1] })], 'k22-var-input', 'variable'),
  capture('k22-var-free', 'Append Free with Var1 weight and CH6 input on preceding record.', [eleFlaps, channel6, variable, addFree, renameSafe],
    [ele, flapsToEleMix({ input: ch6, weights: [var1] }), free], 'k22-var-weight', 'variable'),
]);
