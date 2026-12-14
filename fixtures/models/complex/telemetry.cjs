'use strict';

const { tool } = require('../cases.cjs');

const adc3 = [0x0900, 0, 'ADC3'];
const servoVoltage = [0x6803, 1, 'SRV1 volt'];
const adc3Tail = [adc3, servoVoltage];
const sportMatrix = [
  [0x0400, 0, 'Temp1'], [0x0f10, 0, 'Bat1 voltage'], [0x0f10, 1, 'Bat2 voltage'],
  [0x0f10, 2, 'Current'], [0x0410, 0, 'Temp2'], [0x0910, 0, 'ADC4'], [0x0500, 0, 'RPM'],
  [0xf104, 0, 'RxBatt'], [0x0f30, 0, 'Altitude'], [0x0f30, 1, 'VSpeed'], [0x0800, 255, 'GPS'],
  [0x0830, 0, 'GPS speed'], [0x0820, 0, 'GPS alt'], [0x0850, 255, 'GPS clock'],
  [0x1030, 0, 'S.P voltage'], [0x1030, 1, 'S.P current'], [0x1030, 2, 'S.P temp'],
  [0x0a00, 0, 'Air speed'], ...adc3Tail,
];

function sportSettings(entries) {
  const expected = { 'telemetry.sensors.length': entries.length };
  for (const [slot, [appId, subId, name]] of entries.entries()) {
    const root = `telemetry.sensors.${slot}`;
    const key = { type: 'sport', appId, module: 0, band: 1, rx: 0, physId: slot + 3 };
    // GPS and GPS clock omit the saved FF Sub-ID in converted JSON.
    if (subId !== 255) key.subId = subId;
    expected[`${root}.key`] = key;
    expected[`${root}.name`] = name;
    expected[`${root}.sensorLostWarningDelay`] = 10000;
  }
  return expected;
}

function sportCase(id, description, entries, compare = 'default') {
  const luaEntries = entries.map(([appId, subId, name]) => `{${appId},${subId},${JSON.stringify(name)}}`).join(',');
  return {
    id, description, compare, reopen: true,
    fixture: tool(`for slot,entry in ipairs({${luaEntries}}) do
  local row=assert(model.createSensor({type=SENSOR_TYPE_SPORT,module=0,band=1,subId=entry[2],physId=slot+2,appId=entry[1]}))
  assert(row:name()==entry[3] and row:module()==0 and row:band()==1 and row:subId()==entry[2]
    and row:physId()==slot+2 and row:appId()==entry[1])
  print("FX",row:name(),row:module(),row:band(),row:subId(),row:physId(),row:appId())
end`),
    readback: sportSettings(entries),
  };
}

const tap = (x, y) => ['tap', x, y];
const elementMenu = [tap(706, 391), tap(226, 442), ['nextPage'], tap(655, 173),
  tap(400, 270), tap(760, 92), tap(325, 313), ['scroll'], tap(530, 450), tap(760, 95)];
const waitMenu = [...elementMenu, tap(350, 288)];
const addAnother = [tap(35, 32), ['scroll'], tap(530, 450)];
const wait = duration => ({ key: 2, duration });

function audioCase(id, description, actions, elements, { seed = 'default', compare, after = {} } = {}) {
  return {
    id, description, seed, compare: compare ?? 'special-audio-wait', reopen: true,
    fixture: { actions }, readback: {
      'functions.length': 1, 'functions.0.key': 'play_audio', 'functions.0.elements': elements, ...after,
    },
  };
}

const withAdc3 = { seed: 'sport-adc3-tail', compare: 'sport-adc3-tail', after: sportSettings(adc3Tail) };
const telemetryCases = [
  sportCase('sport-adc3-tail', 'Discover ADC3 (0900/0) and an adjacent S.Port servo voltage sensor.', adc3Tail),
  sportCase('sport-suffix-matrix', 'Discover 20 S.Port identities in order, including ADC3 and the verified additional suffixes.', sportMatrix),
  sportCase('sport-suffix-matrix-reverse', 'Discover the same S.Port identities in reverse order.',
    [...sportMatrix].reverse(), 'sport-suffix-matrix'),
  audioCase('special-audio-wait', 'Add Play audio Wait duration at the default 1.0 seconds.',
    waitMenu, [wait(10)], { compare: 'sf-play-audio' }),
  audioCase('special-audio-wait-plus', 'Increase Wait duration by one tenth of a second.',
    [...waitMenu, tap(740, 151), tap(660, 450)], [wait(11)]),
  audioCase('special-audio-wait-min', 'Save the native Wait duration minimum of zero seconds.',
    [...waitMenu, tap(740, 151), tap(760, 445), tap(350, 240)], [wait(0)]),
  audioCase('special-audio-wait-max', 'Save the native Wait duration maximum of 10.0 seconds.',
    [...waitMenu, tap(740, 151), tap(760, 445), tap(350, 290)], [wait(100)]),
  audioCase('special-audio-wait-condition', 'Save the distinct Wait condition element after choosing Play audio.',
    [...elementMenu, tap(350, 337)], [{ key: 3, condition: null }], { compare: 'special-audio-wait' }),
  audioCase('special-audio-wait-value', 'Save Wait duration and an adjacent Play value before ADC3 and servo voltage.',
    [...waitMenu, ...addAnother, tap(760, 95), tap(350, 240)],
    [wait(10), { key: 1, haptic: false, source: null, unit: true }], withAdc3),
  audioCase('special-audio-wait-file', 'Save Wait duration and an adjacent Play file before ADC3 and servo voltage.',
    [...waitMenu, ...addAnother, tap(700, 208)], [wait(10), { key: 0, filename: '', haptic: true }], withAdc3),
];

module.exports = { telemetryCases };
