// The Mastra server's auth provider (`server.auth`). Mastra runs it before every built-in route
// (/api/*) and every custom route, unless the route is declared `requiresAuth: false`, and answers
// 401 when it returns null. Verification itself is in ./token.
//
// The tenant goes into the request context as the memory resource id (mapUserToResourceId), which
// Mastra also uses to keep each tenant's chat threads and memory to itself. See ./tenant.
import type { MastraUser } from '@mastra/core/auth';
import { MastraAuthProvider } from '@mastra/core/server';
import { type TenantPrincipal, type TokenOptions, verifyTenantToken } from './token';

export class TenantJwtAuth extends MastraAuthProvider<TenantPrincipal> {
  private readonly tokenOptions: TokenOptions;

  constructor(options: TokenOptions) {
    super({ name: 'tenant-jwt', mapUserToResourceId: (user) => user.tenantId });
    this.tokenOptions = options;
  }

  async authenticateToken(token: string): Promise<TenantPrincipal | null> {
    return verifyTenantToken(token, this.tokenOptions);
  }

  // Every valid token is allowed in; what it can reach is decided by its tenant.
  async authorizeUser(user: TenantPrincipal): Promise<boolean> {
    return Boolean(user?.tenantId);
  }

  toMastraUser(user: TenantPrincipal): MastraUser {
    return { id: user.id };
  }
}
