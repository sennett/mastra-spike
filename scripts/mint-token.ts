// Mints a bearer token for local use, signed with AUTH_JWT_SECRET from .env, and prints it with
// ready-made links to the pages and Studio. Real tokens come from an identity provider.
//
//   npm run token                      # for demo-tenant (the data the app used before auth)
//   npm run token -- alice             # for the tenant "alice" (a tenant is one person: the token's sub)
//   npm run token -- alice --token-only   # just the token, for scripts
import { secretFromEnv, signTenantToken } from '../src/auth/token.ts';

const args = process.argv.slice(2);
const tokenOnly = args.includes('--token-only');
const sub = args.find((a) => !a.startsWith('--')) ?? 'demo-tenant';
const base = process.env.APP_URL ?? 'http://localhost:4111';

const token = await signTenantToken(sub, { secret: secretFromEnv(), expiresIn: '8h' });

if (tokenOnly) {
  console.log(token);
} else {
  console.log(`Token for tenant "${sub}" (valid 8 hours):\n\n${token}\n`);
  console.log(`Jobs page:       ${base}/jobs-ui#token=${token}`);
  console.log(`Connectors page: ${base}/connectors-ui#token=${token}`);
  console.log(`Studio:          ${base}/?auth_header=${encodeURIComponent(`Bearer ${token}`)}`);
  console.log(`curl:            curl -H 'Authorization: Bearer ${token}' ${base}/jobs-executor/state`);
}
