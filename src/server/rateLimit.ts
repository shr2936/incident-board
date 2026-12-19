/** Fixed-window attempt counter. In memory, so it is per process and resets on restart. */
export function createLoginLimiter(max = 10, windowMs = 60_000, now: () => number = Date.now) {
  const windows = new Map<string, { count: number; resetsAt: number }>();
  return {
    tryAcquire(key: string): boolean {
      const t = now();
      if (windows.size > 10_000) for (const [k, w] of windows) if (w.resetsAt <= t) windows.delete(k);
      let window = windows.get(key);
      if (!window || window.resetsAt <= t) windows.set(key, (window = { count: 0, resetsAt: t + windowMs }));
      return ++window.count <= max;
    },
    reset(key: string): void {
      windows.delete(key);
    },
  };
}
