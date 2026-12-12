// Exercise Voice Pack in the NSIS-extracted app on an isolated Windows runner.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';

const [executableArg, inputArg, outputArg, revision] = process.argv.slice(2);
assert(executableArg && inputArg && outputArg && revision,
  'Usage: node tools/qa/voice-pack/check.mjs EXE INPUTS OUTPUT REVISION');
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');
const executable = resolve(executableArg);
const inputs = resolve(inputArg);
const output = resolve(outputArg);
const exec = promisify(execFile);
const tools = dirname(fileURLToPath(import.meta.url));
const evidence = { revision, completed: [], session: {}, pickerRetries: [] };
const wavs = join(output, 'wavs');
const rowSelector = 'tbody[data-voice-rows] tr';
const fileSelector = '[data-voice-filename]';
const textSelector = '[data-voice-text]';
const manifest = JSON.parse(await readFile(join(inputs, 'manifest.json'), 'utf8'));
let browser;
let phase = 'start';

async function hash(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function hashTree(root, directory = root) {
  const entries = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const key = relative(root, path).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      entries[key + '/'] = 'directory';
      Object.assign(entries, await hashTree(root, path));
    } else if (entry.isFile()) {
      entries[key] = await hash(path);
    } else {
      entries[key] = 'unexpected filesystem entry';
    }
  }
  return entries;
}

function ready(seconds = 25) {
  return waitFor(() => browser.dom(() => {
    const fieldset = document.querySelector('[data-voice-tools]');
    const editor = document.querySelector('[data-voice-editor]');
    return fieldset?.getClientRects().length && !fieldset.disabled && editor && !editor.inert;
  }), 'idle Voice Pack workspace', seconds);
}

function status() {
  return browser.dom(() => {
    const node = document.querySelector('[data-voice-status]');
    const { state, voiceToken, voiceRate, voiceVolume } = node.dataset;
    return { state, message: node.textContent.trim(), voiceToken, voiceRate, voiceVolume };
  });
}

function dirty() {
  return browser.dom(() => document.querySelector('[data-voice-dirty]').textContent);
}

function promptDescription() {
  return waitFor(() => browser.dom(() =>
    document.querySelector('[data-voice-prompt]').open && document.querySelector('#voice-prompt-description').textContent),
  'Voice Pack confirmation');
}

async function choose(name) {
  const description = await promptDescription();
  await browser.button(name, '[data-voice-prompt] button');
  return description;
}

function rows() {
  return browser.dom((rowSelector, textSelector, fileSelector) => [...document.querySelectorAll(rowSelector)]
    .map((row) => [row.querySelector(textSelector).value, row.querySelector(fileSelector).value]),
  rowSelector, textSelector, fileSelector);
}

async function removeRow(text, filename, expectedName, method = 'keyboard') {
  const before = await rows();
  const index = before.findIndex(([rowText, rowFilename]) => rowText === text && rowFilename === filename);
  assert(index >= 0, 'Locate the intended row in the displayed order');
  const { label, x, y } = await browser.dom((rowSelector, index, method) => {
    const row = document.querySelectorAll(rowSelector)[index];
    const button = row.querySelector('[data-voice-remove]');
    if (method === 'keyboard') button.focus();
    if (method === 'pointer' && row.querySelector('[data-voice-text]') !== document.activeElement) {
      throw Error('The edited prompt must still have focus before the pointer presses Remove');
    }
    const bounds = button.getBoundingClientRect();
    return { label: button.getAttribute('aria-label'), x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  }, rowSelector, index, method);
  assert.equal(label, expectedName);
  if (method === 'pointer') {
    await browser.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await browser.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  } else {
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    // Chromium needs the Enter character event to activate a native button.
    await browser.cdp('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
    await browser.cdp('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
  }
  assert.deepEqual(await rows(), before.filter((_, rowIndex) => rowIndex !== index),
    `${method} removal preserved all other rows and their order`);
  assert(await browser.dom(() => document.activeElement.matches('[data-voice-remove], [data-voice-add]')),
    'Focus moved to a neighboring Remove button or Add Item');
  return label;
}

async function sortBy(column, direction) {
  const selector = '[data-voice-sort="' + column + '"]';
  const order = () => browser.dom((selector) => document.querySelector(selector).closest('th').getAttribute('aria-sort'), selector);
  await browser.click(selector);
  if (await order() !== direction) await browser.click(selector);
  assert.equal(await order(), direction, 'Table header shows the requested sort direction');
  return rows();
}

async function setText(filename, currentText, editedText) {
  assert(await browser.dom((rowSelector, textSelector, fileSelector, filename, currentText, editedText) => {
    const row = [...document.querySelectorAll(rowSelector)].find((candidate) =>
      candidate.querySelector(fileSelector).value === filename && candidate.querySelector(textSelector).value === currentText);
    if (!row) return false;
    const cell = row.querySelector(textSelector);
    cell.focus();
    cell.value = editedText;
    cell.dispatchEvent(new Event('input', { bubbles: true }));
    cell.blur();
    return true;
  }, rowSelector, textSelector, fileSelector, filename, currentText, editedText), 'Locate the input row before changing it');
}

async function pickNative(name, path) {
  try {
    await browser.pick(name, path);
  } catch (error) {
    // The native helper closes a dialog when its navigation or focus guard fails.
    const leaf = relative(dirname(path), path);
    const details = error.stderr ?? '';
    const reason = [
      'exact fixture directory in the native address field',
      'Native picker lost its address field before paste',
      `The native picker did not list '${leaf}' after navigation`,
    ].find((message) => details.includes(message));
    if (!reason) throw error;
    evidence.pickerRetries.push({ name, leaf, reason });
    await ready();
    await browser.pick(name, path);
  }
}

async function pick(name, path, readySeconds = 45) {
  await pickNative(name, path);
  await ready(readySeconds);
}

async function cancelNative(title) {
  const result = await exec('powershell.exe', ['-NoProfile', '-Sta', '-File', join(tools, 'cancel-dialog.ps1'),
    '-Executable', executable, '-Title', title], { timeout: 30000 });
  await ready();
  return result.stdout.trim();
}

async function saveNative(path, directory = output) {
  const result = await exec('powershell.exe', ['-NoProfile', '-Sta', '-File', join(tools, '../shared/save-dialog.ps1'),
    '-Executable', executable, '-ExpectedDestination', path, '-EvidenceDirectory', directory,
    '-Title', 'Save voice-pack CSV'], { timeout: 35000 });
  await ready();
  return result.stdout.trim();
}

async function requestWindowClose() {
  await exec('powershell.exe', ['-NoProfile', '-Command',
    `if (!(Get-Process -Id ${browser.pid}).CloseMainWindow()) { throw 'The app did not receive a native close request' }`],
  { timeout: 5000 });
}

async function markComplete() {
  evidence.completed.push(phase);
  await writeFile(join(output, 'voice-pack.json'), JSON.stringify(evidence, null, 2) + '\n');
}

await mkdir(wavs, { recursive: true });
try {
  evidence.executableSha256 = await hash(executable);
  evidence.inputSha256 = await hashTree(inputs);
  const scratch = await mkdtemp(join(dirname(output), 'voice-pack-writer-'));
  const inputCopy = join(scratch, manifest.input);
  const suggestedSave = join(scratch, 'audio_list.csv');
  const saved = join(output, 'saved.csv');
  await copyFile(join(inputs, manifest.input), inputCopy);
  browser = await createPackagedSession({ executable, profile: join(scratch, 'webview'), output, evidence: evidence.session });
  await browser.start();
  await browser.cdp('Emulation.setDeviceMetricsOverride', {
    width: 1100, height: 700, deviceScaleFactor: 1, mobile: false,
  });
  await browser.button('Voice Pack');
  await ready();
  evidence.controls = await browser.dom(() => ({
    headers: [...document.querySelectorAll('[data-voice-sort]')].map((button) => ({
      text: button.textContent.trim(), column: button.dataset.voiceSort,
      order: button.closest('th').getAttribute('aria-sort'),
    })),
    buttons: [...document.querySelectorAll('[data-voice-tools] button')].map((button) => button.textContent.trim()),
  }));
  assert(evidence.controls.headers.some(({ column, order }) => column === 'text' && order === 'descending'));
  await markComplete();

  phase = 'load and sort';
  await pick('Open CSV', inputCopy);
  evidence.sorting = { loaded: await rows() };
  assert.deepEqual([...evidence.sorting.loaded].sort(), [...manifest.initialRows].sort(), 'Loaded quoted, Unicode and draft rows');
  const zuluDraft = 'Zulu draft to remove';
  const zuluRemoveLabel = `Remove row: ${zuluDraft}`;
  await browser.click('[data-voice-add]');
  await browser.cdp('Input.insertText', { text: zuluDraft });
  assert.deepEqual((await rows()).at(-1), [zuluDraft, ''], 'The new prompt starts at the bottom before blur');
  evidence.sorting.pointerRemovedFocusedDraft = await removeRow(zuluDraft, '', zuluRemoveLabel, 'pointer');
  assert.equal(await dirty(), '');
  await browser.click('[data-voice-add]');
  await browser.cdp('Input.insertText', { text: zuluDraft });
  for (const type of ['keyDown', 'keyUp']) {
    await browser.cdp('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  }
  assert.deepEqual((await rows())[0], [zuluDraft, ''], 'Tabbing away still sorts the edited prompt');
  await removeRow(zuluDraft, '', zuluRemoveLabel);
  evidence.sorting.textAscending = await sortBy('text', 'ascending');
  evidence.sorting.filenameDescending = await sortBy('filename', 'descending');
  evidence.sorting.filenameAscending = await sortBy('filename', 'ascending');
  assert.equal(await dirty(), '', 'Sorting and loading a CSV with draft rows leaves it clean');
  await browser.click('[data-voice-add]');
  assert.equal(await dirty(), 'Unsaved changes');
  const emptyLabel = await removeRow('', '', 'Remove empty row');
  assert.equal(await dirty(), '', 'Adding and removing an empty row restored the clean state');
  await markComplete();

  phase = 'edit and cancel';
  const original = manifest.initialRows.find(([, file]) => file === manifest.edit.filename);
  await setText(manifest.edit.filename, original[0], manifest.edit.text);
  assert.equal(await dirty(), 'Unsaved changes');
  await setText(manifest.edit.filename, manifest.edit.text, original[0]);
  assert.equal(await dirty(), '', 'Reverting an edit restored the clean state');
  await setText(manifest.edit.filename, original[0], manifest.edit.text);
  await browser.click('[data-voice-add]');
  await setText('', '', manifest.draftText);
  evidence.removal = {
    empty: emptyLabel,
    completed: await removeRow('Completed item to remove', 'remove-me.wav', 'Remove row: remove-me.wav'),
    partial: await removeRow('', 'missing-text.wav', 'Remove row: missing-text.wav'),
  };
  evidence.editedTableRows = await rows();
  assert.equal(evidence.editedTableRows.length, manifest.initialRows.length - 1);
  assert(evidence.editedTableRows.some(([text, file]) => text === manifest.edit.text && file === manifest.edit.filename));
  assert(evidence.editedTableRows.some(([text, file]) => text === manifest.draftText && file === ''));
  await browser.click('[data-voice-open]');
  const cancelledOpen = await cancelNative('Open voice-pack CSV');
  await pickNative('Open CSV', inputCopy);
  const keptDrafts = await choose('Keep editing');
  assert.match(keptDrafts, /2 incomplete rows/);
  await ready();
  await browser.click('[data-voice-save]');
  await choose('Save complete rows');
  const cancelledSave = await cancelNative('Save voice-pack CSV');
  await browser.click('[data-voice-generate]');
  const cancelledGenerate = await cancelNative('Choose voice-pack output folder');
  evidence.cancellation = { open: cancelledOpen, keptDrafts, save: cancelledSave, generate: cancelledGenerate };
  assert.deepEqual(await rows(), evidence.editedTableRows, 'Cancel preserved the draft and all edited rows');
  assert(!(await readdir(scratch)).includes('audio_list.csv'), 'Canceled native Save did not create its default CSV');
  assert.deepEqual(await readdir(wavs), [], 'Canceled native Generate did not create WAVs');
  assert.notEqual((await status()).state, 'error');
  await markComplete();

  phase = 'save edited CSV';
  await browser.click('[data-voice-save]');
  const warning = await choose('Save complete rows');
  assert.match(warning, /2 incomplete rows will stay in the editor/);
  const native = await saveNative(suggestedSave);
  evidence.save = { warning, native, status: await status() };
  assert.equal(evidence.save.status.state, 'warning');
  assert.match(evidence.save.status.message, /2 incomplete rows skipped/);
  assert.deepEqual(await rows(), evidence.editedTableRows);
  assert.equal(await dirty(), 'Unsaved changes');
  await rename(suggestedSave, saved);
  await pickNative('Open CSV', inputCopy);
  await choose('Save complete rows');
  evidence.save.cancelBeforeReopen = await cancelNative('Save voice-pack CSV');
  assert.deepEqual(await rows(), evidence.editedTableRows, 'Cancelling Save stopped the pending CSV replacement');
  await pickNative('Open CSV', inputCopy);
  await choose('Save complete rows');
  evidence.save.savedBeforeReopen = await saveNative(suggestedSave, scratch);
  assert.equal((await status()).state, 'warning');
  assert.equal(await dirty(), 'Unsaved changes');
  assert.deepEqual(await rows(), evidence.editedTableRows, 'Saving complete rows stopped the pending replacement to protect the drafts');
  assert.equal(await hash(suggestedSave), await hash(saved), 'Both saves exported the same ordered rows');
  await rename(suggestedSave, join(scratch, 'partial-save-before-reopen.csv'));
  await markComplete();

  phase = 'invalid CSV and empty generation';
  await pickNative('Open CSV', join(inputs, manifest.invalidUtf8));
  await choose('Discard changes');
  await ready();
  const readError = await status();
  assert.equal(readError.state, 'error', readError.message);
  assert(readError.message, 'Invalid UTF-8 reports a read error');
  assert.deepEqual(await rows(), evidence.editedTableRows, 'Invalid UTF-8 preserved the edited table');
  assert.equal(await dirty(), 'Unsaved changes');
  evidence.invalidUtf8 = { message: readError.message, preserved: true };
  await pickNative('Open CSV', join(inputs, manifest.missingHeader));
  await choose('Discard changes');
  await ready();
  const missingRows = await rows();
  assert.deepEqual(missingRows, [['', 'draft.wav']]);
  await browser.click('[data-voice-save]');
  await ready(3);
  const draftOnly = await status();
  assert.equal(draftOnly.state, 'warning');
  assert.match(draftOnly.message, /Complete a row before saving.*1 incomplete row/);
  assert(!(await readdir(scratch)).includes('audio_list.csv'), 'An incomplete-only save created no CSV');
  await browser.click('[data-voice-generate]');
  await ready(3);
  const emptyError = await status();
  assert.equal(emptyError.state, 'error');
  assert.match(emptyError.message, /Add at least one/i);
  evidence.missingHeader = { rows: missingRows, saveMessage: draftOnly.message, generateMessage: emptyError.message };
  await markComplete();

  phase = 'reopen and generate spoken WAVs';
  await pick('Open CSV', saved);
  assert.deepEqual(await rows(), manifest.expectedSavedRows, 'Regenerate the exact prompt sequence from the saved CSV');
  await pick('Generate WAV Files', wavs);
  const generation = await status();
  const outputFiles = (await readdir(wavs)).sort();
  evidence.generation = { state: generation.state, status: generation.message, outputFiles };
  assert.notEqual(generation.state, 'error', generation.message);
  assert.match(generation.message, /Generated 2 WAV files/i);
  assert(generation.voiceToken && generation.voiceRate !== undefined && generation.voiceVolume !== undefined,
    'The visible generation result identifies the voice, rate and volume actually used');
  evidence.settings = { voiceToken: generation.voiceToken, rate: Number(generation.voiceRate), volume: Number(generation.voiceVolume) };
  assert(Number.isInteger(evidence.settings.rate) && Number.isFinite(evidence.settings.volume));
  assert.deepEqual(outputFiles, Object.keys(manifest.expectedWavPrompts).sort());
  await browser.screenshot('voice-pack-generated');
  await markComplete();

  phase = 'invalid WAV target preservation';
  const invalid = join(output, 'invalid');
  const cases = Object.keys(manifest.invalidTargets);
  await exec('python', ['-c',
    'from pathlib import Path; import sys; ' +
    'sys.path.insert(0, sys.argv[1]); import fixtures as fixture; ' +
    '[fixture.seed_existing_wav(Path(sys.argv[2]) / name) for name in sys.argv[3:]]', tools, invalid, ...cases]);
  evidence.invalidTargets = {};
  for (const name of cases) {
    const target = join(invalid, name);
    const filename = manifest.invalidTargets[name].input;
    let csvPath = join(inputs, filename);
    if (name === 'trailing-dot') {
      // Explorer failed to list this fixture in the larger directory on two runners.
      const singleFileDirectory = join(scratch, 'trailing-dot-input');
      await mkdir(singleFileDirectory);
      const isolatedCsv = join(singleFileDirectory, filename);
      await copyFile(csvPath, isolatedCsv);
      const sha256 = await hash(isolatedCsv);
      assert.equal(sha256, evidence.inputSha256[filename], 'The isolated CSV matches the frozen fixture');
      evidence.isolatedTrailingDotInput = { filename, sha256 };
      csvPath = isolatedCsv;
    }
    await pick('Open CSV', csvPath);
    const before = await hashTree(invalid);
    await pick('Generate WAV Files', target);
    const error = await status();
    const after = await hashTree(invalid);
    evidence.invalidTargets[name] = { message: error.message, preserved: Object.keys(before).length === Object.keys(after).length &&
      Object.entries(before).every(([path, digest]) => after[path] === digest) };
    assert.equal(error.state, 'error', name + ' displays a generation error');
    assert(error.message, name + ' includes a diagnostic');
    assert.deepEqual(after, before, name + ' preserved the previous WAVs and did not escape');
  }
  assert.deepEqual(await hashTree(inputs), evidence.inputSha256, 'The frozen fixture remained unchanged');
  await markComplete();

  phase = 'cancel active WAV rendering and retry';
  const cancellationCsv = join(scratch, 'generation-cancel.csv');
  // Give the WebView time to exercise Cancel after the first progress update
  // while the real SAPI engine is still rendering the second prompt.
  const longerPrompt = 'Checking receiver power and the flight control surfaces. '.repeat(60).trim();
  await writeFile(cancellationCsv, 'Text to be Spoken,Target WAV Filename\r\n' +
    'Ready for takeoff,keep.wav\r\n' +
    `${longerPrompt},next.wav\r\n` +
    'Landing complete,zulu.wav\r\n');
  await pick('Open CSV', cancellationCsv);
  const cancelledRows = await sortBy('filename', 'ascending');
  const cancelOutput = join(scratch, 'generation-cancel-output');
  await mkdir(cancelOutput);
  await copyFile(join(wavs, outputFiles[0]), join(cancelOutput, 'keep.wav'));
  const beforeCancel = await hashTree(cancelOutput);
  await browser.dom(() => {
    const status = document.querySelector('[data-voice-status]');
    const cancel = document.querySelector('[data-voice-cancel]');
    const observer = new MutationObserver(() => {
      const message = status.textContent.trim();
      if (cancel.disabled || cancel.hidden || !message.startsWith('Rendered 1 of 3 prompts')) return;
      observer.disconnect();
      window.voiceQaCancelledAt = message;
      const bar = document.querySelector('[data-voice-progress]');
      window.voiceQaProgress = { visible: Boolean(bar.getClientRects().length), value: bar.value, total: bar.max };
      cancel.click();
    });
    observer.observe(status, { childList: true });
  });
  await pick('Generate WAV Files', cancelOutput, 120);
  const clickedAt = await browser.dom(() => window.voiceQaCancelledAt ?? null);
  const cancelledStatus = await status();
  const afterCancel = await hashTree(cancelOutput);
  evidence.activeCancellation = { clickedAt, status: cancelledStatus, before: beforeCancel, afterCancel };
  assert.match(clickedAt ?? '', /Rendered 1 of 3 prompts/);
  evidence.activeCancellation.progress = await browser.dom(() => window.voiceQaProgress);
  assert.deepEqual(evidence.activeCancellation.progress, { visible: true, value: 1, total: 3 });
  assert(await browser.dom(() => document.querySelector('[data-voice-progress]').hidden));
  assert.equal(cancelledStatus.state, 'cancelled', cancelledStatus.message);
  assert.deepEqual(afterCancel, beforeCancel, 'Cancellation preserved the prior WAV and released staging and lock');
  assert.deepEqual(await rows(), cancelledRows, 'Cancellation preserved entries and sort order');
  await browser.screenshot('voice-pack-cancelled');

  await pick('Generate WAV Files', cancelOutput, 120);
  const retryStatus = await status();
  const afterRetry = await hashTree(cancelOutput);
  Object.assign(evidence.activeCancellation, { retry: retryStatus, afterRetry });
  assert.equal(retryStatus.state, 'success', retryStatus.message);
  assert.match(retryStatus.message, /Generated 3 WAV files/i);
  assert.deepEqual(Object.keys(afterRetry).sort(), ['keep.wav', 'next.wav', 'zulu.wav']);
  assert.notEqual(afterRetry['keep.wav'], beforeCancel['keep.wav']);
  await markComplete();

  phase = 'save changes and reopen the same CSV';
  const csvHeader = 'Text to be Spoken,Target WAV Filename\r\n';
  await writeFile(suggestedSave, csvHeader + 'Radio check,radio.wav\r\n');
  await pick('Open CSV', suggestedSave);
  await setText('radio.wav', 'Radio check', 'Radio check complete');
  await pickNative('Open CSV', suggestedSave);
  const reopenPrompt = await promptDescription();
  // The shared native Save helper requires a fresh destination. Move the disposable
  // original after choosing it in Open, so Save can write the same selected path.
  await rename(suggestedSave, join(scratch, 'before-reopen.csv'));
  await choose('Save CSV');
  const reopenNative = await saveNative(suggestedSave, scratch);
  assert.deepEqual(await rows(), [['Radio check complete', 'radio.wav']]);
  assert.equal(await readFile(suggestedSave, 'utf8'), csvHeader + 'Radio check complete,radio.wav\r\n');
  assert.equal(await dirty(), '');
  evidence.saveBeforeReopen = { prompt: reopenPrompt, native: reopenNative, rows: await rows() };
  await markComplete();

  phase = 'protect drafts on native window close';
  await browser.click('[data-voice-add]');
  await setText('', '', 'Window close draft');
  const draftRows = await rows();
  const beforeClose = await hash(suggestedSave);
  await browser.button('Library');
  await waitFor(() => browser.dom(() => document.querySelector('[data-voice-pack]').hidden), 'Library view');
  await requestWindowClose();
  const closePrompt = await choose('Keep editing');
  assert.match(closePrompt, /closing the window/);
  await ready();
  assert.deepEqual(await rows(), draftRows, 'Returning to Voice Pack preserved the unsaved rows');
  assert.equal(await dirty(), 'Unsaved changes');

  const pid = browser.pid;
  await requestWindowClose();
  await choose('Discard changes');
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      throw error;
    }
  }, 'the app to close after explicitly discarding the unsaved rows');
  assert.equal(await hash(suggestedSave), beforeClose, 'Closing without saving preserved the CSV on disk');
  evidence.windowClose = { prompt: closePrompt, keptDraftRows: draftRows, closedAfterDiscard: true };
  await markComplete();
  console.log('Verified the native Voice Pack workflow');
} catch (error) {
  evidence.error = { phase, message: error.message, stderr: error.stderr ?? undefined };
  if (browser?.isConnected()) await browser.screenshot('voice-pack-failure').catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } catch (error) {
    evidence.cleanupError = error.message;
    console.error(error);
    process.exitCode = 1;
  }
  await writeFile(join(output, 'voice-pack.json'), JSON.stringify(evidence, null, 2) + '\n');
}
