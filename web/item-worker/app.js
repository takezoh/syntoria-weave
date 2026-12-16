import { createHostTransport } from '../../lib/ui/effects/host.ts';
import { createToolClient } from '../../lib/ui/effects/tool-client.ts';
import { mountItemView } from './items.js';

const host = createHostTransport({
  send(message) { window.parent.postMessage(message, '*'); },
  listen(receive) {
    const listener = event => receive({ trusted: event.source === window.parent && window !== window.parent, message: event.data });
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  },
  schedule: (callback, delay) => window.setTimeout(callback, delay),
  cancel: timer => window.clearTimeout(timer),
});

const ready = host.request('ui/initialize', {
  appInfo: { name: 'Items', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '2026-01-26',
}).then(() => host.notify('ui/notifications/initialized', {}));

const invoke = createToolClient(host, ready);
let accountScope;
const definiteRejection = new Map([
  ['invalid_input', 400], ['not_found', 404], ['revision_conflict', 409], ['undo_conflict', 409],
  ['not_undoable', 409], ['operation_id_reused', 409], ['legacy_operation_id', 409], ['change_too_large', 413],
]);

const call = async (name, args) => {
  try {
    return await invoke(name, accountScope === undefined ? args : { ...args, account_scope: accountScope });
  } catch (error) {
    const status = definiteRejection.get(error.code);
    if (status) {
      const message = status === 409 ? 'The change conflicted. Refresh before editing again.'
        : 'The request was rejected. Review the input before retrying.';
      throw Object.assign(new Error(message), { status });
    }
    throw error;
  }
};

function operationStorage() {
  try {
    const storage = window.sessionStorage;
    const probe = 'item-worker.storage-check';
    storage.setItem(probe, '');
    storage.removeItem(probe);
    return storage;
  } catch {
    const operations = new Map();
    return { getItem: key => operations.get(key) ?? null,
      setItem: (key, value) => operations.set(key, value), removeItem: key => operations.delete(key) };
  }
}

window.addEventListener('pagehide', event => { if (!event.persisted) host.dispose(); });
async function readSession() {
  const state = await call('list_items', { limit: 1 });
  accountScope ??= state.account_scope;
  return state;
}
mountItemView({ readSession, call, storage: operationStorage() });
