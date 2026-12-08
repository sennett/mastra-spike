// The auth domain's test interface, for tests only (lint:deps refuses it to non-test files, and the
// server never imports it, so vitest and @mastra/deployer stay out of its bundle).
//
// - authedTestServer(routes, { apiPrefix, agents }): the routes (and agents) on a real Mastra server
//   behind this domain's provider, and
//   call(method, path, { tenant, body }), which sends a token for `tenant` when one is given.
// - expectEveryRouteNeedsAToken(routes, publicPaths): each route refuses a request without a token
//   with 401, and only `publicPaths` are public (200).
import type { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import type { ApiRoute } from '@mastra/core/server';
import { createHonoServer } from '@mastra/deployer/server';
import { expect } from 'vitest';
import { TenantJwtAuth } from './provider';
import { signTenantToken } from './token';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';

export type TestCall = (
  method: string,
  path: string,
  options?: { tenant?: string; body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; json: () => Promise<any> }>;

export const testTokenFor = (tenant: string) => signTenantToken(tenant, { secret: SECRET });

export async function authedTestServer(
  routes: ApiRoute[] = [],
  { apiPrefix, agents }: { apiPrefix?: string; agents?: Record<string, Agent> } = {},
): Promise<TestCall> {
  const mastra = new Mastra({
    logger: false,
    agents,
    server: { apiPrefix, auth: new TenantJwtAuth({ secret: SECRET, apiPrefix }), apiRoutes: routes },
  });
  const app = await createHonoServer(mastra, { tools: {} });
  return async (method, path, { tenant, body, headers = {} } = {}) => {
    const all: Record<string, string> = { 'content-type': 'application/json', ...headers };
    if (tenant) all.authorization = `Bearer ${await testTokenFor(tenant)}`;
    const res = await app.request(path, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: () => res.json() as Promise<any> };
  };
}

// `pathFor` fills a route's parameters (e.g. :id) with any value: auth runs before the handler.
export async function expectEveryRouteNeedsAToken(
  routes: ApiRoute[],
  publicPaths: string[],
  pathFor: (path: string) => string = (path) => path.replace(/:[^/]+/g, 'x'),
) {
  const call = await authedTestServer(routes);
  for (const route of routes) {
    const { status } = await call(route.method, pathFor(route.path));
    expect(status, `${route.method} ${route.path}`).toBe(publicPaths.includes(route.path) ? 200 : 401);
  }
  expect(routes.filter((r) => r.requiresAuth === false).map((r) => r.path)).toEqual(publicPaths);
}
