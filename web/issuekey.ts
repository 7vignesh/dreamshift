// A Linear (or similar) issue key at the start or end of a task title ("LIN-39: rebase …", "Fix login (LIN-12)"):
// the sidebar shows it as a badge next to the folder, not in the title text.

const LEAD = /^\s*(?:\[([A-Z][A-Z0-9]{1,6}-\d{1,6})\]\s*[:–—-]?|([A-Z][A-Z0-9]{1,6}-\d{1,6})\s*[:–—-]?)\s+(?=\S)/;
const TRAIL = /\s*(?:\(([A-Z][A-Z0-9]{1,6}-\d{1,6})\)|\[([A-Z][A-Z0-9]{1,6}-\d{1,6})\])\s*$/;

export function splitIssueKey(title: string): { title: string; key?: string } {
  const lead = LEAD.exec(title);
  if (lead) return { title: title.slice(lead[0].length), key: lead[1] ?? lead[2] };
  const trail = TRAIL.exec(title);
  if (trail && trail.index > 0) return { title: title.slice(0, trail.index), key: trail[1] ?? trail[2] };
  return { title };
}
