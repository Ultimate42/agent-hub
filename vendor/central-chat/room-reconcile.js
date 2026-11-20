// Incremental update of the message list of a room: a new message is appended, a changed one replaces only its own node,
// everything else (and any text selection inside it) is left untouched. Pure logic (no global DOM) so it is testable.

/** Safe signature of a message and of what its node displays; null when it cannot be computed (then the node is rebuilt). */
export function messageSignature(m, extra = '') {
  try { return JSON.stringify(m) + '|' + extra; } catch { return null; }
}

/**
 * Decides, for each wanted item {key, sig}, whether the cached node can be kept.
 * cache: Map key -> { sig, node }. keepStale(node): true when the node must not be replaced now (active text selection).
 * @returns {{ node, reused: boolean, deferred: boolean }[]} in the order of `items`; node is undefined when it must be built.
 */
export function planNodes(cache, items, keepStale = () => false) {
  return items.map(({ key, sig }) => {
    const hit = key != null ? cache.get(key) : null;
    if (hit && sig != null && hit.sig === sig) return { node: hit.node, reused: true, deferred: false };
    if (hit && keepStale(hit.node)) return { node: hit.node, reused: true, deferred: true };
    return { node: undefined, reused: false, deferred: false };
  });
}

/** Makes parent's children equal to `nodes` with the fewest DOM operations: nodes already in place are not touched. */
export function syncChildren(parent, nodes) {
  const want = new Set(nodes);
  for (let c = parent.firstChild; c;) {
    const next = c.nextSibling;
    if (!want.has(c)) parent.removeChild(c);
    c = next;
  }
  let cur = parent.firstChild;
  for (const n of nodes) {
    if (cur === n) cur = cur.nextSibling;
    else parent.insertBefore(n, cur);
  }
}
