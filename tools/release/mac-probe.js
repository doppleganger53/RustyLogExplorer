// Evaluated only in the packaged main WebView with --release-smoke.
(async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  let payload;
  try {
    const main = { label: 'main' };
    // WKWebView can report page load before the packaged frontend is ready.
    const deadline = performance.now() + 10_000;
    for (;;) {
      const picker = document.querySelector('[data-open-label]');
      if (picker?.getClientRects().length && picker.textContent === 'Open log') break;
      if (performance.now() >= deadline) {
        throw new Error(`Telemetry viewer did not initialize (document ${document.readyState}, picker ${JSON.stringify(picker?.textContent ?? null)})`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const visible = await invoke('plugin:window|is_visible', main);
    const windowTitle = await invoke('plugin:window|title', main);
    const opened = await invoke('open_log', { path: 'midnight.csv' });
    const { sourceRow, x, values } = await invoke('inspect_sample', {
      logId: opened.logId, sourceRow: 1, channelIds: opened.channels.map(channel => channel.id)
    });
    payload = {
      visible, windowTitle, title: document.title, file: opened.fileName,
      count: opened.sampleCount, axis: opened.axisKind, sourceRow, x, values
    };
  } catch (error) {
    payload = { error: String(error) };
  }
  await invoke('plugin:event|emit', { event: 'release-smoke', payload });
})();
