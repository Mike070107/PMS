/** Only schedule the next read after all reads in this cycle settle. */
export function startVisiblePolling(read: () => Promise<unknown>, delay: number) {
  let stopped = false;
  let running = false;
  let timer: number | undefined;
  const refresh = async () => {
    window.clearTimeout(timer);
    if (stopped || running || document.hidden) return;
    running = true;
    try {
      await read();
    } finally {
      running = false;
      if (!stopped && !document.hidden) timer = window.setTimeout(refresh, delay);
    }
  };
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('focus', refresh);
  void refresh();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('focus', refresh);
  };
}
