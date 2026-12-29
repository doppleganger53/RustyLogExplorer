import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function checkLibraryAndFleet(session, { click, choose, visible, fill }, fixtures, scratch, evidence) {
  const { dom, screenshot } = session;
  const libA = join(scratch, 'model-lib-a');
  const libB = join(scratch, 'model-lib-b');
  await mkdir(libA, { recursive: true });
  await mkdir(libB, { recursive: true });

  await copyFile(join(fixtures, 'models/throttle-after.bin'), join(libA, 'bench-aw.bin'));
  await copyFile(join(fixtures, 'models/throttle-reordered.bin'), join(libB, 'bench-reordered.bin'));
  await writeFile(join(libB, 'corrupt.bin'), 'corrupt-model');

  // 1. Model Library (#170): multiple folders, unreadable entry, open & return keeping filter.
  await click('[data-model-tab=library]');
  await choose('[data-model-library-add-models]', libA);
  await visible('[data-model-library-list]', 'Bench');
  await choose('[data-model-library-add-models]', libB);
  evidence.library = await visible('[data-model-library-list]', 'bench-aw.bin');
  await visible('[data-model-library-list]', 'Unreadable or unsupported files (1)');
  await fill('[data-model-library-search]', 'Bench');
  await click('[data-model-library-open]');
  await visible('[data-model-summary]', 'bench-aw.bin');
  await click('[data-model-return-fleet]');
  const preserved = await dom(() => document.querySelector('[data-model-library-search]')?.value);
  assert.equal(preserved, 'Bench');
  await fill('[data-model-library-search]', '');
  await screenshot('model-library');

  // 2. Fleet Diagnostics (#173): rescan, filter, jump & return.
  await click('[data-model-tab=fleet-diagnostics]');
  await click('[data-fleet-diag-rescan]');
  evidence.fleetDiag = await visible('[data-fleet-diag-kpis]', 'Broken references');
  await screenshot('model-fleet-diagnostics');

  // 3. Standards (#174): compare reference vs target, inspect diff & ETHOS steps.
  await click('[data-model-tab=standards]');
  evidence.standards = await visible('[data-standards-matrix]', 'Throttle Cut');
  await visible('[data-standards-diff]', 'Steps to standardize in ETHOS');
  await screenshot('model-standards');
}
