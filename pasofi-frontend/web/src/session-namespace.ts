// These names are limited to data owned by this app and scoped to the current tab.
const oldKeys = new Set(['pamofi.agentCheckout', 'pamofi.sessionCreationRetry', 'pamofi.networkRequest.v1']);
const oldPrefixes = ['pamofi.orderRetry:', 'pamofi.operation:customer:', 'pamofi.operation:staff:'];

export function migrateSessionKeys(storage: Storage) {
  const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
  for (const key of keys) {
    if (!key || !(oldKeys.has(key) || oldPrefixes.some(prefix => key.startsWith(prefix)))) continue;
    const target = 'pasofi.' + key.slice('pamofi.'.length);
    const previous = storage.getItem(key);
    if (previous !== null && storage.getItem(target) === null) storage.setItem(target, previous);
    storage.removeItem(key);
  }
}

export function prepareSessionStorage(): boolean {
  let storage: Storage;
  try { storage = window.sessionStorage; } catch { return true; } // Existing storage-disabled behaviour.
  try { migrateSessionKeys(storage); return true; }
  catch { return false; } // Preserve pending payment retries and resume after storage is available.
}

// Old tabs understand the raw event on the original channel only. During the
// transition both names carry the event; dual subscribers process its legacy copy once.
export function sessionChannel(name: 'session' | 'staff-session') {
  try {
    const current = new BroadcastChannel('pasofi.' + name);
    const previous = new BroadcastChannel('pamofi.' + name);
    return {
      postMessage(value: unknown) {
        current.postMessage({ value, mirrored: true });
        previous.postMessage(value);
      },
      subscribe(receive: (event: MessageEvent) => void) {
        const onCurrent = (event: MessageEvent) => {
          if (event.data?.mirrored !== true) receive(event);
        };
        current.addEventListener('message', onCurrent);
        previous.addEventListener('message', receive);
        return () => {
          current.removeEventListener('message', onCurrent);
          previous.removeEventListener('message', receive);
        };
      },
    };
  } catch { return null; }
}
