import { mountItemView } from './items.js';

async function fetchJson(path, options) {
  const response = await fetch(path, { ...options, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error?.message ?? 'Request failed.');
    error.status = response.status;
    error.code = data.error?.code;
    throw error;
  }
  return data;
}

let session;
const readSession = async () => {
  session = await fetchJson('/api/session');
  return session;
};
const call = (name, args) => fetchJson('/api/items', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-csrf-token': session.csrf_token },
  body: JSON.stringify({ name, arguments: args }),
});
mountItemView({ readSession, call, storage: sessionStorage });
