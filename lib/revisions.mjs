// Each device increments its own counter on a local edit. An old peer can
// reconnect after several intervening syncs without rolling anyone back.
export function mergeClocks(revisions) {
  const clock = {};
  for (const { clock: counts } of revisions) {
    for (const [id, count] of Object.entries(counts)) clock[id] = Math.max(count, clock[id] ?? 0);
  }
  return clock;
}

export function revision(device, machine, hash, version, parents = []) {
  const clock = mergeClocks(parents);
  clock[device] = (clock[device] ?? 0) + 1;
  // A peer can edit the chosen copy before it hears about a resolution.
  // Keep its content parent in addition to its causal counters.
  const base = parents.length === 1 ? parents[0].hash : null;
  return { hash, version, clock, machine, base, changed: new Date().toISOString() };
}

function succeeds(a, b) {
  return (
    Object.keys(b.clock).every((id) => (a.clock[id] ?? 0) >= b.clock[id]) &&
    Object.keys(a.clock).some((id) => a.clock[id] > (b.clock[id] ?? 0))
  );
}

export function heads(candidates) {
  // Drop older revisions before coalescing identical independent edits.
  const unique = new Map();
  for (const item of candidates) {
    if (candidates.some((other) => succeeds(other, item))) continue;
    const prev = unique.get(item.hash);
    unique.set(item.hash, prev ? { ...prev, clock: mergeClocks([prev, item]) } : item);
  }
  const live = [...unique.values()];
  if (live.length === 2) {
    const next = live.find((r) => live.some((other) => r.base === other.hash && other.base !== r.hash));
    if (next) return [{ ...next, clock: mergeClocks(live) }];
  }
  return live;
}
