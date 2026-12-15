import { responseDb } from "./fir-design.js";
import { createFirPlot, frequencies } from "./fir-plot.js";
import { t } from "./i18n.js";
import { checkedFirBackup } from "./settings-diagnostics.js";
import { button, element, feedback, status } from "./settings-fields.js";

const emptyBackup = "The DSP has no readable FIR coefficients for this channel.";
const plotFloor = -120;

export function openFirCurve(device, channel, firmware, isCurrent) {
  const dialog = element("dialog", "fir-curve-dialog");
  const heading = element("h2", "", t("FIR curve · {0}", channel));
  heading.id = "fir-curve-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  const close = button(t("Close"), "button", "close");
  close.className = "icon-only";
  close.title = t("Close");
  close.autofocus = true;
  const header = element("header");
  header.append(heading, close);
  const body = element("div", "fir-curve-content");
  dialog.append(header, body);
  const result = status(body);
  feedback(result, "pending", t("Reading from the DSP…"));

  const lifetime = new AbortController();
  const { signal } = lifetime;
  let resize;
  const dismiss = () => dialog.close();
  close.addEventListener("click", dismiss);
  window.addEventListener("pagehide", dismiss, { signal });
  document.querySelector("#host-connection")?.addEventListener("disconnecting", dismiss, { signal });
  const unsubscribe = device.subscribeSurfaceDisplay(() => {
    if (!isCurrent()) dismiss();
  });
  dialog.addEventListener("close", () => {
    lifetime.abort();
    unsubscribe();
    resize?.disconnect();
    dialog.remove();
  }, { once: true });

  document.body.append(dialog);
  dialog.showModal();
  void readCurve();

  async function readCurve() {
    try {
      const data = await device.request(device.operationUrl("fir-backup", { channel }), { signal });
      if (!dialog.open || !isCurrent()) return;
      if (data?.firmware !== firmware) {
        throw new Error(t("DSP firmware does not match the last device status reading"));
      }
      const { coefficients, name } = checkedFirBackup(data, channel);
      const taps = Float32Array.from(coefficients);
      const values = frequencies.map(hz => Math.max(plotFloor, responseDb(taps, hz)));
      // Include unity, but let small room corrections use the available height.
      const low = Math.min(0, ...values), high = Math.max(0, ...values);
      const step = [1, 2, 3, 6, 12, 24].find(size => high - low <= size * 4) ?? 30;
      const top = Math.max(step, Math.ceil(high / step) * step);
      const bottom = Math.max(plotFloor, Math.min(-step, Math.floor(low / step) * step));
      const ticks = [];
      for (let db = top; db >= bottom; db -= step) ticks.push(db);
      const plot = createFirPlot("fir-curve-graph", t("Filter gain (dB) by frequency (Hz)"),
        ["stored"], bottom, top, { floor: plotFloor, gainTicks: ticks });
      plot.graph.setAttribute("role", "img");
      body.append(element("p", "fir-filename", name
        ? t("Stored FIR name · “{0}”", name) : t("No FIR filename stored")), plot.graph);
      result.hidden = true;
      resize = new ResizeObserver(() => {
        plot.layout();
        plot.draw("stored", frequencies, values);
      });
      resize.observe(plot.graph);
    } catch (error) {
      if (!dialog.open || !isCurrent()) return;
      const empty = error.httpStatus === 409 && [emptyBackup, t(emptyBackup)].includes(error.message);
      feedback(result, empty ? "" : "error", empty ? t(emptyBackup) : t("Read failed · {0}", error.message));
    }
  }
  return dismiss;
}
