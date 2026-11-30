import { t } from "./i18n.js";
import { channelLabel, controlCard, displayDecimal, element, option } from "./settings-fields.js";

// Sparse replies contain only bands with confirmed device values.
export function geqBands(data, channel) {
  const bands = Array(31).fill(null);
  const invalid = () => new Error(t("Invalid GEQ response for {0}", channel));
  if (data?.channel !== channel || !Array.isArray(data.bands)) throw invalid();
  for (const row of data.bands) {
    const index = row?.band - 1;
    if (!Number.isInteger(row?.band) || index < 0 || index >= bands.length || bands[index] ||
        !Number.isFinite(row.frequency_hz) || row.frequency_hz <= 0 ||
        !Number.isFinite(row.gain_db) || Math.abs(row.gain_db) > 12) throw invalid();
    bands[index] = row;
  }
  return bands;
}

function bandChart(bands) {
  const list = element("dl", "geq-bands");
  bands.forEach((band, index) => {
    const column = element("div", "geq-band");
    const label = band ? displayDecimal(band.frequency_hz) + " Hz" : t("Band {0}", index + 1);
    const gain = band ? displayDecimal(band.gain_db.toFixed(1)) + " dB" : t("Unknown");
    const value = element("dd");
    const track = element("span", "geq-track");
    track.setAttribute("aria-hidden", "true");
    if (band) {
      const bar = element("span", "geq-level");
      bar.style.height = Math.abs(band.gain_db) / 24 * 100 + "%";
      if (band.gain_db < 0) bar.classList.add("cut");
      track.append(bar);
    }
    value.append(track, gain);
    column.append(element("dt", "", label), value);
    list.append(column);
  });
  return list;
}

export function createGeqView(device, settings, forms, controls) {
  let selected;
  return function render(fixedChannel) {
    const token = settings.beginView();
    controls.replaceChildren();
    const channels = device.inputIds.filter(id => device.host && device.canRead("geq-json", id));
    if (!channels.length || (fixedChannel && !channels.includes(fixedChannel))) {
      const note = element("p", "control-feedback");
      const update = () => {
        const firmware = device.firmware || device.capabilities?.firmware;
        const message = firmware === "FIR408 V0113P" ? t("This firmware has no input GEQ.") :
          firmware ? t("This host does not expose input GEQ values for {0}.", firmware) :
            t("Input GEQ values are unavailable on this connection.");
        if (note.textContent !== message) note.textContent = message;
      };
      update();
      settings.onStatusUpdate(update);
      if (!device.liveConsole && !device.firmware) {
        void device.queueTask(async () => {
          if (settings.sameView(token) && !device.firmware) await settings.readDeviceStatus();
          if (settings.sameView(token)) update();
        }).catch(() => { /* Keep the connection-level availability message. */ });
      }
      controls.append(note);
      if (device.host && !device.firmware && !device.capabilities) {
        void device.queueTask(async () => {
          if (!settings.sameView(token)) return;
          if (!device.firmware && !device.capabilities) await device.getCapabilities();
        }).then(update, update);
      }
      return;
    }

    const panel = controlCard(controls, t("Stored input GEQ · Read only"));
    const channel = fixedChannel ?? (channels.includes(selected) ? selected : channels[0]);
    if (!fixedChannel) {
      const label = element("label", "field");
      const selector = element("select");
      selector.append(...channels.map(id => option(id, channelLabel(device.channels, id))));
      selector.value = channel;
      selector.addEventListener("change", () => {
        selected = selector.value;
        render();
        controls.querySelector("select")?.focus();
      });
      label.append(element("span", "", t("Input")), selector);
      panel.append(label);
    }
    const read = forms.manualRead(panel, t("Refresh values"), token, async content => {
      const data = await settings.readStructured("geq-json", { channel });
      const bands = geqBands(data, channel);
      content.append(bands.some(Boolean) ? bandChart(bands) :
        element("p", "control-feedback", t("No confirmed GEQ bands for {0}.", channel)));
    });
    read();
  };
}
