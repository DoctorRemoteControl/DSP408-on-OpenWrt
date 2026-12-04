import assert from "node:assert/strict";
import test from "node:test";

const adapter = new URL("../web/console-adapter.js", import.meta.url);
const ready = body => new Response(JSON.stringify(body));
const tcpChannels = ["InA", "InB", "Out1", "Out2", "Out3", "Out4"].map(id => ({ id, level_db: -12 }));
const usbChannels = ["InA", "InB", "InC", "InD", "Out1", "Out2", "Out3", "Out4"].map(id => ({ id, level_db: -27 }));

async function makeHost(t, { readOnly = false, singleDevice = false, offline = false, faderGuard = false, extendedGuard = false, compact = false } = {}) {
  const calls = [];
  const devices = [{ id: "amp", label: "Rack amplifier", transport: "tcp" },
    { id: "mini", label: "Stage Mini", transport: "usb" }];
  t.mock.method(globalThis, "fetch", (url, options) => {
    const [, id, op = ""] = new URL(url, "https://router/").pathname.split("/devices").at(-1).split("/");
    calls.push({ id, op, options });
    if (options.method === "GET") assert.equal(options.body, undefined);
    if (!id) return ready({ devices: singleDevice ? devices.slice(0, 1) : devices });
    if (offline && (op === "status" || op === "live-meters")) {
      return new Response(JSON.stringify({ error: "DSP offline" }), { status: 503 });
    }
    if (!op) return ready({ write_enabled: !readOnly,
      read: { "presets-json": {}, "active-preset-slot": {}, "crossovers-json": {}, "peq-json": {}, "fir-backup": {} },
      write: { gain: faderGuard ? { optional_form: ["settings_version", "readback", "fader_guard"] } : {},
        peq: extendedGuard ? { optional_form: ["settings_version", "fader_guard", "fader_target"] } : {},
        "preset-recall": {}, "preset-store": {} } });
    if (op === "capabilities" && id === "amp" && !compact && (faderGuard || extendedGuard)) {
      return ready({ firmware: "FIR408 V0113P", write_channels: { "--set-gain": ["Out1"], "--set-peq": ["Out1"] } });
    }
    if (op === "capabilities") return ready({ firmware: "4x4MINI V010", preset_write: !readOnly, preset_slots: ["F00", "U01"],
      write_channels: { "--set-gain": [], "--set-mute": [] } });
    if (op === "presets-json") return ready({ firmware: "4x4MINI V010", active_name: "Stage",
      slots: [{ slot: "U01", name: "Stage", available: true }, { slot: "U02", name: "", available: false }] });
    if (op === "active-preset-slot") return ready({ firmware: "4x4MINI V010", slot: "U01" });
    if (options.method === "POST") return ready({ ok: true });
    const fir = id === "amp" && !compact && (faderGuard || extendedGuard);
    return ready({ firmware: id === "amp" ? (fir ? "FIR408 V0113P" : "DSP204 V0104") : "4x4MINI V010",
      channels: fir ? [...tcpChannels, { id: "Out8", level_db: -12 }] : id === "amp" ? tcpChannels : usbChannels });
  });
  const { createHost } = await import(adapter);
  return { host: createHost(), calls };
}

test("single-device startup shares the registry and makes only one fallback meter request", async t => {
  const { host, calls } = await makeHost(t, { singleDevice: true, offline: true });
  const [devices, state] = await Promise.all([host.listDevices(), host.describe()]);
  assert.equal(devices.length, 1);
  assert.equal(state.connected, false);
  await host.listTargets("registered");
  assert.equal(calls.filter(({ id }) => !id).length, 1);
  assert.equal(calls.filter(({ op }) => op === "status").length, 1);
  assert.equal(calls.filter(({ op }) => op === "live-meters").length, 1);
});

test("the registered picker identifies a syncing FIR from its own cache without enabling controls", async t => {
  const devices = [
    { id: "default", label: "DSP408", transport: "tcp" },
    { id: "foh", label: "FOH", transport: "tcp" },
    { id: "mini", label: "Stage Mini", transport: "usb" },
  ];
  const calls = [];
  t.mock.method(globalThis, "fetch", (url, options) => {
    assert.equal(options.method, "GET");
    const path = new URL(url, "https://router/").pathname.split("/devices")[1];
    calls.push(path);
    if (!path) return ready({ devices });
    if (path === "/default/cached-status") return ready({ state: "syncing", status: { firmware: "FIR408 V0113P" } });
    return new Response("{}", { status: 503 });
  });
  const { createHost } = await import(adapter);
  const host = createHost();
  const state = await host.describe();
  assert.equal(state.connected, false);
  assert.equal(state.readOnly, true);
  const targets = await host.listTargets("registered");
  assert.match(targets[0].label, /FIR408 V0113P/);
  assert.match(targets[0].label, /sync/i);
  assert.deepEqual(targets.slice(1).map(target => target.label), ["FOH", "Stage Mini"]);
  assert.ok(!calls.includes("/mini/cached-status"));
});

test("the registered picker lists the current firmware alongside a configured alias", async t => {
  const { host } = await makeHost(t);
  const state = await host.describe();
  assert.equal(state.connected, true);
  const [target] = await host.listTargets("registered");
  assert.equal(target.label, "Rack amplifier · DSP204 V0104");
});

test("monitoring different devices uses separate meter routes and preserves channel readings", async t => {
  const { host, calls } = await makeHost(t);
  assert.deepEqual((await host.listDevices()).map(({ id }) => id), ["amp", "mini"]);
  const controller = new AbortController();
  const [amp, mini] = await Promise.all([host.readDeviceMeters("amp", { signal: controller.signal }), host.readDeviceMeters("mini")]);
  assert.equal(amp.channels[0].level_db, -12);
  assert.equal(mini.channels[0].level_db, -27);
  controller.abort();
  assert(calls.findLast(call => call.id === "amp" && call.op === "live-meters").options.signal.aborted);
  const listing = await host.listDevices();
  assert.deepEqual(listing.map(({ id, firmware, connected }) => ({ id, firmware, connected })), [
    { id: "amp", firmware: "DSP204 V0104", connected: true }, { id: "mini", firmware: "4x4MINI V010", connected: true },
  ]);
  await assert.rejects(host.readDeviceMeters("unconfigured"));
  assert(!calls.some(call => call.id === "unconfigured"));
});

test("each selection exposes only its physical channels and supported writes", async t => {
  const { host, calls } = await makeHost(t);
  const amp = await host.describe();
  assert.equal(amp.deviceId, "amp");
  assert.deepEqual(amp.inputs, ["InA", "InB"]);
  assert.deepEqual((await host.request("capabilities")).write_channels["--set-gain"], tcpChannels.map(({ id }) => id));
  assert.equal((await host.request("status", { body: {} })).firmware, "DSP204 V0104");
  await host.request("gain", { method: "POST", body: { channel: "Out1", value: "-2" } });
  await host.selectDevice("mini");
  const mini = await host.describe();
  assert.equal(mini.deviceId, "mini");
  assert.equal(mini.transport, "usb");
  assert.deepEqual(mini.inputs, ["InA", "InB", "InC", "InD"]);
  assert.deepEqual(mini.writes, ["preset-recall", "preset-store"]);
  await assert.rejects(host.request("preset-recall", { method: "POST", body: { value: "U01" },
    deviceId: amp.deviceId, identity: amp.identity }));
  await assert.rejects(host.request("gain", { method: "POST", body: { channel: "Out1", value: "-2" } }));
  const directory = await host.request("presets-json");
  assert.equal(directory.active_slot, "U01");
  assert(directory.settings_version);
  await assert.rejects(host.request("preset-recall", { method: "POST",
    body: { value: "U01", arg1: "Incorrect previous name", settings_version: directory.settings_version } }));
  const recalled = await host.request("preset-recall", { method: "POST",
    body: { value: "U01", arg1: "Stage", settings_version: directory.settings_version } });
  assert.equal(recalled.outcome, "verified");
  const refreshed = await host.request("presets-json");
  await host.request("preset-store", { method: "POST",
    body: { value: "U02", arg1: "Saved", arg2: "", settings_version: refreshed.settings_version } });
  assert.deepEqual(calls.filter(call => call.options.method === "POST").map(({ id, op }) => [id, op]),
    [["amp", "gain"], ["mini", "preset-recall"], ["mini", "preset-store"]]);
  const recall = calls.find(call => call.op === "preset-recall");
  assert.deepEqual(Object.fromEntries(recall.options.body), { value: "U01", arg1: "Stage" });
  const store = calls.find(call => call.op === "preset-store");
  assert.deepEqual(Object.fromEntries(store.options.body), { value: "U02", arg1: "Saved", arg2: "", occupied: "0" });
  await host.selectDevice("amp");
  const again = await host.describe();
  assert.notEqual(again.identity.selection, amp.identity.selection);
  await assert.rejects(host.request("gain", { method: "POST", body: { channel: "Out1", value: "-2" },
    deviceId: amp.deviceId, identity: amp.identity }));
});

test("read-only HTTP metadata suppresses device writes", async t => {
  const { host } = await makeHost(t, { readOnly: true });
  assert.equal((await host.describe()).readOnly, true);
  assert.deepEqual((await host.request("capabilities")).write_channels["--set-gain"], []);
  await assert.rejects(host.request("gain", { method: "POST", body: { channel: "Out1", value: "-2" } }));
});

test("registered firmware exposes FIR backup only on verified LAN channels", async t => {
  const { host } = await makeHost(t, { faderGuard: true });
  const amp = await host.describe();
  assert.ok(amp.reads.includes("fir-backup"));
  const capabilities = await host.request("capabilities");
  assert.deepEqual(capabilities.readChannels["fir-backup"], ["InA", "InB", "Out8"]);
  await host.selectDevice("mini");
  assert.ok(!(await host.describe()).reads.includes("fir-backup"));
});

test("Fader gain writes use the advertised versioned broker guard", async t => {
  const { host, calls } = await makeHost(t, { faderGuard: true });
  await host.describe();
  const body = { channel: "Out1", value: "-2", settings_version: "31" };
  await assert.rejects(host.request("gain", { method: "POST", faderBinding: true,
    body: { channel: "Out1", value: "-2" } }));
  await host.request("gain", { method: "POST", faderBinding: true, body });
  const posts = calls.filter(call => call.options.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(Object.fromEntries(posts[0].options.body), { ...body, fader_guard: "1" });
});

test("Fader gain writes never fall back to an older router endpoint", async t => {
  const { host, calls } = await makeHost(t);
  await host.describe();
  await assert.rejects(host.request("gain", { method: "POST", faderBinding: true,
    body: { channel: "Out1", value: "-2", settings_version: "31" } }));
  assert(!calls.some(call => call.options.method === "POST"));
});

test("mapped PEQ writes require an advertised native leaf guard on the selected channel", async t => {
  const { host, calls } = await makeHost(t, { extendedGuard: true });
  await host.describe();
  const body = { channel: "Out1", value: "2", arg1: "1000", arg2: "1", arg3: "-1",
    arg4: "peak", arg5: "off", settings_version: "42" };
  await assert.rejects(host.request("peq", { method: "POST", faderBinding: true, body }));
  const mapped = { ...body, fader_target: "peq-gain-2" };
  await assert.rejects(host.request("peq", { method: "POST", faderBinding: true, body: { ...mapped, channel: "InA" } }));
  await host.request("peq", { method: "POST", faderBinding: true, body: mapped });
  const posts = calls.filter(call => call.options.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(Object.fromEntries(posts[0].options.body), { ...mapped, fader_guard: "1" });
});

test("the generic LAN index cannot advertise guarded mappings on another firmware", async t => {
  const { host } = await makeHost(t, { extendedGuard: true, compact: true });
  const state = await host.describe();
  assert.equal(state.firmware, "DSP204 V0104");
  assert(!state.nativeWrites.peq.optional_form.includes("fader_guard"));
  assert(state.writes.includes("peq"));
});
