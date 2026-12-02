import assert from "node:assert/strict";
import test from "node:test";
import { locale, t as translate } from "../web/i18n.js";
import { channelProcessor, createDynamicsView } from "../web/settings-dynamics.js";
import { populateFirGenerator } from "../web/settings-fir.js";
import { populateCrossovers } from "../web/settings-crossover.js";
import { createSettingForms } from "../web/settings-forms.js";

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.listeners = new Map();
    this.textContent = "";
    this.className = "";
    this.value = "";
    this.style = { setProperty(key, value) { this[key] = value; } };
    this.disabled = false;
  }

  get options() { return this.children.filter((node) => node.tagName === "OPTION"); }
  get firstElementChild() { return this.children[0] ?? null; }
  get classList() {
    return {
      add: (...names) => {
        const existing = this.className.split(/\s+/).filter(Boolean);
        this.className = [...new Set([...existing, ...names])].join(" ");
      },
    };
  }
  get labels() { return [this.parent]; }
  get isConnected() { return document.body.contains(this); }

  append(...nodes) {
    for (const node of nodes) {
      if (node.tagName === "#FRAGMENT") this.append(...node.children);
      else {
        if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
        node.parent = this;
        this.children.push(node);
      }
    }
  }

  prepend(...nodes) { this.replaceChildren(...nodes, ...this.children.filter(child => !nodes.includes(child))); }

  replaceChildren(...nodes) {
    for (const node of this.children) node.parent = undefined;
    this.children = [];
    this.append(...nodes);
  }

  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
  closest(selector) { return selector === "#channel-controls" ? document.body : undefined; }
  setAttribute(key, value) { this[key] = String(value); }
  toggleAttribute(key, force = !Object.hasOwn(this, key)) {
    if (force) this.setAttribute(key, "");
    else this.removeAttribute(key);
    return force;
  }
  setCustomValidity(message) { this.validationMessage = message; }
  removeAttribute(key) { delete this[key]; }
  getClientRects() { return []; }
  focus() { document.activeElement = this; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  fire(type, target = this) { return this.listeners.get(type)?.({ target, preventDefault() {} }); }

  querySelectorAll(selector) {
    const matches = (node) => {
      if (selector === ".control-form button[type=submit]:enabled") {
        return node.tagName === "BUTTON" && node.type === "submit" && !node.disabled;
      }
      return selector.split(", ").some((part) => part.startsWith(".")
        ? node.className.split(" ").includes(part.slice(1)) : node.tagName === part.toUpperCase());
    };
    return this.children.flatMap((node) => matches(node)
      ? [node, ...node.querySelectorAll(selector)] : node.querySelectorAll(selector));
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
}

const firmware = "FIR408 V0113P";
const snapshot = (settings_version, hpFrequency, hpMode, lpFrequency = 2000, lpMode = "bw24") => ({
  firmware, settings_version,
  output_links: [{ channel: "Out1", state: "independent", owner: null, members: [] }],
  outputs: [{ channel: "Out1", hp: { frequency_hz: hpFrequency, mode: hpMode }, lp: { frequency_hz: lpFrequency, mode: lpMode } }],
});

function setupDocument(t) {
  const body = new Element("body");
  const channelControls = new Element("div");
  body.append(channelControls);
  const previous = { document: globalThis.document, Option: globalThis.Option };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.Option = class extends Element {
    constructor(label, value) {
      super("option");
      this.textContent = label;
      this.value = value;
    }
  };
  globalThis.document = {
    body, activeElement: body, createElement: (tag) => new Element(tag),
    createDocumentFragment: () => new Element("#fragment"), getElementById: () => body,
  };

  return channelControls;
}

async function filterWorkspace(t, view = "crossover") {
  const controls = setupDocument(t);
  let current = snapshot("1", 80, "lr24");
  let polledVersion = current.settings_version;
  let ready = true;
  let resultAfterWrite;
  let snapshotAfterWrite;
  let writeError;
  const writes = [];
  const pending = [];
  const updates = [];
  const device = {
    canRead: () => true,
    inputIds: ["InA"], outputIds: ["Out1"], liveConsole: true, liveWrites: true, cachedSettings: true,
    get cachedReady() { return ready; }, get cachedRecordedAt() { return polledVersion; },
    firmware, capabilities: { firmware }, activeView: view, channels: new Map(),
    subscribeSurfaceDisplay: () => () => {},
    writableStatus: () => ready, busy: false,
    handleWriteError() {}, invalidateStatus() { ready = false; }, showReadError() {},
    postSetting: async (...args) => {
      writes.push(args);
      if (snapshotAfterWrite) current = snapshotAfterWrite;
      if (writeError) throw writeError;
      return resultAfterWrite;
    },
    queueTask(work) { pending.push(Promise.resolve().then(work)); },
  };
  const settings = {
    beginView: () => 1, sameView: (token) => token === 1,
    settingSupported: (op) => ["crossover", "fir-generator", "limiter"].includes(op),
    onStatusUpdate: (update) => updates.push(update),
    firImportSupported: () => false,
    async readStructured(op) {
      if (op === "crossovers-json" && current instanceof Error) throw current;
      return {
        "crossovers-json": current,
        "limiters-json": { firmware, settings_version: current.settings_version, outputs: [
          { channel: "Out1", threshold_db: 0, ratio: 0, attack_ms: 1, release_ms: 10, knee_db: 0 },
        ] },
        "fir-json": { firmware, settings_version: current.settings_version, outputs: [
          { channel: "Out1", type: "lowpass", window: "hamming", hp_hz: 125, lp_hz: 2000, taps: 512, ...current.generator },
        ] },
        "fir-mode-json": { firmware, channel: "Out1", mode: "iir", settings_version: current.settings_version },
        "fir-file-name": { firmware, channel: "Out1", name: "sample" },
      }[op];
    },
  };
  const flush = async () => {
    await Promise.resolve();
    while (pending.length) await Promise.all(pending.splice(0));
  };
  const forms = createSettingForms(device, settings);
  if (view === "dynamics") {
    createDynamicsView(device, settings, forms, { value: "Out1" }, controls)("limiter");
  } else {
    const render = view === "generator" ? (panel) => populateFirGenerator(panel, device, settings, forms, "Out1", 1) :
      (panel, invalidateRead) => populateCrossovers(panel, device, settings, forms, 1, {
        selection: { channel: "Out1" }, invalidateRead,
      });
    forms.manualRead(controls, "", 1, render, true);
  }
  await flush();
  return {
    form: (op) => controls.querySelectorAll("form").find((form) => form.dataset.op === op),
    controls, device,
    pass: (index) => controls.querySelectorAll("form").filter((form) => form.dataset.op === "crossover")[index],
    async refresh(next) {
      current = next;
      polledVersion = current.settings_version;
      ready = true;
      updates.forEach((update) => update());
      await flush();
      forms.enableForms(controls);
    },
    verifyWrite(verified, observed) {
      resultAfterWrite = verified.outputs[0];
      snapshotAfterWrite = observed;
    },
    failWrite(error) { writeError = snapshotAfterWrite = error; },
    flush, writes,
  };
}

const values = (form) => form.querySelectorAll("input, select").map((field) => field.value);
const feedback = (form) => form.querySelector(".control-feedback").textContent;
function draftNumber(form, value) {
  const field = form.querySelector("input");
  field.value = value;
  form.querySelector("fieldset").fire("input", field);
}

test("a FIR generator draft requires review when the DSP changes its window, cutoff and taps", async (t) => {
  const view = await filterWorkspace(t, "generator");
  draftNumber(view.form("fir-generator"), "250");
  const newer = snapshot("2", 80, "lr24");
  newer.generator = { hp_hz: 500, window: "kaiser", taps: 1024 };
  await view.refresh(newer);
  const form = view.form("fir-generator");
  assert.deepEqual(values(form), ["lowpass", "kaiser", "250", "2000", "1024"]);
  assert.match(feedback(form), /500.*1024/);
  form.fire("submit");
  await view.flush();
  assert.equal(view.writes.length, 0);
  form.fire("submit");
  await view.flush();
  assert.deepEqual(view.writes[0], ["fir-generator", "Out1", ["lowpass", "kaiser", "250", "2000", "1024"], "2"]);
});

test("the dynamics workspace reads the selected output limiter and submits its snapshot version", async (t) => {
  const view = await filterWorkspace(t, "dynamics");
  assert.deepEqual(["gate", "compressor", "limiter"].filter(kind => channelProcessor(view.device, "Out1", kind)), ["limiter"]);
  assert.equal(view.controls.querySelector(".control-card").id, "channel-limiter");
  const form = view.form("limiter");
  const fields = form.querySelectorAll("input, select");
  assert.deepEqual(fields.map(field => field.type ?? field.tagName), ["number", "range", "number", "number", "number", "SELECT"]);
  assert.deepEqual(values(form), ["0.0", "0", "1", "10", "0", "0"]);
  draftNumber(form, "-6.499999999999999999");
  form.fire("submit");
  await view.flush();
  assert.deepEqual(view.writes, [["limiter", "Out1", ["-6", "0", "1", "10", "0"], "1"]]);
});

test("crossover readback refreshes linked output details and unlocks a newly independent channel", async (t) => {
  const panel = setupDocument(t);
  const ids = ["Out1", "Out2", "Out8"];
  const device = { outputIds: ids, channels: new Map(), cachedSettings: true, canRead: () => false };
  const filters = snapshot("1", 80, "lr24").outputs[0];
  const data = { firmware, settings_version: "1", outputs: ids.map((channel) => ({ ...filters, channel })),
    output_links: ids.map((channel) => channel === "Out1"
      ? { channel, state: "independent", owner: null, members: [] }
      : { channel, state: "linked", owner: "Out2", members: ["Out2", "Out8"] }) };
  const forms = new Map();
  const settingsForms = { valueFields: (section, spec) => {
    forms.set(spec.channel + spec.prefix[0], spec);
    return () => {};
  } };
  await populateCrossovers(panel, device, { readStructured: async () => data, sameView: () => true },
    settingsForms, 1, { selection: { channel: "Out8" } });
  data.settings_version = "2";
  data.outputs[2] = { ...data.outputs[2], hp: { frequency_hz: 500, mode: "lr24" } };
  await forms.get("Out1hp").readBack();
  const follower = panel.querySelectorAll(".crossover-output")[2];
  assert.match(follower.querySelector("dd").textContent, /500/);
  assert.equal(forms.has("Out8hp"), false);
  data.output_links = ids.map((channel) => ({ channel, state: "independent", owner: null, members: [] }));
  await forms.get("Out1hp").readBack();
  assert.equal(forms.get("Out8hp").values[0], "500.00");
});

test("a cached owner, follower or unknown link keeps the crossover visible and read only", async (t) => {
  const panel = setupDocument(t);
  for (const link of [{ channel: "Out1", state: "linked", owner: "Out1", members: ["Out1", "Out8"] },
    { channel: "Out1", state: "linked", owner: "Out2", members: ["Out2", "Out1"] }, undefined]) {
    panel.replaceChildren();
    const data = snapshot("1", 80, "lr24");
    data.output_links = link ? [link] : [];
    const device = { inputIds: [], outputIds: ["Out1"], channels: new Map(), cachedSettings: true, canRead: () => false };
    const settings = { readStructured: async () => data, sameView: () => true };
    await populateCrossovers(panel, device, settings, {}, 1, { selection: { channel: "Out1" } });
    assert.equal(panel.querySelectorAll("form").length, 0);
    assert.match(panel.querySelector(".crossover-link-note").textContent, /read only/i);
    assert.equal(panel.querySelector(".channel-link-badge").hidden, false);
  }
});

test("a crossover frequency draft requires review when its mode changed", async (t) => {
  const view = await filterWorkspace(t);
  draftNumber(view.pass(0), "120");
  await view.refresh(snapshot("2", 80, "bypass"));
  const hp = view.pass(0);
  assert.deepEqual(values(hp), ["120", "bypass"]);
  assert.match(feedback(hp), /Mode Bypass/);
  hp.fire("submit");
  await view.flush();
  assert.deepEqual(view.writes, []);
  hp.fire("submit");
  await view.flush();
  assert.deepEqual(view.writes, [["crossover", "Out1", ["hp", "120", "bypass"], "2"]]);
});

test("crossover readback refreshes the other pass while keeping its draft", async (t) => {
  const view = await filterWorkspace(t);
  draftNumber(view.pass(1), "2400");
  const verified = snapshot("2", 120.01, "lr24");
  view.verifyWrite(verified, snapshot("3", 120.01, "lr24", 2200, "bs24"));
  draftNumber(view.pass(0), "120");
  view.pass(0).fire("submit");
  await view.flush();
  const lp = view.pass(1);
  assert.deepEqual(values(lp), ["2400", "bs24"]);
  assert.match(feedback(lp), /2200\.00.*Bessel/);
  lp.fire("submit");
  await view.flush();
  assert.equal(view.writes.length, 1);
  lp.fire("submit");
  await view.flush();
  assert.deepEqual(view.writes[1], ["crossover", "Out1", ["lp", "2400", "bs24"], "3"]);
});

test("crossover confirmation distinguishes a later different snapshot", async (t) => {
  const view = await filterWorkspace(t);
  view.verifyWrite(snapshot("2", 120.01, "lr24"), snapshot("3", 500, "bypass"));
  draftNumber(view.pass(0), "120");
  view.pass(0).fire("submit");
  await view.flush();
  assert.deepEqual(values(view.pass(0)), ["500.00", "bypass"]);
  assert.match(feedback(view.pass(0)), /changed again/);
});

test("after a failed write and readback, a fresh read of the same version restores crossover editing", async (t) => {
  const view = await filterWorkspace(t);
  view.failWrite(Object.assign(new Error("DSP is unavailable"), { httpStatus: 503 }));
  draftNumber(view.pass(0), "120");
  view.pass(0).fire("submit");
  await view.flush();
  assert.equal(view.pass(0).querySelector("button").disabled, true);
  assert.equal(view.pass(1).querySelector("button").disabled, true);
  await view.refresh(snapshot("1", 80, "lr24"));
  assert.equal(view.pass(0).querySelector("button").disabled, false);
  assert.equal(view.pass(1).querySelector("button").disabled, true);
  draftNumber(view.pass(1), "2400");
  assert.equal(view.pass(1).querySelector("button").disabled, false);
  assert.deepEqual(values(view.pass(0)), ["120", "lr24"]);
});

test("a new paired read replaces success feedback from an earlier different crossover", async (t) => {
  const view = await filterWorkspace(t);
  const lowPassWrite = snapshot("2", 80, "lr24", 2200, "bw24");
  view.verifyWrite(lowPassWrite, lowPassWrite);
  draftNumber(view.pass(1), "2200");
  view.pass(1).fire("submit");
  await view.flush();
  assert.match(feedback(view.pass(1)), /confirmed/);
  view.verifyWrite(snapshot("3", 120, "lr24", 2200, "bw24"), snapshot("4", 120, "lr24", 5000, "bypass"));
  draftNumber(view.pass(0), "120");
  view.pass(0).fire("submit");
  await view.flush();
  assert.deepEqual(values(view.pass(1)), ["5000.00", "bypass"]);
  assert.match(feedback(view.pass(1)), /DSP settings changed/);
});

test("the crossover bank compares confirmed frequencies and keeps drafts when selecting another output", async (t) => {
  setupDocument(t);
  const panel = new Element("div");
  document.body.append(panel);
  const ids = ["Out1", "Out2"];
  const selection = { channel: "Out2" };
  const reads = [];
  const data = snapshot("1", 80, "lr24", 2000, "bw24");
  data.outputs.push({ channel: "Out2", hp: { frequency_hz: 1000, mode: "bypass" },
    lp: { frequency_hz: 120, mode: "lr24" } });
  const settings = {
    sameView: () => true, settingSupported: () => true,
    readStructured: async (op, { channel } = {}) => {
      reads.push([op, channel]);
      if (op === "fir-mode-json") return { channel, mode: "iir", settings_version: data.settings_version };
      assert.equal(op, "crossovers-json");
      return data;
    },
  };
  const device = { outputIds: ids, channels: new Map(), cachedSettings: true, writableStatus: () => true,
    canRead: op => op === "fir-mode-json" };
  const forms = createSettingForms(device, settings);
  await populateCrossovers(panel, device, settings, forms, 1, { selection });
  const rows = panel.querySelectorAll(".crossover-row");
  const editors = panel.querySelectorAll(".crossover-output");
  assert.equal(rows.length, 2);
  assert.equal(rows[1]["aria-pressed"], "true");
  assert.equal(editors[0].hidden, true);
  assert.equal(rows[1].querySelector(".crossover-hp").textContent, "Bypass");
  rows[0].fire("click");
  const form = editors[0].querySelectorAll("form").find(form => form.dataset.op === "crossover");
  assert.equal(form.querySelector("button").disabled, true);
  draftNumber(form, "120");
  assert.equal(form.querySelector("button").disabled, false);
  assert.equal(rows[0].dataset.draft, "true");
  assert.equal(rows[0].querySelector(".crossover-hp").textContent, "80");
  rows[1].fire("click");
  rows[0].fire("click");
  assert.equal(selection.channel, "Out1");
  assert.equal(form.querySelector("input").value, "120");
  assert.deepEqual(reads, [["crossovers-json", undefined], ["fir-mode-json", "Out1"], ["fir-mode-json", "Out2"]]);
  data.outputs[0].hp.frequency_hz = 2400;
  const verified = new Element("div");
  await populateCrossovers(verified, device, settings, forms, 1, { selection });
  assert.equal(verified.querySelector(".crossover-row").dataset.range, "crossed");
  assert.match(verified.querySelector(".crossover-warning").textContent, /above/i);
  const unavailable = new Element("div");
  const unknownMode = { ...device, canRead: () => false };
  await populateCrossovers(unavailable, unknownMode, settings, createSettingForms(unknownMode, settings), 1, { selection });
  const unknownPass = unavailable.querySelectorAll("form").find(form => form.dataset.op === "crossover");
  draftNumber(unknownPass, "120");
  assert.equal(unknownPass.querySelector("button").disabled, true);
});

test("a crossover bank rejects an incomplete group of outputs", async (t) => {
  setupDocument(t);
  const data = snapshot("1", 80, "lr24");
  await assert.rejects(populateCrossovers(new Element("div"),
    { outputIds: ["Out1", "Out2"], cachedSettings: true }, { readStructured: async () => data },
    {}, 1, { selection: { channel: "Out1" } }), /Out2/);
});

test("DSP408 V0104 compares the eight output pairs independently of its read-only inputs", async (t) => {
  const panel = setupDocument(t);
  const ids = Array.from({ length: 8 }, (_, index) => "Out" + (index + 1));
  const output = snapshot("1", 1000, "lr24", 1000, "bs6").outputs[0];
  const data = { firmware: "DSP408 V0104", inputs: [{ ...output, channel: "InA" }],
    outputs: ids.map((channel) => ({ ...output, channel })) };
  const device = { outputIds: ids, channels: new Map(), cachedSettings: false, writableStatus: () => false };
  const settings = { readStructured: async () => data, sameView: () => true, settingSupported: () => false };
  await populateCrossovers(panel, device, settings, createSettingForms(device, settings), 1,
    { selection: { channel: "Out8" } });
  assert.equal(panel.querySelectorAll(".crossover-row").length, 8);
  assert.equal(panel.querySelectorAll("form").length, 0);
  assert.equal(panel.querySelectorAll(".crossover-output")[7].hidden, false);
  assert.match(panel.querySelector(".crossover-warning").textContent, /same frequency/);
});

test("the V0104 crossover view reads an input pair even when write controls are available", async (t) => {
  const panel = setupDocument(t);
  const data = { firmware: "DSP408 V0104", inputs: [
    { channel: "InB", hp: { frequency_hz: 80, mode: "bs24" }, lp: { frequency_hz: 2000, mode: "lr48" } },
  ], outputs: [] };
  const device = { inputIds: ["InA", "InB", "InC", "InD"], outputIds: ["Out1"],
    cachedSettings: false, writableStatus: () => true };
  const settings = { readStructured: async () => data, sameView: () => true, settingSupported: () => true };
  await populateCrossovers(panel, device, settings, createSettingForms(device, settings), 1, { channel: "InB" });
  assert.deepEqual(panel.querySelectorAll("dd").map((field) => field.textContent),
    ["80.00", "Bessel · 24 dB/oct", "2000.00", "Linkwitz-Riley · 48 dB/oct"]);
  assert.equal(panel.querySelectorAll("form").length, 0);
});

test("standalone live meters read crossover settings and recognize supported channel link firmware", async (t) => {
  setupDocument(t);
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, new Element("div"));
    return elements.get(id);
  }
  Object.assign(document, {
    documentElement: {}, hidden: true, querySelectorAll: () => [], addEventListener() {},
    querySelector: (selector) => element(selector.slice(1)), getElementById: element,
  });
  element("channel-template").content = { firstElementChild: { cloneNode() {
    const article = new Element("article");
    for (const className of ["channel-name", "level", "meter", "indicators", "clip", "limiter"]) {
      const child = Object.assign(new Element("span"), { className });
      (["clip", "limiter"].includes(className) ? article.querySelector(".indicators") : article).append(child);
    }
    return article;
  } } };
  element("level-leds").ownerDocument = document;
  const table = element("compact-crossover-table");
  table.hidden = true;
  const body = new Element("tbody");
  table.tBodies = [body];
  const linkTable = element("live-link-table");
  linkTable.hidden = true;
  const linkBody = new Element("tbody");
  linkTable.tBodies = [linkBody];

  const inputs = ["InA", "InB", "InC", "InD"];
  const outputs = Array.from({ length: 8 }, (_, index) => "Out" + (index + 1));
  const channels = [...inputs, ...outputs];
  const firmware = "DSP408 V0104";
  const sample = { firmware, recorded_at: "2026-01-01T00:00:00Z",
    channels: channels.map((id) => ({ id, level_db: -20, clip: false, limiter_active: false })) };
  const filter = (frequency_hz, mode) => ({ frequency_hz, mode });
  const pair = (channel) => {
    const bypass = ["InB", "Out5"].includes(channel);
    return { channel, hp: filter(1000, bypass ? "bypass" : "bw18"),
      lp: filter(2000, bypass ? "bypass" : "lr36") };
  };
  const linkedRows = (ids, members) => ids.map((channel) => members.includes(channel)
    ? { channel, state: "linked", owner: members[0], members }
    : { channel, state: "independent", owner: null, members: [] });
  let links = { firmware, inputs: linkedRows(inputs, ["InA", "InD"]),
    outputs: linkedRows(outputs, ["Out2", "Out8"]) };
  let linkReply = () => Response.json(links);
  let meterIdentity = firmware;
  let meterChannels = sample.channels;
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "./initial-meters.json") return Response.json(sample);
    assert.equal(options.method, "GET");
    assert.equal(options.headers["X-HTTP-Method-Override"], "GET");
    if (url === "./cgi-bin/dsp/v1/links-json") return linkReply();
    if (url === "./cgi-bin/dsp/v1/meters") {
      return Response.json({ ...sample, firmware: meterIdentity, channels: meterChannels });
    }
    assert.equal(url, "./cgi-bin/dsp/v1/crossovers-json");
    return Response.json({ firmware, inputs: inputs.map(pair), outputs: outputs.map(pair) });
  });

  await import("../web/live.js");
  await new Promise(setImmediate);
  assert.equal(element("compact-crossovers").hidden, false);
  assert.equal(element("live-dynamics").hidden, true);
  assert.equal(table.hidden, true);
  await element("read-crossovers").fire("click");
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(table.hidden, false);
  assert.deepEqual(body.children.map((row) => row.children[0].textContent), channels);
  const texts = (channel) => body.children[channels.indexOf(channel)].children.slice(1).map((cell) => cell.textContent);
  const cutoff = new Intl.NumberFormat(locale);
  assert.deepEqual(texts("Out2"), [`${cutoff.format(1000)} Hz · BW18`, `${cutoff.format(2000)} Hz · LR36`]);
  for (const channel of ["InB", "Out5"]) {
    assert.deepEqual(texts(channel), [`${cutoff.format(1000)} Hz · ${translate("Bypass")}`,
      `${cutoff.format(2000)} Hz · ${translate("Bypass")}`]);
  }
  assert.equal(element("live-links").hidden, false);
  assert.equal(linkTable.hidden, true);
  await element("read-links").fire("click");
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(linkTable.hidden, false);
  assert.deepEqual(linkBody.children.map((row) => row.children[0].textContent), channels);
  const linkTexts = (channel) => linkBody.children[channels.indexOf(channel)].children.slice(1)
    .map((cell) => cell.textContent);
  assert.deepEqual(linkTexts("InD"), [translate("Linked"), "InA", "InA, InD"]);
  assert.deepEqual(linkTexts("Out2"), [translate("Linked"), "Out2", "Out2, Out8"]);
  assert.deepEqual(linkTexts("InB"), [translate("Independent"), "—", "—"]);

  links = { ...links, inputs: links.inputs.slice(0, 3) };
  await element("read-links").fire("click");
  assert.deepEqual(linkTexts("InB"), [translate("Unknown"), "—", "—"]);
  assert.deepEqual(linkTexts("Out8"), [translate("Linked"), "Out2", "Out2, Out8"]);

  links = { ...links, inputs: inputs.map((channel) => ({ channel, state: "unknown", owner: null, members: [] })),
    outputs: links.outputs.with(7, { channel: "Out8", state: "independent", owner: null, members: [] }) };
  await element("read-links").fire("click");
  assert.deepEqual(linkTexts("InB"), [translate("Unknown"), "—", "—"]);
  assert.deepEqual(linkTexts("Out8"), [translate("Unknown"), "—", "—"]);

  meterIdentity = "DSP408 V0104PX";
  let finishLinkRead;
  linkReply = () => new Promise((resolve) => { finishLinkRead = resolve; });
  const pending = element("read-links").fire("click");
  await element("read-meters").fire("click");
  finishLinkRead(Response.json(links));
  await pending;
  assert.equal(element("live-links").hidden, true);
  assert.equal(linkTable.hidden, true);

  linkReply = () => Response.json(links);
  for (const firFirmware of ["FIR408 V0113P", "FIR408 V0115P"]) {
    meterIdentity = firFirmware;
    await element("read-meters").fire("click");
    assert.equal(element("live-links").hidden, false);
    assert.equal(element("compact-crossovers").hidden, true);
    assert.equal(element("live-test-tone").hidden, true);
    assert.equal(linkTable.hidden, true);
    await element("read-links").fire("click");
    assert.equal(linkTable.hidden, true);
    assert.equal(element("links-feedback").textContent,
      translate("DSP firmware does not match the last device status reading"));
    links = { firmware: firFirmware, inputs: linkedRows(inputs, ["InA", "InD"]),
      outputs: linkedRows(outputs, ["Out2", "Out8"]) };
    await element("read-links").fire("click");
    assert.equal(linkTable.hidden, false);
    assert.deepEqual(linkTexts("InD"), [translate("Linked"), "InA", "InA, InD"]);
    assert.deepEqual(linkTexts("Out8"), [translate("Linked"), "Out2", "Out2, Out8"]);
  }

  meterIdentity = "DSP408 V0104P";
  links = { ...links, firmware: meterIdentity };
  await element("read-meters").fire("click");
  assert.equal(element("live-links").hidden, false);
  await element("read-links").fire("click");
  assert.equal(linkTable.hidden, false);
  assert.deepEqual(linkTexts("Out8"), [translate("Linked"), "Out2", "Out2, Out8"]);

  for (const [compactFirmware, count] of [
    ["DSP204 V0104", 4], ["DSP204 V0104P", 4], ["DSP206 V0104", 6], ["DSP206 V0104P", 6],
  ]) {
    const compactInputs = inputs.slice(0, 2);
    const compactOutputs = outputs.slice(0, count);
    const ids = [...compactInputs, ...compactOutputs];
    const members = ["Out2", `Out${count}`];
    meterIdentity = compactFirmware;
    meterChannels = sample.channels.filter(({ id }) => ids.includes(id));
    links = { firmware: compactFirmware, inputs: linkedRows(compactInputs, compactInputs),
      outputs: linkedRows(compactOutputs, members) };
    await element("read-meters").fire("click");
    assert.equal(element("live-links").hidden, false);
    assert.equal(linkTable.hidden, true);
    await element("read-links").fire("click");
    assert.equal(linkTable.hidden, false);
    assert.deepEqual(linkBody.children.map((row) => row.children[0].textContent), ids);
    assert.deepEqual(linkBody.children[1].children.slice(1).map((cell) => cell.textContent),
      [translate("Linked"), "InA", "InA, InB"]);
    assert.deepEqual(linkBody.children.at(-1).children.slice(1).map((cell) => cell.textContent),
      [translate("Linked"), "Out2", members.join(", ")]);
  }
});

test("an offline settings workspace explains the wait and recovers with the same snapshot", async (ctx) => {
  const panel = setupDocument(ctx);
  let sync;
  const device = {
    cachedReady: false, cachedError: translate("DSP offline"), cachedRecordedAt: "recording",
    queueTask: (task) => task(),
  };
  const forms = createSettingForms(device, { onStatusUpdate: (listener) => { sync = listener; }, sameView: () => true });
  let reads = 0;
  forms.manualRead(panel, "", 1, () => { reads++; }, true);
  await new Promise(setImmediate);
  const result = panel.querySelector(".control-feedback");
  assert.equal(result.textContent, device.cachedError);
  assert.equal(reads, 0);
  let announcements = 0;
  let message = result.textContent;
  Object.defineProperty(result, "textContent", {
    get() { return message; },
    set(value) { message = value; announcements++; },
  });
  sync();
  assert.equal(announcements, 0, "the same outage should only be announced once");
  device.cachedReady = true;
  sync();
  await new Promise(setImmediate);
  assert.equal(result.textContent, "");
  assert.equal(reads, 1);
  device.cachedReady = false;
  sync();
  assert.equal(result.textContent, device.cachedError);
  device.cachedReady = true;
  sync();
  assert.equal(result.textContent, "");
  assert.equal(reads, 1);
});
