// The Mastra server's auth provider (`server.auth`). Mastra runs it before every built-in route
// (/api/*) and every custom route, unless the route is declared `requiresAuth: false`, and answers
// 401 when it returns null. Verification itself is in ./token.
//
// The tenant goes into the request context as the memory resource id (mapUserToResourceId), which
// Mastra also uses to keep each tenant's chat threads and memory to itself. See ./tenant.
import type { MastraUser } from '@mastra/core/auth';
import { getWebRequest, type MastraAuthRequest, MastraAuthProvider } from '@mastra/core/server';
import { type TenantPrincipal, type TokenOptions, verifyTenantToken } from './token';

// The built-in route families (/api/<family>/...) a tenant token may use. Their handlers keep each
// tenant to its own data through the resource id: memory threads, and agent runs and their resumes.
// Every other built-in family is closed to tenant tokens (403), because its handlers don't read the
// resource id and would show every tenant's data: e.g. /api/observability (traces) and /api/logs.
// An operator or admin claim can open them later. Custom routes (outside /api) read their tenant
// with tenantIdFrom, so they're all open to a valid token.
export const TENANT_API_FAMILIES = ['agents', 'memory'] as const;

export function tenantMayUse(path: string): boolean {
  const family = /^\/api(?:\/([^/]*))?/.exec(path);
  if (!family) return true;
  return (TENANT_API_FAMILIES as readonly string[]).includes(family[1] ?? '');
}

export class TenantJwtAuth extends MastraAuthProvider<TenantPrincipal> {
  private readonly tokenOptions: TokenOptions;

  constructor(options: TokenOptions) {
    super({ name: 'tenant-jwt', mapUserToResourceId: (user) => user.tenantId });
    this.tokenOptions = options;
  }

  async authenticateToken(token: string): Promise<TenantPrincipal | null> {
    return verifyTenantToken(token, this.tokenOptions);
  }

  // A valid token reaches the custom routes and the tenant-scoped built-in ones (TENANT_API_FAMILIES).
  async authorizeUser(user: TenantPrincipal, request: MastraAuthRequest): Promise<boolean> {
    const url = getWebRequest(request)?.url;
    return Boolean(user?.tenantId) && url !== undefined && tenantMayUse(new URL(url).pathname);
  }

  toMastraUser(user: TenantPrincipal): MastraUser {
    return { id: user.id };
  }
}
