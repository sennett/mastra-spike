// Seed data and defaults for the simulated connectors (Gmail, Google Drive). State itself lives in
// the connectors store (Postgres in the app, in memory in unit tests).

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

// Default demo state: Gmail is connected, Drive is not, so a job hits a permission interrupt the
// first time it tries to save something to Drive.
export const DEFAULT_GRANTS: Record<ConnectorName, boolean> = { gmail: true, drive: false };

// Every connector call sleeps, standing in for a slow external API. It makes manual jobs take a
// while without using model tokens. Integration tests set it to the smallest value that proves
// their point.
export const DEFAULT_LATENCY_MS = 20_000;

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

const seedId = (i: number) => `msg-${String(i + 1).padStart(3, '0')}`;
export const ALL_EMAIL_IDS = SEED.map((_, i) => seedId(i));

// The default inbox for manual runs: 10 emails, a mix of bulk mail to archive, mail to keep, and
// the two that need a user decision (msg-009 and msg-017). Pass 'all' for all 18, or a list of ids.
export const DEFAULT_INBOX_IDS = ['msg-001', 'msg-002', 'msg-003', 'msg-004', 'msg-005', 'msg-007', 'msg-008', 'msg-009', 'msg-011', 'msg-017'];

export type InboxSpec = string[] | 'all';

// The emails for an inbox spec, in inbox order. Throws on unknown ids or an empty inbox.
export function seedEmails(spec: InboxSpec = DEFAULT_INBOX_IDS, now = Date.now()): Email[] {
  const ids = spec === 'all' ? ALL_EMAIL_IDS : spec;
  const unknown = ids.filter((id) => !ALL_EMAIL_IDS.includes(id));
  if (unknown.length) throw new Error(`Unknown email ids: ${unknown.join(', ')}`);
  if (!ids.length) throw new Error('The inbox needs at least one email');
  return SEED.map((e, i) => ({
    ...e,
    id: seedId(i),
    date: new Date(now - (SEED.length - i) * 36e5 * 7).toISOString().slice(0, 10),
    archived: false,
  })).filter((e) => ids.includes(e.id));
}

// Senders the user knows, and senders that are obviously bulk mail. Anything else needs a human
// decision: a connector policy the job agent is told about through next_email.
const KNOWN_DOMAINS = ['acme-corp.example', 'family.example', 'friends.example', 'bank.example', 'cloudhost.example'];
const BULK_PREFIXES = ['news', 'deals', 'digest', 'no-reply', 'promo', 'newsletter', 'events'];

export function needsUserDecision(from: string) {
  const [local, domain] = from.split('@');
  return !KNOWN_DOMAINS.includes(domain) && !BULK_PREFIXES.some((p) => local.startsWith(p));
}
