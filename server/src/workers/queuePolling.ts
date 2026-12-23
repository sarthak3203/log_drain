// One timer per worker; empty queues back off, work/errors restore the normal
// interval. A local producer can wake a sleeping consumer without a Redis read.
export function startQueuePolling(run: () => Promise<boolean>, interval: number, now = Date.now) {
  let delay = interval;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let stopped = false;
  let wakePending = false;
  const schedule = (ms: number) => { timer = setTimeout(tick, ms); };
  const tick = () => {
    timer = undefined;
    const started = now();
    let busy = true;
    active = (async () => {
      try { busy = await run(); delay = busy ? interval : Math.min(delay * 2, 30_000); }
      catch { delay = interval; }
    })().finally(() => {
      active = undefined;
      // Preserve the active cadence: processing time must not add another full
      // normal interval, particularly when a provider response is slow.
      if (!stopped) schedule(wakePending ? 0 : busy ? Math.max(0, delay - (now() - started)) : delay);
      wakePending = false;
    });
  };
  schedule(0);
  return {
    wake() {
      if (stopped) return;
      delay = interval;
      if (active) { wakePending = true; return; }
      clearTimeout(timer);
      schedule(0);
    },
    async stop() { stopped = true; clearTimeout(timer); await active; },
  };
}
