import assert from 'node:assert/strict';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

export async function readVisibleSitePicker({ browser, input, evidence }) {
  const sitePicker = '[data-site-select]';
  const jump = '[data-site-recording-site]';
  const mainModel = 'Aether Glider';
  const mainFile = 'flight-2026-11-05.log';
  const remoteModel = 'Opposite Field';
  const remoteFile = 'flight-2026-04-05.csv';
  const read = () => browser.dom((pickerSelector, jumpSelector) => {
    const picker = document.querySelector(pickerSelector);
    const button = document.querySelector(jumpSelector);
    if (!picker?.getClientRects().length || !button) return null;
    return {
      options: [...picker.options].map(({ value, text }) => ({ value, text })),
      selected: picker.value,
      siteName: document.querySelector('[data-site-name]').value,
      through: document.querySelector('[data-site-to]').value,
      ready: document.querySelector('[data-site-refresh]').textContent === 'Refresh site index',
      jump: { shown: !button.hidden, enabled: !button.disabled },
    };
  }, sitePicker, jump);

  const waitForPicker = (description, predicate) => waitFor(async () => {
    const state = await read();
    return state?.ready && predicate(state) && state;
  }, description);

  async function openLibrary(root) {
    await browser.button('Library');
    await browser.pick('Open library', root);
    // Reopening the same folder leaves its previous path and count visible during the scan.
    await waitFor(() => browser.dom(path => !document.querySelector('[data-library-pick]').disabled
      && document.querySelector('[data-library-path]').textContent === path
      && /\d+ logs? ·/.test(document.querySelector('[data-library-status]').textContent), root),
    'selected library ready');
  }

  async function waitForRecording(file) {
    await waitFor(() => browser.dom(name => !document.querySelector('[data-telemetry]').hidden
      && document.querySelector('[data-file-title]').textContent === name, file), file + ' open as the primary recording');
  }

  await openLibrary(input.root);
  await browser.button('Site maps');
  const initial = await waitForPicker('both site options after library scan', state => state.options.length === 2);
  const customName = input.manifest.site.updatedName;
  const named = initial.options.find(({ text }) => text === customName + ' — 11 recordings · latest 2026-11-05');
  const unnamed = initial.options.find(({ value, text }) => text === 'Flying site ' + value + ' — 2 recordings · latest 2026-04-05');
  assert(named, 'Custom name is preserved with the updated recording count and latest date');
  assert(unnamed, 'The unnamed site can be identified by recording count and date');
  assert.equal(initial.jump.shown, false, 'No site jump before a primary recording is open');
  evidence.options = initial.options;

  await browser.select(sitePicker, unnamed.value);
  await browser.button('Library');
  await browser.button(mainModel);
  await browser.button('Open recording ' + mainFile, '[data-library-open]');
  await waitForRecording(mainFile);
  await browser.button('Site maps');
  const fromLibrary = await waitForPicker('jump available after opening an indexed library recording',
    ({ jump }) => jump.shown && jump.enabled);
  assert.equal(fromLibrary.selected, unnamed.value, 'Opening a recording preserves the current picker selection');
  await browser.screenshot('site-picker-jump-available');
  await browser.click(jump);
  evidence.libraryJump = await waitForPicker('jump selects the library recording site',
    ({ selected }) => selected === named.value);
  assert.equal(evidence.libraryJump.siteName, customName);
  assert.equal(evidence.libraryJump.through, '2026-11-05');
  assert.deepEqual(evidence.libraryJump.jump, { shown: true, enabled: false });

  await browser.pick('Open log', join(input.root, remoteModel, remoteFile));
  await waitForRecording(remoteFile);
  await browser.button('Site maps');
  const fromFile = await waitForPicker('jump available after opening the other site recording in the native file picker',
    ({ jump }) => jump.shown && jump.enabled);
  assert.equal(fromFile.selected, named.value);
  await browser.click(jump);
  evidence.nativePickerJump = await waitForPicker('jump selects the other site', ({ selected }) => selected === unnamed.value);
  assert.equal(evidence.nativePickerJump.through, '2026-04-05');
  assert.equal(evidence.nativePickerJump.siteName, '');

  // Both roots have the same relative path. Keep the old recording open to
  // check that the new library records do not acquire its association.
  const otherRoot = input.root + ' Alternate';
  await mkdir(join(otherRoot, remoteModel), { recursive: true });
  await copyFile(join(input.root, remoteModel, remoteFile), join(otherRoot, remoteModel, remoteFile));
  await openLibrary(otherRoot);
  await browser.button('Site maps');
  const switched = await waitForPicker('replacement library index excludes the previous site IDs',
    ({ options }) => options.length === 1 && options[0].value !== named.value && options[0].value !== unnamed.value);
  assert.equal(switched.options[0].text, 'Flying site ' + switched.options[0].value + ' — 1 recording · latest 2026-04-05');
  assert.equal(switched.jump.shown, false, 'An identically named recording in another library has no jump');
  evidence.librarySwitched = switched;
}
