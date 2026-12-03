export function surfaceDisplay(widget, { online, channels, meters, limiters, valueFor }) {
  if (widget.type === "indicator" && widget.source === "online") return { value: online === true, available: true };
  let value;
  if (widget.type === "meter") value = meters.get(widget.channel)?.level_db;
  if (widget.type === "indicator" && widget.source === "clip") value = meters.get(widget.channel)?.clip;
  if (widget.type === "value") {
    if (valueFor) value = valueFor(widget);
    else if (widget.parameter === "gain") value = channels.get(widget.channel)?.gain_db;
    else if (widget.parameter === "limiter-threshold") value = limiters.get(widget.channel)?.threshold_db;
  }
  return { value, available: online === true && (typeof value === "boolean" || Number.isFinite(value)) };
}

export function createSurfaceReadCache({ readStructured, isCurrent, notify }) {
  const reads = new Map();
  function remember(key, data, revision) {
    reads.set(key, { data, revision, at: performance.now(), pending: false });
  }
  function read({ key, operation, params }, revision, { periodic = false } = {}) {
    const previous = reads.get(key);
    const now = performance.now();
    const same = previous && previous.revision === revision;
    if (same && (previous.pending || (!periodic && previous.data !== undefined) || now - previous.at < 4000)) {
      return previous.data;
    }
    const record = { revision, pending: true, at: now, data: same ? previous.data : undefined };
    reads.set(key, record);
    const finish = data => {
      if (reads.get(key) !== record) return;
      if (!isCurrent()) { reads.delete(key); return; }
      remember(key, data, revision);
      notify();
    };
    void readStructured(operation, params).then(finish, () => finish(undefined));
    return record.data;
  }
  return { read, remember, clear: () => reads.clear() };
}
