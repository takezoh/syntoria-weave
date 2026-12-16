import { fail } from '../../domain/values';

export const MAX_CHANGE_CURSOR_LENGTH = 512;

export type ChangeCursor = Readonly<{
  v: 1;
  scope: string;
  position: number;
  through_revision: number | null;
}>;

const base64Url = (bytes: Uint8Array) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
};

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function cursorJson(cursor: ChangeCursor) {
  return JSON.stringify({ v: cursor.v, scope: cursor.scope, position: cursor.position, through_revision: cursor.through_revision });
}

export function isCursorScope(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
}

export function nonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/** Canonical compact token. Its scope is a fingerprint, never an authorization credential. */
export function encodeChangeCursor(scope: string, position: number, throughRevision: number | null = null): string {
  if (!isCursorScope(scope) || !nonnegativeInteger(position) || (throughRevision !== null && (!nonnegativeInteger(throughRevision) || position > throughRevision))) {
    return fail('invalid_state', 'A change cursor cannot be encoded from invalid state.');
  }
  const bytes = new TextEncoder().encode(cursorJson({ v: 1, scope, position, through_revision: throughRevision }));
  const token = base64Url(bytes);
  if (token.length > MAX_CHANGE_CURSOR_LENGTH) return fail('invalid_state', 'The change cursor exceeds its size bound.');
  return token;
}

/** Reject noncanonical encodings, duplicate/unknown fields and unsupported token versions. */
export function decodeChangeCursor(value: unknown): ChangeCursor {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CHANGE_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    return fail('invalid_cursor', 'The change cursor is invalid. Fetch a current snapshot and cursor to resync.');
  }
  try {
    const bytes = fromBase64Url(value);
    if (base64Url(bytes) !== value) throw new Error('noncanonical base64url');
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid object');
    const object = parsed as Record<string, unknown>;
    if (Object.keys(object).length !== 4 || Object.keys(object).some(key => !['v', 'scope', 'position', 'through_revision'].includes(key))) throw new Error('invalid fields');
    const cursor = { v: object.v, scope: object.scope, position: object.position, through_revision: object.through_revision };
    if (cursor.v !== 1 || !isCursorScope(cursor.scope) || !nonnegativeInteger(cursor.position) || !(cursor.through_revision === null || nonnegativeInteger(cursor.through_revision))) throw new Error('invalid values');
    if (cursor.through_revision !== null && cursor.position > cursor.through_revision) throw new Error('invalid fence');
    if (cursorJson(cursor as ChangeCursor) !== json) throw new Error('noncanonical json');
    return cursor as ChangeCursor;
  } catch {
    return fail('invalid_cursor', 'The change cursor is invalid. Fetch a current snapshot and cursor to resync.');
  }
}
