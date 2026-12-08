// The auth domain's public interface: the only module other domains may import.
//
// - TenantJwtAuth: the server's auth provider (`server.auth`). It checks every request's bearer token.
// - tenantIdFrom(): the tenant of a request or run, read from its request context.
// - tenantContextEntries(): the same, for runs started without a request.
// - PAGE_AUTH_SCRIPT: the browser side, for the server's public HTML pages: sends the token from
//   the page's URL fragment with every call.
// Tokens themselves are verified in ./token, and nowhere else.
import { TenantJwtAuth } from './provider';
import { secretFromEnv } from './token';

export { TenantJwtAuth } from './provider';
export { tenantContextEntries, tenantIdFrom } from './tenant';
export { signTenantToken, type TenantPrincipal } from './token';
export { PAGE_AUTH_SCRIPT } from './ui';

// The provider for this server, with the secret from AUTH_JWT_SECRET. Throws if it isn't set.
// Pass the server's apiPrefix if it sets one, so the provider knows which routes are built in.
export const tenantAuthFromEnv = (options: { apiPrefix?: string } = {}) =>
  new TenantJwtAuth({ secret: secretFromEnv(), ...options });
