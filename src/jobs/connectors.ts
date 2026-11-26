// Simulated external connectors (Gmail, Google Drive) plus a per-tenant OAuth token store.
// Everything is in memory: it resets when the dev server reloads.

export type ConnectorName = 'gmail' | 'drive';
export const CONNECTORS: ConnectorName[] = ['gmail', 'drive'];

export interface Email {
  id: string;
  from: string;
  subject: string;
  body: string;
  date: string;
  archived: boolean;
}

// ---------- Token store ----------

// Default demo state: Gmail is connected, Drive is not, so the job hits a PermissionNeeded
// interrupt the first time it tries to save something to Drive.
const DEFAULT_GRANTS: Record<ConnectorName, boolean> = { gmail: true, drive: false };

const tokens = new Map<string, Record<ConnectorName, boolean>>();

function grantsFor(tenantId: string) {
  let g = tokens.get(tenantId);
  if (!g) {
    g = { ...DEFAULT_GRANTS };
    tokens.set(tenantId, g);
  }
  return g;
}

export const tokenStore = {
  has: (tenantId: string, c: ConnectorName) => grantsFor(tenantId)[c],
  grant: (tenantId: string, c: ConnectorName) => void (grantsFor(tenantId)[c] = true),
  revoke: (tenantId: string, c: ConnectorName) => void (grantsFor(tenantId)[c] = false),
  status: (tenantId: string) => ({ ...grantsFor(tenantId) }),
  reset: (tenantId: string) => void tokens.set(tenantId, { ...DEFAULT_GRANTS }),
};

// ---------- Fake Gmail ----------

const SEED: Array<Omit<Email, 'id' | 'archived' | 'date'>> = [
  { from: 'news@techweekly.example', subject: 'Tech Weekly #212: chips, chips, chips', body: 'This week: three new GPU launches and a deep dive on memory bandwidth. Unsubscribe anytime.' },
  { from: 'sam@acme-corp.example', subject: 'Q3 planning doc - comments by Friday', body: 'Hi, can you review the Q3 planning doc and leave comments by Friday? Main open question is hiring.' },
  { from: 'deals@shoply.example', subject: '48 hours only: 30% off everything', body: 'Our biggest sale of the season. Use code SAVE30 at checkout.' },
  { from: 'mum@family.example', subject: 'Sunday lunch?', body: 'Are you coming for lunch on Sunday? Dad is doing a roast. Let me know by Thursday.' },
  { from: 'billing@cloudhost.example', subject: 'Your invoice for October', body: 'Invoice #4471 for $42.10 is attached. Payment is due on the 15th.' },
  { from: 'digest@designdaily.example', subject: 'Design Daily: 10 colour palettes for autumn', body: 'Fresh palettes, a font pairing guide and a job board roundup.' },
  { from: 'priya@acme-corp.example', subject: 'Re: incident review notes', body: 'Attached are the notes from the incident review. Action items are on page 2, you own item 3.' },
  { from: 'no-reply@socialapp.example', subject: 'You have 5 new notifications', body: 'People reacted to your post. Open the app to see who.' },
  { from: 'j.doe1987@mailbox.example', subject: 'Re: the thing', body: 'Following up on the thing we discussed. Can you confirm you still want to go ahead?' },
  { from: 'events@meetup.example', subject: 'TypeScript meetup next Tuesday', body: 'Join us for talks on effect systems and monorepo tooling. RSVP required.' },
  { from: 'hr@acme-corp.example', subject: 'Action required: benefits enrolment closes soon', body: 'Benefits enrolment closes on the 30th. Please confirm your selections in the HR portal.' },
  { from: 'news@marketwatchers.example', subject: 'Morning markets briefing', body: 'Futures are flat ahead of the jobs report. Oil up 1%.' },
  { from: 'alex@friends.example', subject: 'Photos from the hike', body: 'Here are the photos from Saturday. The one at the summit is my favourite.' },
  { from: 'promo@airline.example', subject: 'Fly to Lisbon from $99', body: 'Limited seats on autumn routes. Book by Sunday.' },
  { from: 'security@bank.example', subject: 'New sign-in to your account', body: 'We noticed a new sign-in from Chrome on macOS. If this was you, no action is needed.' },
  { from: 'newsletter@cookingclub.example', subject: 'Five one-pot dinners', body: 'Easy weeknight recipes: dal, risotto, chilli, shakshuka and ramen.' },
  { from: 'unknown-sender@freemail.example', subject: 'Invoice overdue - urgent', body: 'Your invoice is overdue. Click here to pay immediately to avoid penalties.' },
  { from: 'sam@acme-corp.example', subject: 'Lunch with the new team?', body: 'The new platform team starts Monday. Want to join us for lunch on Wednesday?' },
];

const inboxes = new Map<string, Email[]>();

const seedId = (i: number) => `msg-${String(i + 1).padStart(3, '0')}`;
export const ALL_EMAIL_IDS = SEED.map((_, i) => seedId(i));

// The default inbox for manual runs: 10 emails, a mix of bulk mail to archive, mail to keep, and
// the two that need a user decision (msg-009 and msg-017). Pass 'all' to reset() for all 18, or
// a list of ids for a test fixture.
export const DEFAULT_INBOX_IDS = ['msg-001', 'msg-002', 'msg-003', 'msg-004', 'msg-005', 'msg-007', 'msg-008', 'msg-009', 'msg-011', 'msg-017'];

export type InboxSpec = string[] | 'all';

function seedInbox(spec: InboxSpec = DEFAULT_INBOX_IDS): Email[] {
  const ids = spec === 'all' ? ALL_EMAIL_IDS : spec;
  const unknown = ids.filter((id) => !ALL_EMAIL_IDS.includes(id));
  if (unknown.length) throw new Error(`Unknown email ids: ${unknown.join(', ')}`);
  if (!ids.length) throw new Error('The inbox needs at least one email');
  const now = Date.now();
  return SEED.map((e, i) => ({
    ...e,
    id: seedId(i),
    date: new Date(now - (SEED.length - i) * 36e5 * 7).toISOString().slice(0, 10),
    archived: false,
  })).filter((e) => ids.includes(e.id));
}

function inboxFor(tenantId: string) {
  let inbox = inboxes.get(tenantId);
  if (!inbox) {
    inbox = seedInbox();
    inboxes.set(tenantId, inbox);
  }
  return inbox;
}

export const gmail = {
  listInbox: (tenantId: string) => inboxFor(tenantId).filter((e) => !e.archived),
  get: (tenantId: string, id: string) => inboxFor(tenantId).find((e) => e.id === id),
  archive: (tenantId: string, id: string) => {
    const e = inboxFor(tenantId).find((x) => x.id === id);
    if (e) e.archived = true;
    return Boolean(e);
  },
  all: (tenantId: string) => inboxFor(tenantId),
  reset: (tenantId: string, spec?: InboxSpec) => void inboxes.set(tenantId, seedInbox(spec)),
};

// ---------- Fake Drive ----------

const drives = new Map<string, string[]>();

export const drive = {
  appendToDigest: (tenantId: string, line: string) => {
    const doc = drives.get(tenantId) ?? [];
    doc.push(line);
    drives.set(tenantId, doc);
    return doc.length;
  },
  digest: (tenantId: string) => drives.get(tenantId) ?? [],
  reset: (tenantId: string) => void drives.delete(tenantId),
};

// ---------- Simulated latency ----------

// Every connector call sleeps, standing in for a slow external API. It makes manual jobs take a
// while without using model tokens (tokens grow with the number of emails, not with time).
// Integration tests set it per tenant to the smallest value that still proves their point.
export const DEFAULT_LATENCY_MS = 20_000;
const latencies = new Map<string, number>();

export const simulation = {
  latencyMs: (tenantId: string) => latencies.get(tenantId) ?? DEFAULT_LATENCY_MS,
  configure: (tenantId: string, { latencyMs }: { latencyMs?: number }) => {
    if (latencyMs !== undefined) latencies.set(tenantId, Math.max(0, latencyMs));
  },
  reset: (tenantId: string) => void latencies.delete(tenantId),
};

export const latency = (tenantId: string) => {
  const ms = simulation.latencyMs(tenantId);
  return ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve();
};
