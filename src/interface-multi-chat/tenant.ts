// The one tenant of this POC. Defined once, here, by the domain that faces the user; the server's
// composition root (index.ts) passes it to the other domains' routes, and the chat tools pass it on
// every call to the Job Executor.
export const DEMO_TENANT = 'demo-tenant';
