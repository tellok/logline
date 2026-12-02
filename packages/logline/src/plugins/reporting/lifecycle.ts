const nodeDrains = new Set<() => void>();
function drainNode() {
  for (const drain of [...nodeDrains]) drain();
}

/** Watch only while a destination has outstanding events. Importing this module attaches nothing. */
export function watchExit(drain: () => void) {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const page = window.document;
    const onVisibility = () => {
      if (page?.visibilityState === 'hidden') drain();
    };
    window.addEventListener('pagehide', drain);
    page?.addEventListener('visibilitychange', onVisibility);
    return {
      node: false,
      stop() {
        window.removeEventListener('pagehide', drain);
        page?.removeEventListener('visibilitychange', onVisibility);
      },
    };
  }
  if (typeof process !== 'undefined' && process.versions?.node && typeof process.on === 'function') {
    if (!nodeDrains.size) process.on('beforeExit', drainNode);
    nodeDrains.add(drain);
    return {
      node: true,
      stop() {
        nodeDrains.delete(drain);
        if (!nodeDrains.size) process.off('beforeExit', drainNode);
      },
    };
  }
  return undefined;
}
