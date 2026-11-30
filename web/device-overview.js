import { locale, t } from "./i18n.js";
import { displayedMeterLevel } from "./level-leds.js";
import { button, element } from "./settings-fields.js";

const levelFormat = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function meterRow(label) {
  const line = element("div", "device-overview-meter");
  const meter = element("meter");
  Object.assign(meter, { min: -60, max: 40, low: 0, high: 6, optimum: -30, value: -60 });
  meter.setAttribute("aria-label", label);
  const output = element("span", "", "—");
  line.append(element("span", "", label), meter, output);
  return { line, meter, output };
}

function renderMeter({ meter, output, line }, channels, sharedClip = false) {
  const levels = channels.map(displayedMeterLevel).filter(Number.isFinite);
  const current = levels.length > 0;
  const level = current ? Math.max(...levels) : -60;
  meter.value = Math.max(-60, Math.min(40, level));
  meter.hidden = !current;
  const clip = sharedClip || channels.some(channel => channel.clip === true);
  output.textContent = (current ? levelFormat.format(level) + " dB" : "—") + (clip ? " · CLIP" : "");
  line.dataset.clip = String(clip);
  return current || clip;
}

export function mountDeviceOverview(panel, adapter, transportLabel) {
  const overview = element("section", "shell device-overview");
  overview.id = "host-overview";
  const heading = element("h2", "", t("Connected DSPs"));
  heading.id = "host-overview-title";
  overview.setAttribute("aria-labelledby", heading.id);
  overview.hidden = true;
  const list = element("div", "device-overview-list");
  overview.append(heading, list);
  panel.after(overview);
  const rows = new Map();
  let timer;
  let controller;
  let selected, select;

  function addRow(id) {
    const item = element("article", "device-overview-item");
    item.dataset.deviceId = id;
    const title = button("", "button", "device");
    title.addEventListener("click", () => select?.(id));
    const connection = element("p", "device-overview-connection");
    const meters = [meterRow(t("Inputs")), meterRow(t("Outputs"))];
    item.append(title, connection, ...meters.map(row => row.line));
    list.append(item);
    const row = { item, title, connection, meters, unavailable: false };
    rows.set(id, row);
    return row;
  }

  function render(device) {
    const row = rows.get(device.id) ?? addRow(device.id);
    const active = device.id === selected;
    row.title.textContent = device.label || device.id;
    row.title.disabled = !device.connected || !select;
    if (active) row.title.setAttribute("aria-current", "true");
    else row.title.removeAttribute("aria-current");
    const details = [transportLabel(device.transport), device.firmware].filter(Boolean).join(" · ");
    const state = device.connected ? row.unavailable ? "Meters unavailable" : "Connected" : "Disconnected";
    row.connection.textContent = details ? details + " · " + t(state) : t(state);
    for (const meter of row.meters) meter.line.hidden = !device.connected;
    return row;
  }

  async function readMeter(device, row, signal) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 3500);
    const requestSignal = AbortSignal.any([signal, deadline.signal]);
    let cancel, data;
    try {
      const unavailable = new Promise(resolve => {
        cancel = () => resolve(null);
        requestSignal.addEventListener("abort", cancel, { once: true });
      });
      data = await Promise.race([adapter.readDeviceMeters(device.id, { signal: requestSignal }), unavailable]);
    } catch {
      // An unavailable device does not alter the other readings.
    } finally {
      clearTimeout(timer);
      requestSignal.removeEventListener("abort", cancel);
    }
    if (signal.aborted || rows.get(device.id) !== row || row.device?.connected !== true) return;
    const fresh = data?.meter_fresh !== false && Array.isArray(data?.channels);
    const channels = fresh ? data.channels : [];
    const inputs = channels.filter(channel => /^In[A-D]$/.test(channel?.id));
    const outputs = channels.filter(channel => /^Out[1-8]$/.test(channel?.id));
    const inputLevel = renderMeter(row.meters[0], inputs, fresh && (data.mini_input?.clip === true || data.input_clip === true));
    const outputLevel = renderMeter(row.meters[1], outputs);
    row.unavailable = !inputLevel && !outputLevel;
    render(row.device);
  }

  function stop() {
    clearTimeout(timer);
    controller?.abort();
    controller = undefined;
  }

  async function refresh(signal) {
    if (document.hidden || signal.aborted) return;
    try {
      const devices = await adapter.listDevices({ signal });
      if (signal.aborted) return;
      const shown = new Set(devices.map(device => device.id));
      for (const [id, row] of rows) {
        if (shown.has(id)) continue;
        row.item.remove();
        rows.delete(id);
      }
      overview.hidden = devices.length < 2;
      for (const device of devices) {
        const row = rows.get(device.id) ?? addRow(device.id);
        if (row.device?.connected && !device.connected) row.meters.forEach(meter => renderMeter(meter, []));
        row.device = device;
        render(device);
        if (!device.connected || overview.hidden || row.sampling === signal) continue;
        row.sampling = signal;
        void readMeter(device, row, signal).finally(() => {
          if (row.sampling === signal) row.sampling = undefined;
        });
      }
    } catch {
      if (!signal.aborted) {
        for (const row of rows.values()) {
          row.meters.forEach(meter => renderMeter(meter, []));
          row.connection.textContent = t("Meters unavailable");
        }
      }
    } finally {
      if (!signal.aborted) {
        timer = setTimeout(() => refresh(signal), 1500);
      }
    }
  }

  function resume() {
    stop();
    if (document.hidden) return;
    controller = new AbortController();
    void refresh(controller.signal);
  }

  document.addEventListener("visibilitychange", () => document.hidden ? stop() : resume());
  window.addEventListener("pagehide", stop);
  window.addEventListener("pageshow", resume);
  function bindSelection(id, choose) {
    selected = id;
    select = choose;
    for (const row of rows.values()) render(row.device);
  }

  resume();
  return { stop, resume, bindSelection };
}
