import { t } from "./i18n.js";

const descriptions = {
  normal: t("At or below 0 dB"),
  over: t("Above 0 dB"),
  clip: t("Clip"),
  unknown: t("No current level"),
};

export function displayedMeterLevel(sample) {
  const editorLevel = sample?.editor_level_db;
  return editorLevel === undefined ? sample?.level_db : editorLevel;
}

export function createLevelLeds(container, inputIds, outputIds) {
  const doc = container.ownerDocument;
  const lamps = new Map();
  let current = false;
  let expiry;
  container.title = t("Green: up to 0 dB · Orange: above 0 dB · Red: clip · Unlit: no current reading");

  function paint(lamp) {
    const state = current ? lamp.state : "unknown";
    const detail = current && state !== "unknown" && !lamp.hasClipReading ? t(" · Clip status unavailable") : "";
    const label = lamp.name + " · " + descriptions[state] + detail;
    if (lamp.node.title === label) return;
    lamp.node.dataset.state = state;
    lamp.node.title = label;
    lamp.node.setAttribute("aria-label", label);
  }

  function bank(prefix, name, ids) {
    const group = doc.createElement("span");
    group.className = "led-bank";
    const label = doc.createElement("span");
    label.className = "led-bank-name";
    label.textContent = prefix;
    group.append(label);
    for (const id of ids) {
      const node = doc.createElement("span");
      node.className = "channel-led";
      node.dataset.channel = id;
      node.textContent = id.slice(prefix.length);
      node.setAttribute("role", "img");
      const lamp = { node, name: name + " " + node.textContent, state: "unknown", hasClipReading: false };
      lamps.set(id, lamp);
      paint(lamp);
      group.append(node);
    }
    container.append(group);
  }

  bank("In", t("Input"), inputIds);
  bank("Out", t("Output"), outputIds);

  function update(id, levelDb, clip) {
    const lamp = lamps.get(id);
    lamp.hasClipReading = typeof clip === "boolean";
    if (clip === true) lamp.state = "clip";
    else if (!Number.isFinite(levelDb)) lamp.state = "unknown";
    else lamp.state = levelDb > 0 ? "over" : "normal";
    paint(lamp);
  }

  function setCurrent(value, durationMs) {
    clearTimeout(expiry);
    if (current !== value) {
      current = value;
      for (const lamp of lamps.values()) paint(lamp);
    }
    if (value && durationMs > 0) expiry = setTimeout(() => setCurrent(false), durationMs);
  }

  return { update, setCurrent };
}
