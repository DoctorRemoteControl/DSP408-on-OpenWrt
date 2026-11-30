// Both the browser console and the local MCP host bind these operations to their selected DSP.
const channelId = /^(In[A-D]|Out[1-8])$/;
const modeId = /^(bypass|(?:bw|bs)(?:6|12|18|24|30|36|42|48)|lr(?:12|24|36|48))$/;
const minHz = 19.686266, maxHz = 20160;
const frequencyStep = 1.023373891996775;
const invalidCall = "Invalid assistant tool or arguments.";
const unavailable = "Unavailable for this device connection";
const stale = "DSP settings changed. Review the current values before applying again.";
const unconfirmed = "The response did not confirm the requested crossover";

function validFrequency(hz) {
  return Number.isFinite(hz) && hz >= minHz && hz <= maxHz;
}

function filterValue(filter) {
  // The router rounds its JSON readback to two decimal places.
  if (!Number.isFinite(filter?.frequency_hz) || filter.frequency_hz < minHz - 0.005 ||
      filter.frequency_hz > maxHz + 0.005 || typeof filter.mode !== "string" || !modeId.test(filter.mode)) return null;
  return { frequency_hz: filter.frequency_hz, mode: filter.mode };
}

function matchesRequested(actual, desired) {
  if (!actual || actual.mode !== desired.mode) return false;
  const position = 170 + Math.log(desired.frequency_hz / 1000) / Math.log(frequencyStep);
  const word = Math.ceil(position - 0.5);
  const hz = 1000 * frequencyStep ** (word - 170);
  return Math.abs(actual.frequency_hz - hz) <= 0.005001 || actual.frequency_hz === desired.frequency_hz;
}

function sameFilter(left, right) {
  return Boolean(left && right && left.mode === right.mode && left.frequency_hz === right.frequency_hz);
}

function exactKeys(object, keys) {
  return object !== null && typeof object === "object" && !Array.isArray(object) &&
    Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
}

function linkState(links, channel) {
  if (!Array.isArray(links)) return "unknown";
  const matches = links.filter(row => row?.channel === channel);
  if (matches.length !== 1) return "unknown";
  const { state, owner, members } = matches[0];
  if (state === "independent" && owner === null && Array.isArray(members) && !members.length) return state;
  if (state === "linked" && Array.isArray(members) && members.length > 1 && members[0] === owner && members.includes(channel)) return state;
  return "unknown";
}

function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function createAssistantDevice({ status, capabilities, read, canRead, canWrite, identity, queue,
  postSetting, createId = randomId, translate = text => text }) {
  let pending;
  function fail(code, message, ...args) {
    throw Object.assign(new Error(translate(message, ...args)), { code });
  }

  async function deviceStatus() {
    const data = await status();
    if (typeof data?.firmware !== "string" || !data.firmware.trim() || !Array.isArray(data.channels) ||
        !data.channels.length || data.channels.some(c => typeof c?.id !== "string" || !channelId.test(c.id)) ||
        new Set(data.channels.map(c => c.id)).size !== data.channels.length) fail("device_error", "Incomplete response from the DSP");
    return { firmware: data.firmware, channels: data.channels.map(({ id, name }) => ({ id, name: typeof name === "string" ? name : "" })) };
  }

  async function readChecked(firmware, operation, query) {
    if (!canRead(operation, query?.channel)) fail("unavailable", unavailable);
    const result = await read(operation, query);
    if (result?.firmware !== firmware) fail("stale", "The DSP firmware has changed");
    return result;
  }

  async function snapshot(current, selected) {
    const { firmware } = current;
    const data = await readChecked(firmware, "crossovers-json");
    const channels = [];
    let links;
    for (const bank of ["inputs", "outputs"]) {
      if (data[bank] === undefined) continue;
      if (!Array.isArray(data[bank])) fail("device_error", "Incomplete response from the DSP");
      const records = data[bank].filter(row => current.channels.some(c => c.id === row?.channel) &&
        canRead("crossovers-json", row.channel) && (!selected || selected === row.channel));
      if (!records.length) continue;
      const key = bank === "inputs" ? "input_links" : "output_links";
      if (data[key] === undefined && canRead("links-json")) {
        links ??= await readChecked(firmware, "links-json");
      }
      for (const record of records) {
        const channel = record.channel;
        if (channels.some(row => row.channel === channel) || channel.startsWith("In") !== (bank === "inputs")) fail("device_error", "Incomplete response from the DSP");
        let path = "iir", modeVersion;
        if (firmware.startsWith("FIR") && bank === "outputs") {
          path = "unknown";
          if (canRead("fir-mode-json", channel)) {
            const mode = await readChecked(firmware, "fir-mode-json", { channel });
            if (mode.channel !== channel || !["iir", "fir"].includes(mode.mode)) fail("device_error", "Invalid FIR/IIR mode for {0}", channel);
            path = mode.mode;
            modeVersion = mode.settings_version;
          }
        }
        channels.push({ channel, hp: filterValue(record.hp), lp: filterValue(record.lp),
          link: linkState(data[key] ?? links?.[bank], channel), signal_path: path, record, modeVersion });
      }
    }
    if (!channels.length) fail("unavailable", unavailable);
    return { firmware, channels, version: data.settings_version };
  }

  async function review(args) {
    const source = identity();
    const current = await deviceStatus();
    const cap = await capabilities();
    const { firmware } = current;
    if (!source || cap?.firmware !== firmware) fail("stale", "The DSP firmware has changed");
    const allowed = cap.write_channels?.["--set-crossover"];
    if (!canWrite("crossover") || !Array.isArray(allowed) ||
        !allowed.includes(args.channel) || !canRead("crossovers-json", args.channel)) fail("read_only", "Read-only");
    const { channels: [row], version } = await snapshot(current, args.channel);
    if (typeof version !== "string" || !/^[1-9][0-9]{0,18}$/.test(version)) fail("unavailable", "The DSP settings snapshot is unavailable");
    if (!row.hp || !row.lp || row.record[args.pass].writable !== undefined && row.record[args.pass].writable !== true) fail("read_only", "Read-only");
    if (row.link !== "independent" || row.signal_path !== "iir")
      fail("linked_or_fir", "Crossover changes require an independent channel with the IIR path active.");
    if (identity() !== source || !canWrite("crossover")) fail("stale", stale);
    return { firmware, source, version, row };
  }

  async function call(name, args) {
    if (name === "dsp_status" || name === "dsp_read_crossovers") {
      if (!exactKeys(args, [])) fail("invalid_arguments", invalidCall);
      return queue(async () => {
        const source = identity();
        const current = await deviceStatus();
        if (identity() !== source) fail("stale", stale);
        if (name === "dsp_status") return current;
        const { firmware, channels } = await snapshot(current);
        if (identity() !== source) fail("stale", stale);
        return { firmware, channels: channels.map(({ channel, hp, lp, link, signal_path }) => ({ channel, hp, lp, link, signal_path })) };
      });
    }
    if (name !== "dsp_propose_crossover" || !exactKeys(args, ["channel","pass","frequency_hz","mode"]) ||
        typeof args.channel !== "string" || !channelId.test(args.channel) || !["hp","lp"].includes(args.pass) || !validFrequency(args.frequency_hz) ||
        typeof args.mode !== "string" || !modeId.test(args.mode)) fail("invalid_arguments", invalidCall);
    const { channel, pass, frequency_hz, mode } = args;
    return queue(async () => {
      const checked = await review({channel, pass});
      const proposal = { proposal_id: createId(), firmware: checked.firmware, channel, pass,
        original: checked.row[pass], desired: { frequency_hz, mode } };
      pending = { checked, proposal };
      return { ...proposal, original: { ...proposal.original }, desired: { ...proposal.desired },
        filters: { hp: { ...checked.row.hp }, lp: { ...checked.row.lp } } };
    });
  }

  async function apply(requested) {
    return queue(async () => {
      const { checked, proposal } = pending ?? {};
      if (!proposal || requested?.proposal_id !== proposal.proposal_id || requested.firmware !== proposal.firmware ||
          requested.channel !== proposal.channel || requested.pass !== proposal.pass ||
          !sameFilter(requested.original, proposal.original) || !sameFilter(requested.desired, proposal.desired) ||
          !sameFilter(requested.filters?.hp, checked.row.hp) || !sameFilter(requested.filters?.lp, checked.row.lp))
        fail("stale", "This crossover proposal has expired. Request a new proposal.");
      pending = undefined;
      const { channel, pass, firmware, desired } = proposal;
      const other = pass === "hp" ? "lp" : "hp";
      const latest = await review({channel, pass});
      if (latest.source !== checked.source || latest.version !== checked.version || firmware !== latest.firmware ||
          latest.row.modeVersion !== checked.row.modeVersion || !sameFilter(latest.row[pass], proposal.original) ||
          !sameFilter(latest.row[other], checked.row[other])) fail("stale", stale);
      const confirmation = await postSetting("crossover", channel, [pass, desired.frequency_hz, desired.mode], checked.version);
      const acknowledged = confirmation?.acknowledgedOnly === true;
      const message = acknowledged ? "DSP acknowledged the change · Verification failed" : unconfirmed;
      if (identity() !== checked.source || (!acknowledged && confirmation?.channel !== channel)) fail("device_error", message);
      let result;
      try { result = await readChecked(firmware, "crossovers-json"); }
      catch (error) { if (acknowledged) fail("device_error", message); throw error; }
      const rows = (channel.startsWith("In") ? result.inputs : result.outputs)?.filter(row => row?.channel === channel);
      if (identity() !== checked.source || rows?.length !== 1) fail("device_error", message);
      const actual = filterValue(rows[0][pass]);
      if (acknowledged || !matchesRequested(actual, desired) || !sameFilter(filterValue(confirmation[pass]), actual) ||
          !sameFilter(filterValue(confirmation[other]), checked.row[other]) || !sameFilter(filterValue(rows[0][other]), checked.row[other])) {
        const error = new Error(translate(message));
        if (actual) error.actual = actual;
        throw error;
      }
      return { channel, pass, actual, firmware };
    });
  }

  return { call, apply };
}
