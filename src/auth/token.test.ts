// Token verification: every way a token can be wrong. Route tests elsewhere only check that a
// request without a token is refused, since they all go through this same check.
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { secretFromEnv, signTenantToken, TOKEN_ISSUER, verifyTenantToken } from './token';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';
const OTHER_SECRET = 'another-secret-that-is-at-least-32-characters';
const opts = { secret: SECRET };
const key = (s = SECRET) => new TextEncoder().encode(s);
const now = () => Math.floor(Date.now() / 1000);

// A token built claim by claim, so each test can leave one out or get one wrong.
const build = (claims: Record<string, unknown>, { alg = 'HS256', secret = SECRET } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg }).sign(key(secret));
const valid = { sub: 'tenant-a', iss: TOKEN_ISSUER, exp: now() + 60 };

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

describe('verifyTenantToken', () => {
  it('accepts a signed, unexpired token from our issuer and returns its subject as the tenant', async () => {
    expect(await verifyTenantToken(await build(valid), opts)).toEqual({ id: 'tenant-a', tenantId: 'tenant-a' });
  });

  it('accepts the tokens signTenantToken makes', async () => {
    expect(await verifyTenantToken(await signTenantToken('tenant-b', opts), opts)).toEqual({ id: 'tenant-b', tenantId: 'tenant-b' });
  });

  it('rejects a missing token', async () => {
    expect(await verifyTenantToken('', opts)).toBeNull();
  });

  it('rejects something that is not a JWT', async () => {
    expect(await verifyTenantToken('not-a-jwt', opts)).toBeNull();
    expect(await verifyTenantToken('a.b.c', opts)).toBeNull();
  });

  it('rejects a token signed with another secret', async () => {
    expect(await verifyTenantToken(await build(valid, { secret: OTHER_SECRET }), opts)).toBeNull();
  });

  it('rejects a token whose claims were changed after signing', async () => {
    const [header, , signature] = (await build(valid)).split('.');
    const tampered = `${header}.${b64({ ...valid, sub: 'tenant-b' })}.${signature}`;
    expect(await verifyTenantToken(tampered, opts)).toBeNull();
  });

  it('rejects an unsigned token (alg: none)', async () => {
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(valid)}.`;
    expect(await verifyTenantToken(unsigned, opts)).toBeNull();
  });

  it('rejects any algorithm but HS256, even with the right secret', async () => {
    expect(await verifyTenantToken(await build(valid, { alg: 'HS512' }), opts)).toBeNull();
  });

  it('rejects an expired token', async () => {
    expect(await verifyTenantToken(await build({ ...valid, exp: now() - 60 }), opts)).toBeNull();
  });

  it('rejects a token with no expiry', async () => {
    const { exp: _exp, ...noExp } = valid;
    expect(await verifyTenantToken(await build(noExp), opts)).toBeNull();
  });

  it('rejects a token that is not valid yet (nbf in the future)', async () => {
    expect(await verifyTenantToken(await build({ ...valid, nbf: now() + 600 }), opts)).toBeNull();
  });

  it('rejects a token from another issuer, or with none', async () => {
    expect(await verifyTenantToken(await build({ ...valid, iss: 'someone-else' }), opts)).toBeNull();
    const { iss: _iss, ...noIss } = valid;
    expect(await verifyTenantToken(await build(noIss), opts)).toBeNull();
  });

  it('rejects a token with no tenant (no subject, or a blank one)', async () => {
    const { sub: _sub, ...noSub } = valid;
    expect(await verifyTenantToken(await build(noSub), opts)).toBeNull();
    expect(await verifyTenantToken(await build({ ...valid, sub: '  ' }), opts)).toBeNull();
    expect(await verifyTenantToken(await build({ ...valid, sub: 42 }), opts)).toBeNull();
  });
});

describe('secretFromEnv', () => {
  it('returns AUTH_JWT_SECRET', () => {
    expect(secretFromEnv({ AUTH_JWT_SECRET: SECRET })).toBe(SECRET);
  });

  it('throws when it is missing or shorter than 32 characters', () => {
    expect(() => secretFromEnv({})).toThrow(/AUTH_JWT_SECRET/);
    expect(() => secretFromEnv({ AUTH_JWT_SECRET: 'short' })).toThrow(/AUTH_JWT_SECRET/);
  });
});
