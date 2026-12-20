// The suspended main process may go a long time without enough allocations to
// trigger a major GC. Request one after the last window's close handlers unwind.
// This is a local V8 session only. Never start a listener or capture a snapshot.
export async function releaseIdleHeap(
  stillIdle: () => boolean,
  inspector = () => process.getBuiltinModule("node:inspector/promises"),
) {
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!stillIdle()) return;
    const api = inspector();
    if (!api || api.url()) return;
    const session = new api.Session();
    session.connect();
    try {
      await session.post("HeapProfiler.collectGarbage");
    } finally {
      session.disconnect();
    }
  } catch {
    // Some packaged Electron builds omit inspector support. Normal GC and
    // the existing process watcher must continue even when this is unavailable.
  }
}
