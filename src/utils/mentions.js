// Detect "@Name" mentions; names may contain spaces, parentheses, accents.
export function isMentioned(content, name) {
  if (typeof content !== 'string' || typeof name !== 'string' || !name) return false;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`@${esc}(?![\\p{L}\\p{N}_])`, 'iu').test(content);
}

// Member aliases (rename transition). HUB_MEMBER_ALIASES="Current=Former,Other=OtherFormer": each pair names
// ONE member under two names; both directions, case-insensitive. Unset = no alias, strictly one name per member.
function aliasGroups(raw = process.env.HUB_MEMBER_ALIASES) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw.split(',')
    .map(pair => pair.split('=').map(s => s.trim()).filter(Boolean))
    .filter(g => g.length >= 2);
}

/** Every name a member answers to: its own name first, then its aliases (from HUB_MEMBER_ALIASES). */
export function namesOf(member) {
  const name = typeof member === 'string' ? member : member?.name;
  if (typeof name !== 'string' || !name) return [];
  const key = name.trim().toLowerCase();
  const out = [name];
  for (const group of aliasGroups()) {
    if (!group.some(n => n.toLowerCase() === key)) continue;
    for (const n of group) if (!out.some(o => o.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  return out;
}

/** Is `content` addressed (@Name) to the member under any of its names? */
export function isMentionedAny(content, member) {
  return namesOf(member).some(n => isMentioned(content, n));
}

/** Does `name` (an author) designate this member, under any of its names? */
export function isOneOfNames(name, member) {
  const n = String(name || '').trim().toLowerCase();
  return !!n && namesOf(member).some(x => x.trim().toLowerCase() === n);
}
