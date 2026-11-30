// The ConnectorsStore interface: state of the simulated connectors, per tenant (the Gmail inbox, the
// Drive "Inbox digest" document, OAuth tokens, and the simulated latency). Two adapters implement it:
// Postgres for the app (postgres.ts; state survives restarts), in memory for unit tests (in-memory.ts).
// Both are held to the same contract (store.contract.ts).
//
// A tenant is seeded with the defaults (10 emails, 20s latency, Gmail connected, Drive not) the
// first time it is used (safe when two first uses race), and re-seeded by reset().
import type { ConnectorName, Email, InboxSpec } from '../fixtures';

export interface ConnectorsState {
  emails: Array<{ id: string; archived: boolean; kept: boolean }>;
  digest: string[];
  tokens: Record<ConnectorName, boolean>;
  toolLatencyMs: number;
}

// An email, and whether it has been handled: archived, or kept (it has a line in the digest).
export type EmailStatus = Email & { kept: boolean };

export interface InboxSummary {
  archivedCount: number;
  // Kept and not archived.
  keptCount: number;
  digest: string[];
}

export interface ConnectorsStore {
  reset(tenantId: string, options?: { emails?: InboxSpec; latencyMs?: number }): Promise<void>;
  // The first email still in the inbox that hasn't been handled (archived, or kept in the digest).
  nextUnhandled(tenantId: string): Promise<{ email: Email; remaining: number } | null>;
  getEmail(tenantId: string, id: string): Promise<EmailStatus | undefined>;
  summary(tenantId: string): Promise<InboxSummary>;
  archive(tenantId: string, id: string): Promise<void>;
  // Adds a digest line for the email. A repeat with the same idempotency key adds nothing.
  keep(tenantId: string, emailId: string, line: string, idempotencyKey: string): Promise<void>;
  hasToken(tenantId: string, connector: ConnectorName): Promise<boolean>;
  setToken(tenantId: string, connector: ConnectorName, granted: boolean): Promise<void>;
  latencyMs(tenantId: string): Promise<number>;
  state(tenantId: string): Promise<ConnectorsState>;
}
