import { invoke } from "@tauri-apps/api/core";
import { describeError } from "../ui";

type Poll = "idle" | "settling" | "changed" | "probe";

// One outstanding native request per active watch. Discard a completed
// request if the user switched folders or manually refreshed in the meantime.
export function libraryMonitor(changed: (path: string, probe: boolean) => void, status: HTMLElement) {
  let generation = 0;
  let timer: number | undefined;
  let path: string | null = null;
  let waiters: ((settled: boolean) => void)[] = [];
  let settling = false;

  function finish(success: boolean) {
    settling = false;
    for (const resolve of waiters.splice(0)) resolve(success);
  }

  function message(text: string) {
    if (text !== status.textContent) status.textContent = text;
    status.hidden = !text;
  }

  function start(root: string) {
    window.clearTimeout(timer);
    finish(false);
    const current = ++generation;
    path = root;
    settling = true;
    message("");
    async function check() {
      let delay = 1100;
      try {
        const result = await invoke<Poll>("poll_library_changes", { path: root });
        if (current !== generation) return;
        if (result === "settling") {
          settling = true;
          message("Waiting for recordings to finish copying…");
        } else {
          message("");
          const pending = waiters.length > 0;
          finish(true);
          if ((result === "changed" || result === "probe") && !pending) changed(root, result === "probe");
        }
      } catch (error) {
        if (current !== generation) return;
        // Don't hold a manual check hostage to a disconnected drive.
        finish(true);
        message(`Automatic check failed. Retrying… ${describeError(error)}`);
        delay = 5000;
      }
      if (current === generation) timer = window.setTimeout(check, delay);
    }
    timer = window.setTimeout(check, 1100);
  }

  function whenSettled(root: string): Promise<boolean> {
    if (path !== null && path !== root) return Promise.resolve(false);
    return settling ? new Promise(resolve => waiters.push(resolve)) : Promise.resolve(true);
  }

  return { start, whenSettled };
}
