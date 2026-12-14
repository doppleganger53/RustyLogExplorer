'use strict';

const tap = (x, y) => ['tap', x, y];
const categories = { 8: 'analog', 9: 'switch', 10: 'switch_position', 12: 'function_switch' };
// Pinned 800×480 UI. The source picker remains open on accepting the analog member.
const aileron = [tap(507, 200), tap(394, 303), tap(390, 213), tap(507, 263), tap(391, 313)];
// Scroll to Output1, choose the channel, decline copying the mix name, and return.
const channel = y => [['scroll'], tap(507, 442), tap(393, y), tap(630, 302), tap(32, 32)];

// Save packed source references in two timer settings per slot. The Lua live
// read-back checks the matching firmware's interpretation before serialization.
function timerSources(tool, id, description, sources) {
  const readback = {};
  const assignments = sources.map(([category, member, name, options = 0], index) => {
    const timer = Math.floor(index / 2);
    const field = index % 2 ? 'resetCondition' : 'startCondition';
    const raw = `{category=${category},member=${member},options=${options}}`;
    readback[`timers.${timer}.${field}`] = {
      category: categories[category], member, ...(options ? { options } : {}),
    };
    return `do
  local timer = model.getTimer(${timer})
  timer:${field}(assert(system.getSource(${raw})))
  local source = assert(timer:${field}())
  assert(source:name() == "${name}")
  assert(source:category() == ${category} and source:member() == ${member} and source:options() == ${options})
  print("FX", "${timer}.${field}", source:name(), source:category(), source:member(), source:options())
end`;
  });
  return { id, description, fixture: tool(assignments.join('\n')), reopen: true, readback };
}

function controlCases(tool) {
  return [
    timerSources(tool, 'controls-sticks', 'Save the four stick functions and Pot1/Pot2.', [
      [8, 0, 'Rudder'], [8, 1, 'Elevator'], [8, 2, 'Throttle'], [8, 3, 'Aileron'], [8, 4, 'Pot1'], [8, 5, 'Pot2'],
    ]),
    timerSources(tool, 'controls-analog', 'Save Pot3, two sliders, two extension analog members and inverted Aileron.', [
      [8, 8, 'Pot3'], [8, 9, 'Slider left'], [8, 10, 'Slider right'], [8, 6, 'Ext1'], [8, 7, 'Ext2'], [8, 3, '-Aileron', 1],
    ]),
    timerSources(tool, 'controls-switches', 'Save proportional switches, their inversion, and expansion members.', [
      [9, 0, 'SA'], [9, 0, '-SA', 1], [9, 5, 'SF'], [9, 11, 'SL'], [9, 12, 'SM'], [9, 13, 'SN'],
    ]),
    timerSources(tool, 'controls-positions', 'Save all three SA positions, end of stock positions and unverified positions.', [
      [10, 0, 'SA↑'], [10, 1, 'SA-'], [10, 2, 'SA↓'], [10, 35, 'SL↓'], [10, 16, 'SF-'], [10, 36, 'SM↑'],
    ]),
    timerSources(tool, 'controls-options', 'Save repeated SA, position inversion, unverified option bits and a function switch.', [
      [10, 1, 'SA-'], [10, 1, '!SA-', 1], [10, 0, '╂SA↑', 8], [10, 0, '╂!SA↑', 9], [12, 0, 'FS1'], [10, 2, '!SA↓', 129],
    ]),
    {
      id: 'controls-trace', reopen: true,
      description: 'Assign Aileron to CH1 through an SA middle-enabled Free mix and share Aileron with an always-enabled Free mix to CH2.',
      fixture: { actions: [
        // Add the first Free mix and select Aileron and SA middle.
        tap(706, 391), tap(226, 442), tap(652, 169), tap(400, 270), tap(96, 98), ...aileron,
        tap(507, 142), tap(507, 142), tap(398, 303), tap(388, 263), tap(501, 263), tap(390, 213), tap(35, 32),
        // Append a second Free mix using the same source with its default condition.
        ...channel(213), tap(548, 92), tap(96, 98), tap(390, 264), ...aileron, tap(35, 32), ...channel(263),
      ] },
      readback: {
        'mixes.length': 2,
        'mixes.0.key': 'free',
        'mixes.0.input': { category: 'analog', member: 3 },
        'mixes.0.activeCondition': { category: 'switch_position', member: 1 },
        'mixes.0.channels.0': { index: 1, invert: false },
        'mixes.1.key': 'free',
        'mixes.1.input': { category: 'analog', member: 3 },
        'mixes.1.activeCondition': { category: 'always_on', member: 0 },
        'mixes.1.channels.0': { index: 2, invert: false },
      },
    },
  ];
}

module.exports = { controlCases };
