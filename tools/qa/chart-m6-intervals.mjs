import assert from 'node:assert/strict';

// --v1_metrics --qpc_time --write_display_time, pinned PresentMon 2.6.1:
// https://github.com/GameTechDev/PresentMon/blob/v2.6.1/PresentMon/CsvOutput.cpp
// Positive msUntilDisplayed plus the PresentStart QPC locates the screen event on
// the native witness clock. msDisplayTime is NA when PresentMon lacks a screen QPC.
export function qualifyDisplay(csv, before, after, phases) {
  assert.equal(after.hwnd, before.hwnd);
  assert.equal(after.rootPid, before.rootPid);
  assert.equal(after.frequency, before.frequency);
  assert(before.frequency > 0);
  assert.deepEqual(phases.map((p) => p.name), ['idle1', 'pan1', 'idle2', 'pan2', 'idle3']);
  for (const [i, phase] of phases.entries()) {
    assert(phase.start >= (i ? phases[i - 1].end : before.qpc) &&
      phase.end > phase.start && phase.end <= after.qpc, 'Invalid native phase boundaries');
  }
  for (const snapshot of [before, after]) {
    assert.deepEqual(snapshot.windows, [snapshot.hwnd], 'Expected one visible app window');
    assert(snapshot.tree.some((p) => /^msedgewebview2\.exe$/i.test(p.name) && !p.role && p.probeProfile),
      'Expected a WebView2 browser process using the isolated profile');
  }
  if (!csv.trim()) return {
    qualified: false, reason: 'PresentMon completed the all-process capture with an empty CSV stream.',
    csvRows: 0, chains: [], chain: null, panIntervalsMs: [],
  };
  const [header, ...lines] = csv.trim().replace(/^\uFEFF/, '').split(/\r?\n/);
  const fields = header.split(',');
  for (const name of ['Application', 'ProcessID', 'SwapChainAddress', 'Dropped', 'PresentMode',
    'QPCTime', 'msUntilDisplayed', 'msDisplayTime', 'msBetweenDisplayChange']) {
    assert(fields.includes(name), 'Missing PresentMon column ' + name);
  }
  const stable = new Map(before.tree.filter((p) => after.tree.some((q) =>
    p.id === q.id && p.created === q.created && p.parent === q.parent)).map((p) => [p.id, p]));
  function ownsSurface(id) {
    let isProbeProfile = false;
    for (let p = stable.get(id); p; p = stable.get(p.parent)) {
      if (p.id === before.rootPid) return id === p.id || isProbeProfile;
      if (p.probeProfile && !p.role && /^msedgewebview2\.exe$/i.test(p.name)) isProbeProfile = true;
    }
    return false;
  }

  const chains = new Map();
  const millis = (qpc) => qpc * 1000 / before.frequency;
  for (const line of lines) {
    const columns = line.split(',');
    // The V1 writer emits the process image name unquoted. All remaining
    // columns are fixed scalar fields, including when an image name has commas.
    if (columns.length > fields.length) {
      const name = columns.splice(0, columns.length - fields.length + 1).join(',');
      columns.unshift(name);
    }
    assert.equal(columns.length, fields.length, 'Incomplete PresentMon CSV row');
    const row = Object.fromEntries(fields.map((key, i) => [key, columns[i]]));
    const id = Number(row.ProcessID);
    const key = id + '/' + row.SwapChainAddress;
    if (!chains.has(key)) {
      const inTree = [...before.tree, ...after.tree].some((p) => p.id === id &&
        p.name.toLowerCase() === row.Application.toLowerCase());
      chains.set(key, { image: row.Application, id, address: row.SwapChainAddress,
        inTree, owned: inTree && ownsSurface(id), rows: 0, dropped: 0, incomplete: [], displayed: [] });
    }
    const chain = chains.get(key);
    chain.rows++;
    if (row.Dropped === '1') { chain.dropped++; continue; }
    assert.equal(row.Dropped, '0', 'Unrecognized Dropped field');
    const qpc = Number(row.QPCTime);
    assert(Number.isSafeInteger(qpc) && qpc > 0, 'Invalid PresentMon QPC');
    const submit = millis(qpc);
    const latency = Number(row.msUntilDisplayed);
    if (!(row.msDisplayTime && Number.isFinite(Number(row.msDisplayTime)) && latency > 0 && Number.isFinite(latency)) ||
        row.PresentMode === 'Other') {
      chain.incomplete.push(submit);
      continue;
    }
    chain.displayed.push({ at: submit + latency, reported: Number(row.msBetweenDisplayChange) });
  }

  const summaries = [...chains.values()].map((chain) => {
    chain.displayed.sort((a, b) => a.at - b.at);
    const samples = phases.map(({ name, start, end }) => {
      const lower = millis(start), upper = millis(end);
      const frames = chain.displayed.filter((f) => lower <= f.at && f.at <= upper);
      const intervals = frames.slice(1).map((f, i) => f.at - frames[i].at);
      const consistent = intervals.every((v, i) => v > 0 && Math.abs(v - frames[i + 1].reported) <= 0.1);
      const coversBurst = [0, 1, 2].every((third) => frames.some((f) =>
        f.at >= lower + (upper - lower) * third / 3 && f.at < lower + (upper - lower) * (third + 1) / 3));
      return { name, frames: frames.length, rate: frames.length * 1000 / (upper - lower), intervals, consistent,
        coversBurst, incomplete: chain.incomplete.filter((at) => lower <= at && at <= upper).length };
    });
    const idleRate = Math.max(...samples.filter((s) => s.name.startsWith('idle')).map((s) => s.rate));
    const active = samples.filter((s) => s.name.startsWith('pan'));
    const tracksBurst = active.map((s) => s.intervals.length >= 8 && s.coversBurst && s.rate >= 4 * idleRate);
    return { image: chain.image, pid: chain.id, swapchain: chain.address, owned: chain.owned, inTree: chain.inTree, rows: chain.rows,
      dropped: chain.dropped, displayRecords: chain.displayed.length, tracksBurst,
      complete: active.every((s) => s.consistent && !s.incomplete),
      phases: samples.map(({ intervals, ...s }) => ({ ...s, intervalCount: intervals.length })),
      activeIntervals: active.map((s) => s.intervals) };
  });
  const candidates = summaries.filter((c) => c.inTree && c.tracksBurst.some(Boolean));
  const candidate = candidates.length === 1 && candidates[0];
  const selected = candidate && candidate.owned && candidate.complete && candidate.tracksBurst.every(Boolean) &&
    /^0x[0-9a-f]+$/i.test(candidate.swapchain) && BigInt(candidate.swapchain) !== 0n ? candidate : null;
  return {
    qualified: Boolean(selected),
    csvRows: lines.length,
    reason: selected ? 'Unique stable app-owned swapchain tracked both chart pans and idle controls'
      : 'No unique stable app-owned swapchain supplied complete, consistent display intervals across both pans',
    chain: selected ? { pid: selected.pid, swapchain: selected.swapchain } : null,
    panIntervalsMs: selected?.activeIntervals ?? [],
    chains: summaries.map(({ activeIntervals, ...summary }) => summary),
  };
}
