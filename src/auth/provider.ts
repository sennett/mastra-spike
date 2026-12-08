// The Mastra server's auth provider (`server.auth`). Mastra runs it before every built-in route
// (/api/*) and every custom route, unless the route is declared `requiresAuth: false`, and answers
// 401 when it returns null. Verification itself is in ./token.
//
// The tenant goes into the request context as the memory resource id (mapUserToResourceId), which
// Mastra also uses to keep each tenant's chat threads and memory to itself. See ./tenant.
import type { MastraUser } from '@mastra/core/auth';
import { getWebRequest, type MastraAuthRequest, MastraAuthProvider } from '@mastra/core/server';
import { type TenantPrincipal, type TokenOptions, verifyTenantToken } from './token';

// The built-in routes (under the server's apiPrefix, /api by default) a tenant token may use. Their
// handlers keep each tenant to its own data through the resource id (mapUserToResourceId):
// - memory: every handler reads the thread or resource from the request's resource id.
// - agents: only reading the agent and running it: list and get, generate, stream and resume-stream
//   (the run is checked against the token's tenant). The rest of /agents changes the agent every
//   tenant shares (its model, its instructions) or isn't checked per tenant, so it's closed.
// Every other built-in route is closed to tenant tokens (403), because its handlers don't read the
// resource id: e.g. /observability (traces) and /logs would show every tenant's data. An operator
// or admin claim can open them later. Outside the prefix are our custom routes, which read their
// tenant with tenantIdFrom and are all open to a valid token, and Mastra's few open routes (Studio's
// shell, /health, and the dev server's restart route: see AGENTS.md).
const TENANT_API_ROUTES: Array<[method: string, path: RegExp]> = [
  ['*', /^\/memory(\/|$)/],
  ['GET', /^\/agents$/],
  ['GET', /^\/agents\/[^/]+$/],
  ['POST', /^\/agents\/[^/]+\/(generate|stream|resume-stream)$/],
];

export const DEFAULT_API_PREFIX = '/api';

export function tenantMayUse(method: string, path: string, apiPrefix = DEFAULT_API_PREFIX): boolean {
  const prefix = apiPrefix.replace(/\/+$/, '');
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return true;
  const rest = path.slice(prefix.length);
  return TENANT_API_ROUTES.some(([m, re]) => (m === '*' || m === method.toUpperCase()) && re.test(rest));
}

export interface TenantAuthOptions extends TokenOptions {
  // The server's apiPrefix (`server.apiPrefix`): where Mastra mounts its built-in routes.
  apiPrefix?: string;
}

export class TenantJwtAuth extends MastraAuthProvider<TenantPrincipal> {
  private readonly tokenOptions: TokenOptions;
  private readonly apiPrefix: string;

  constructor({ apiPrefix = DEFAULT_API_PREFIX, ...tokenOptions }: TenantAuthOptions) {
    // Mastra protects only /api/* by default, whatever the server's apiPrefix: protect the real one.
    super({ name: 'tenant-jwt', mapUserToResourceId: (user) => user.tenantId, protected: [`${apiPrefix.replace(/\/+$/, '')}/*`] });
    this.tokenOptions = tokenOptions;
    this.apiPrefix = apiPrefix;
  }

  async authenticateToken(token: string): Promise<TenantPrincipal | null> {
    return verifyTenantToken(token, this.tokenOptions);
  }

  // A valid token reaches the custom routes and the tenant-scoped built-in ones (TENANT_API_ROUTES).
  async authorizeUser(user: TenantPrincipal, request: MastraAuthRequest): Promise<boolean> {
    const req = getWebRequest(request);
    if (!user?.tenantId || !req) return false;
    return tenantMayUse(req.method, new URL(req.url).pathname, this.apiPrefix);
  }

  toMastraUser(user: TenantPrincipal): MastraUser {
    return { id: user.id };
  }
}
