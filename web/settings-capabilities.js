// The standalone C50 console serves the full FIR408 profile. Its light meter page
// and link-only installation have separate entry points.
export function routerFir(device) {
  return !device.host && !device.linkEditorOnly && (device.firmware === "FIR408 V0113P" ||
    (!device.firmware && device.cachedSettings));
}

export function canReadFirBackup(device, channel) {
  if (device.host) return device.canRead("fir-backup", channel);
  return routerFir(device) && device.firmware === "FIR408 V0113P" && ["InA", "InB", "Out8"].includes(channel);
}

export function hasScalar(device, channel, op, key, channels = device.channels) {
  if (!device.host) return !device.linkEditorOnly;
  const readable = device.readChannels?.[op];
  if (Array.isArray(readable)) return readable.includes(channel);
  const writable = device.capabilities?.write_channels?.["--set-" + op] ?? [];
  if (writable.includes(channel)) return true;
  // Hosts without scalar-specific read flags return null for unavailable values.
  // Retain a missing value as unknown when other inputs/outputs in its bank report it.
  const bank = device.inputIds.includes(channel) ? device.inputIds : device.outputIds;
  return bank.some(id => channels.get(id)?.[key] != null);
}

export function hasDiagnostics(device) {
  return !device.host || ["names", "channels", "clip", "test-tone", "mini-links-json", "dump",
    "fir-window", "fir-backup"].some(op => device.canRead(op)) ||
    ["refresh-settings", "fir-export"].some(op => device.canWriteOp(op));
}
