// Signing and verifying the API's bearer tokens: the one place a token is checked.
//
// Tokens are JWTs signed with HS256 and a shared secret (AUTH_JWT_SECRET). A token is valid only if
// its signature checks out, it uses HS256, it comes from our issuer, it has an expiry that hasn't
// passed (and no `nbf` in the future), and it names a subject (`sub`).
//
// The tenant is the subject: a tenant is one person. tenantFromClaims() is the only code that knows
// that, so a separate tenant claim (or delegated tokens, where `act` names a service acting for the
// user) can be added here later without touching anything else.
//
// No relative imports: scripts/mint-token.ts loads this file directly with plain `node`.
import { type JWTPayload, jwtVerify, SignJWT } from 'jose';

export const TOKEN_ISSUER = 'mastra-spike';
const ALGORITHM = 'HS256';
// HS256 needs a key at least as long as its 256-bit hash to be as strong as the algorithm.
const MIN_SECRET_LENGTH = 32;

export interface TokenOptions {
  secret: string;
  issuer?: string;
}

// Who a valid token speaks for. `id` is the token's subject; `tenantId` is whose data it may use.
export interface TenantPrincipal {
  id: string;
  tenantId: string;
}

// The secret from the environment. Throws if it's missing or too short, so a misconfigured server
// fails at startup rather than accepting weak tokens.
export function secretFromEnv(env: Record<string, string | undefined> = process.env): string {
  const secret = env.AUTH_JWT_SECRET ?? '';
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`AUTH_JWT_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters (see .env.example).`);
  }
  return secret;
}

const keyFor = (secret: string) => new TextEncoder().encode(secret);

// The tenant a verified token's claims speak for, or undefined if they don't name one.
export function tenantFromClaims(claims: JWTPayload): string | undefined {
  return typeof claims.sub === 'string' && claims.sub.trim() ? claims.sub : undefined;
}

// The principal for a valid token, or null for anything else (never throws).
export async function verifyTenantToken(token: string, options: TokenOptions): Promise<TenantPrincipal | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, keyFor(options.secret), {
      algorithms: [ALGORITHM],
      issuer: options.issuer ?? TOKEN_ISSUER,
      requiredClaims: ['exp', 'sub'],
    });
    const tenantId = tenantFromClaims(payload);
    return tenantId ? { id: payload.sub!, tenantId } : null;
  } catch {
    return null;
  }
}

// A token for `sub`, for local use (scripts/mint-token.ts) and tests. Real tokens come from an
// identity provider.
export async function signTenantToken(sub: string, options: TokenOptions & { expiresIn?: string | number }): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
    .setSubject(sub)
    .setIssuer(options.issuer ?? TOKEN_ISSUER)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '4h')
    .sign(keyFor(options.secret));
}
