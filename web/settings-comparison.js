import { t } from "./i18n.js";
import { hasScalar } from "./settings-capabilities.js";
import { channelProcessor, dynamicsValue, processorLabels, readDynamicsBank } from "./settings-dynamics.js";
import { button, channelLabel, controlCard, displayDecimal, element, errorCard } from "./settings-fields.js";

function comparisonTable(parent, device, ids, columns, values, kind, openChannel) {
  const wrapper = element("div", "mini-settings-table processing-table");
  const table = element("table");
  const processor = kind === "delay" ? t("Delay") : t(processorLabels[kind][0]);
  table.setAttribute("aria-label", processor + " · " + parent.querySelector("h3").textContent);
  const header = table.createTHead().insertRow();
  for (const label of [t("Channel"), ...columns]) {
    const cell = element("th", "", label);
    cell.scope = "col";
    header.append(cell);
  }
  const body = table.createTBody();
  for (const id of ids) {
    const row = body.insertRow();
    const label = channelLabel(device.channels, id);
    const select = button(label);
    select.title = t("Open {0} for {1}", processor, label);
    select.dataset.refreshFocus = kind + "-" + id;
    select.addEventListener("click", () => openChannel(id, kind));
    const channel = element("th");
    channel.scope = "row";
    channel.append(select);
    row.append(channel);
    for (const text of values(id)) row.insertCell().textContent = text;
  }
  wrapper.append(table);
  parent.append(wrapper);
}

function bankSection(parent, bank) {
  const panel = controlCard(parent, bank === "inputs" ? t("Inputs") : t("Outputs"));
  panel.classList.add("processing-comparison");
  return panel;
}

function dynamicsGroups(device, kind) {
  const groups = new Map();
  for (const [bank, channels] of [["inputs", device.inputIds], ["outputs", device.outputIds]]) {
    for (const channel of channels) {
      const config = channelProcessor(device, channel, kind);
      if (!config) continue;
      if (!groups.has(config.api)) groups.set(config.api, { bank, config, ids: [] });
      groups.get(config.api).ids.push(channel);
    }
  }
  return groups.values();
}

function dynamicsTable(panel, device, ids, { rows, layout }, kind, openChannel) {
  const hasBypass = rows.some(row => row?.bypass !== undefined);
  const labels = layout.fields.map(field => field.label);
  if (hasBypass) labels.push(t("Bypass"));
  comparisonTable(panel, device, ids, labels, id => {
    const matches = rows.filter(item => item?.channel === id);
    const row = matches.length === 1 ? matches[0] : undefined;
    const values = layout.fields.map((field, index) => {
      const value = dynamicsValue(layout, row, index);
      if (value === undefined) return t("Unknown");
      if (field.choices) return field.choices.find(([key]) => key === value)?.[1] ?? t("Unknown ({0})", value);
      return displayDecimal(value);
    });
    if (hasBypass) values.push(typeof row?.bypass === "boolean" ? t(row.bypass ? "On" : "Off") : t("Unknown"));
    return values;
  }, kind, openChannel);
}

export function createComparisonView(device, settings, forms, controls, openChannel) {
  return function show(kind) {
    const token = settings.beginView();
    controls.replaceChildren(element("h2", "", kind === "delay" ? "Delay" : t(processorLabels[kind][0])));
    const label = kind === "delay" ? "Read delay" : processorLabels[kind][1];
    const read = forms.manualRead(controls, t(label), token, async (content) => {
      if (kind === "delay") {
        const channels = device.cachedSettings ? device.channels : await settings.readDeviceStatus();
        for (const [bank, channelsInBank] of [["inputs", device.inputIds], ["outputs", device.outputIds]]) {
          const ids = channelsInBank.filter(id => hasScalar(device, id, "delay", "delay_ms", channels));
          if (!ids.length) continue;
          const panel = bankSection(content, bank);
          comparisonTable(panel, device, ids, [t("Delay (ms)")], id => {
            const value = channels.get(id)?.delay_ms;
            return [Number.isFinite(value) ? displayDecimal(value) : t("Unknown")];
          }, kind, openChannel);
        }
        return;
      }
      if (!device.liveConsole && !device.firmware) await settings.readDeviceStatus();
      const groups = Array.from(dynamicsGroups(device, kind));
      if (!groups.length) content.append(element("p", "control-feedback", t("Unavailable for this device connection")));
      for (const { bank, config, ids } of groups) {
        if (!settings.sameView(token)) return;
        const panel = bankSection(content, bank);
        try {
          const snapshot = await readDynamicsBank(device, settings, config, bank);
          dynamicsTable(panel, device, ids, snapshot, kind, openChannel);
        } catch (error) {
          if (groups.length === 1) throw error;
          errorCard(panel, error);
        }
      }
    }, device.cachedSettings);
    if (!device.liveConsole) read();
  };
}
