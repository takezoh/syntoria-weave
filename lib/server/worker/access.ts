import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { fail } from '../../domain/values';

export type WorkerIdentity = Readonly<{ issuer: string; subject: string; kind: 'user' | 'bot'; email: string | undefined; expires: number; assertion: string }>;

function httpsOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value) throw new TypeError('Expected an HTTPS origin.');
  return value;
}

export function httpsAuthority(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (url.href !== value && url.origin !== value)) throw new TypeError('Expected an HTTPS authorization server.');
  return value;
}

const servicePrefix = 'access-service:';

function accessSubject(payload: JWTPayload) {
  if (payload.sub === '' && payload.type === 'app' && typeof payload.common_name === 'string'
      && /^[a-f0-9]{32}\.access$/u.test(payload.common_name)) {
    return { subject: servicePrefix + payload.common_name, service: true };
  }
  if (typeof payload.sub === 'string' && payload.sub && payload.sub.length <= 512 && !payload.sub.startsWith(servicePrefix))
    return { subject: payload.sub, service: false };
  return null;
}

export function createWorkerAccess(issuer: string, web: string, mcp: string, localKeys?: JWTVerifyGetKey) {
  httpsOrigin(issuer);
  if (!/^[\w-]+$/u.test(web) || !/^[\w-]+$/u.test(mcp) || web === mcp)
    throw new TypeError('Distinct Access audiences are required.');
  const keys = localKeys ?? createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 5000 });

  return async (request: Request, channel: 'web' | 'mcp'): Promise<WorkerIdentity> => {
    const bearer = request.headers.get('authorization')?.match(/^Bearer ([^\s,]+)$/iu)?.[1];
    const forwarded = request.headers.get('cf-access-jwt-assertion');
    const jwt = /^[\w-]+\.[\w-]+\.[\w-]+$/u;
    const direct = channel === 'mcp' && bearer && jwt.test(bearer) ? bearer : null;
    const assertion = direct ?? forwarded;
    const audience = channel === 'web' ? web : mcp;
    if (!assertion || assertion.length > 16_384 || !jwt.test(assertion))
      return fail('unauthenticated', 'An Access credential is required.', 401);
    try {
      const { payload } = await jwtVerify(assertion, keys, {
        issuer, audience, algorithms: ['RS256'], requiredClaims: ['sub', 'iat', 'exp'],
      });
      const audiences = typeof payload.aud === 'string' ? [payload.aud] : payload.aud;
      const identity = accessSubject(payload);
      if (!identity || !Number.isSafeInteger(payload.exp) || audiences?.length !== 1
          || (channel === 'mcp' && !bearer && !identity.service))
        return fail('unauthenticated', 'Invalid Access claims.', 401);
      return { issuer, subject: identity.subject, kind: identity.service ? 'bot' : 'user',
        email: typeof payload.email === 'string' ? payload.email : undefined, expires: payload.exp!, assertion };
    } catch (error) {
      if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || error instanceof errors.JWKInvalid)
        return fail('unavailable', 'Access verification is unavailable.', 503);
      if (error instanceof errors.JOSEError) return fail('unauthenticated', 'Invalid Access credential.', 401);
      throw error;
    }
  };
}

export function matchesOwnerPolicy(identity: Pick<WorkerIdentity, 'kind' | 'email'>, channel: 'web' | 'mcp', ownerEmail: string) {
  if (identity.kind === 'bot') return channel === 'mcp';
  return Boolean(ownerEmail) && identity.email?.toLowerCase() === ownerEmail.toLowerCase();
}

export async function accessFingerprint(...parts: string[]) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export async function requireCsrf(request: Request, origin: string, assertion: string) {
  const token = request.headers.get('x-csrf-token');
  if (request.headers.get('origin') !== origin || token !== await accessFingerprint('web-csrf', assertion))
    fail('forbidden', 'Browser writes require a valid Origin and CSRF token.', 403);
}
