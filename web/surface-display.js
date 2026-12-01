export function surfaceDisplay(widget, { online, channels, meters, limiters }) {
  if (widget.type === "indicator" && widget.source === "online") return { value: online === true, available: true };
  let value;
  if (widget.type === "meter") value = meters.get(widget.channel)?.level_db;
  if (widget.type === "indicator" && widget.source === "clip") value = meters.get(widget.channel)?.clip;
  if (widget.type === "value") {
    value = widget.parameter === "gain" ? channels.get(widget.channel)?.gain_db : limiters.get(widget.channel)?.threshold_db;
  }
  return { value, available: online === true && (typeof value === "boolean" || Number.isFinite(value)) };
}
