// What each job tool reads and writes, by resource. The executor uses this to decide whether two
// jobs can conflict: they do if they share a resource and at least one of them writes to it.
// Read/read is always safe. Read/write still matters: the reader sees data change under it.
//
// "Writes" include side effects that change nothing in a data store but are visible outside the
// job: asking the user a question takes the user's attention, and two jobs asking the same
// question about the same email is a conflict too.
//
// Kept in its own file (no imports) so the executor can use it without importing the tools,
// which import the executor.

export interface ToolAccess {
  reads: string[];
  writes: string[];
}

export const TOOL_ACCESS: Record<string, ToolAccess> = {
  next_email: { reads: ['gmail:inbox'], writes: [] },
  process_email: { reads: ['gmail:inbox'], writes: ['gmail:inbox', 'drive:inbox-digest'] },
  ask_clarification: { reads: ['gmail:inbox'], writes: ['user:questions'] },
};

// A tool with no declaration is assumed to write to a resource of its own name: unknown tools are
// treated as unsafe, but only conflict with jobs that use the same tool.
export function accessFor(toolNames: string[], table: Record<string, ToolAccess> = TOOL_ACCESS): ToolAccess {
  const reads = new Set<string>();
  const writes = new Set<string>();
  for (const name of toolNames) {
    const a = table[name] ?? { reads: [], writes: [`tool:${name}`] };
    a.reads.forEach((r) => reads.add(r));
    a.writes.forEach((w) => writes.add(w));
  }
  return { reads: [...reads], writes: [...writes] };
}

// Resources where the two jobs conflict, with who writes, e.g. "gmail:inbox (both write)".
export function conflicts(a: ToolAccess, b: ToolAccess): string[] {
  const resources = new Set([...a.reads, ...a.writes, ...b.reads, ...b.writes]);
  const out: string[] = [];
  for (const r of resources) {
    const aw = a.writes.includes(r);
    const bw = b.writes.includes(r);
    const aTouches = aw || a.reads.includes(r);
    const bTouches = bw || b.reads.includes(r);
    if (!aTouches || !bTouches || (!aw && !bw)) continue;
    out.push(`${r} (${aw && bw ? 'both write' : aw ? 'new job writes, active job reads' : 'active job writes, new job reads'})`);
  }
  return out;
}
