'use strict';

const { main } = require('../../generate.cjs');
const actions = spec => spec.split(' ').map(step => step.includes(',')
  ? ['tap', ...step.split(',').map(Number)]
  : [step]);
const analog = member => ({ category: 'analog', member });
const trim = member => ({ category: 'trim', member });
const fs = member => ({ category: 'function_switch', member });
const always = { category: 'always_on', member: 0 };
const ls1 = { category: 'logic_switch', member: 0 };
const bench = { index: 0, type: 'curve' };
const logic = {
  name: '', key: 'around', negative: false, values: [analog(0), 0],
  activeCondition: always, comment: '', checkInterval: 10,
  confirmOff: false, confirmOn: false, delayOff: 0, delayOn: 0, minDuration: 0, maxDuration: 0,
};
const stock = {
  key: 'throttle', name: 'Throttle', activeCondition: always, channels: [3],
  input: analog(2), inputTrim: trim(-1), lowPositionTrim: 0,
  curve: { defaultCurve: null, multiCurves: [] },
  cut: { activeCondition: null, sticky: true, triggerValue: -85, idleValue: -100 },
  hold: { activeCondition: null, value: -100 },
};
const openThrottle = '706,391 226,442 652,169 400,270 295,180';
const changeInput = '450,142 500,264 500,224 35,32';
const changeTrim = '450,202 350,266';
const changeLowTrim = '455,246';
const openCut = '500,307';
const selectCutFs1 = '500,362 405,302 405,303 35,32';
const changeSticky = '455,420';
const openHold = '500,366';
const selectHoldFs2 = '500,422 405,302 405,303 405,303 350,213 35,32';
const selectDefaultCurve = '500,420 350,286';
const selectRate = '425,467 500,446 350,286 222,448 405,302 405,303 298,264 350,363 35,32';
const addFree = '35,32 547,90 100,100 350,265 450,198 405,303 350,214 500,264 350,214 35,32 scroll 500,442 350,313 35,32';
const rate = { activeCondition: ls1, curve: bench };
const free = {
  key: 'free', name: 'Free mix', activeCondition: always, operation: 0,
  channels: [{ index: 3, invert: false }], input: analog(1),
  actions: [{ key: 'weight', activeCondition: always, weight: { defaultValue: 100, rates: [] } }],
};
const logicReadback = { 'logicSwitches.0': logic, 'curves.0.name': 'Bench curve' };

function capture(id, description, edits, changes, next) {
  const readback = { ...logicReadback, 'mixes.length': next ? 2 : 1 };
  for (const [index, mix] of [ { ...stock, ...changes }, ...(next ? [next] : []) ].entries()) {
    for (const [key, value] of Object.entries(mix)) readback['mixes.' + index + '.' + key] = value;
  }
  return {
    id, description, seed: 'k16-ls-seed', compare: id === 'k16-default' ? 'k16-ls-seed' : 'k16-default',
    fixture: { actions: actions([openThrottle, ...edits].join(' ')) }, readback, reopen: true,
  };
}

main([
  {
    id: 'k16-ls-seed', description: 'Add stock LS1 (rudder ≈ 0%) beside Bench curve.',
    seed: 'curve-custom', compare: 'curve-custom', reopen: true,
    fixture: { actions: actions('706,391 226,442 nextPage 483,170 400,270') },
    readback: { ...logicReadback, 'mixes.length': 0 },
  },
  capture('k16-default', 'Add a stock Throttle mix on CH3.', [], {}),
  capture('k16-input', 'Switch the input from Throttle to Elevator.', [changeInput], { input: analog(1) }),
  capture('k16-trim', 'Set the input trim to Trim Rudder.', [changeTrim], { inputTrim: trim(0) }),
  capture('k16-trim-none', 'Set the input trim to None.', ['450,202 350,162'], { inputTrim: trim(-2) }),
  capture('k16-low-trim', 'Enable low-position trim.', [changeLowTrim], { lowPositionTrim: 1 }),
  capture('k16-cut', 'Set the cut condition to FS1 and turn Sticky off.',
    [openCut, selectCutFs1, changeSticky], { cut: { ...stock.cut, activeCondition: fs(0), sticky: false } }),
  capture('k16-trigger-value', 'Increase the cut trigger value to −83%.',
    [openCut, 'scroll 500,258 655,448 655,448 35,32'], { cut: { ...stock.cut, triggerValue: -83 } }),
  capture('k16-idle-value', 'Increase the cut idle value to −99%.',
    [openCut, 'scroll 500,317 655,448 35,32'], { cut: { ...stock.cut, idleValue: -99 } }),
  capture('k16-hold', 'Set the hold condition to FS2.',
    [openHold, selectHoldFs2], { hold: { ...stock.hold, activeCondition: fs(1) } }),
  capture('k16-hold-value', 'Increase the hold value to −97%.',
    [openHold, 'scroll 500,259 655,448 655,448 655,448 35,32'], { hold: { ...stock.hold, value: -97 } }),
  capture('k16-curve', 'Select Bench curve as the default curve.', [selectDefaultCurve],
    { curve: { defaultCurve: bench, multiCurves: [] } }),
  capture('k16-rate', 'Select Bench curve on LS1 and leave default unset.', [selectRate],
    { curve: { defaultCurve: null, multiCurves: [rate] } }),
  capture('k16-following-free', 'Set throttle input, trim, cut, hold and both curves. Append a Free mix sharing Elevator and CH3.',
    [changeInput, changeTrim, changeLowTrim, openCut, selectCutFs1, changeSticky, openCut,
      openHold, selectHoldFs2, openHold, selectDefaultCurve, selectRate, addFree],
    { input: analog(1), inputTrim: trim(0), lowPositionTrim: 1,
      cut: { ...stock.cut, activeCondition: fs(0), sticky: false },
      hold: { ...stock.hold, activeCondition: fs(1) },
      curve: { defaultCurve: bench, multiCurves: [rate] } }, free),
]);
