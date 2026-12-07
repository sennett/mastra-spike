// Where the tenant lives in a request context, for HTTP requests and agent runs alike.
//
// It's the memory resource id (MASTRA_RESOURCE_ID_KEY), because:
// - only trusted server code can set it: Mastra drops it from request bodies and query params, so a
//   client can't choose its tenant (a plain key such as `tenantId` would be copied from the body);
// - the auth provider sets it from the verified token (mapUserToResourceId), and Mastra then scopes
//   chat threads and memory to it;
// - durable runs keep it when they checkpoint (unlike the user keys), so a run recovered after a
//   restart still knows its tenant.
// A tenant is one person, so tenant and memory resource are the same thing. If they ever differ,
// only this file changes.
import { MASTRA_RESOURCE_ID_KEY } from '@mastra/core/request-context';

// Anything with a get(): a RequestContext, or a Map in tests.
type ContextLike = { get(key: string): unknown };

// The tenant this request or run acts for. Throws if there is none: every route behind auth and every
// run started for a tenant has one, so a missing tenant is a bug, never a reason to pick a default.
export function tenantIdFrom(requestContext: ContextLike | undefined): string {
  const tenantId = requestContext?.get(MASTRA_RESOURCE_ID_KEY);
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('No tenant in the request context.');
  return tenantId;
}

// Request-context entries for a run started for a tenant without an HTTP request (e.g. a job's run).
export function tenantContextEntries(tenantId: string): [string, string][] {
  return [[MASTRA_RESOURCE_ID_KEY, tenantId]];
}
