import { t } from "./i18n.js";
import { element, feedback, reloadButton, status } from "./settings-fields.js";
import { mountRoutingMatrix } from "./routing-matrix.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

export { matrixGainField } from "./routing-matrix.js";

export function createRoutingView(device, settings, forms, routingControls) {
  const { inputIds, outputIds, liveConsole, queueTask, cachedSettings } = device;
  const { beginView, readDeviceStatus, readStructured, sameView } = settings;
  const accessUpdates = new WeakMap();

  const openWorkspace = document.getElementById("open-routing-workspace");
  const workspace = document.getElementById("routing-workspace");
  openWorkspace.disabled = false;
  openWorkspace.addEventListener("click", () => {
    workspace.append(routingControls);
    showWorkspaceDialog(workspace, { fullscreen: true });
  });
  workspace.querySelector("header button").addEventListener("click", () => workspace.close());
  workspace.addEventListener("close", () => {
    if (workspace.open) return;
    workspace.before(routingControls);
    if (device.activeView === "routing") openWorkspace.focus({ preventScroll: true });
  });

  function matrixRow(row, channel) {
    if (row?.channel !== channel || !Array.isArray(row.inputs) || row.inputs.length !== inputIds.length) {
      throw new Error(t("Incomplete routing matrix response for {0}", channel));
    }
    const values = row.inputs.map((point, index) => {
      if (point?.channel !== inputIds[index] || (!Number.isFinite(point.gain_db) && point.gain_db !== null) ||
          (typeof point.enabled !== "boolean" && point.enabled !== null)) {
        throw new Error(t("Invalid routing matrix crosspoint for {0}", channel));
      }
      return point.gain_db === null ? null : point.gain_db.toFixed(1);
    });
    return { switches: row.inputs.map(point => point.enabled), values };
  }

  async function populateRouting(grid, channels, token, invalidateRead) {
    const readMatrix = async () => {
      const data = await readStructured("matrix-json");
      if (!Array.isArray(data.outputs) || data.outputs.length !== outputIds.length) {
        throw new Error(t("Incomplete routing matrix from the DSP"));
      }
      const settingsVersion = data.settings_version;
      if (cachedSettings && (typeof settingsVersion !== "string" || !/^[1-9][0-9]{0,18}$/.test(settingsVersion))) {
        throw new Error(t("The DSP settings snapshot is unavailable"));
      }
      const rows = outputIds.map((channel, index) => matrixRow(data.outputs[index], channel));
      return { rows, settingsVersion };
    };
    const initial = await readMatrix();
    if (!sameView(token)) return;
    const sync = mountRoutingMatrix(grid, { device, settings, channels, token, initial, readMatrix, invalidateRead });
    accessUpdates.set(grid, sync);
  }

  return function showRouting() {
    const token = beginView();
    routingControls.replaceChildren();
    settings.onStatusUpdate?.(() => accessUpdates.get(routingControls.querySelector(".routing-layout"))?.());
    if (liveConsole) {
      forms.manualRead(routingControls, t("Read routing matrix"), token, async (content, invalidateRead) => {
        const grid = element("div", "routing-layout");
        await populateRouting(grid, device.channels, token, invalidateRead);
        content.append(grid);
      }, cachedSettings);
      return;
    }
    reloadButton(routingControls, showRouting);
    const result = status(routingControls);
    const grid = element("div", "routing-layout");
    routingControls.append(grid);
    feedback(result, "pending", t("Reading routing matrix…"));
    void queueTask(async () => {
      if (!sameView(token)) return;
      try {
        const channels = await readDeviceStatus();
        if (!sameView(token)) return;
        await populateRouting(grid, channels, token);
        if (sameView(token)) feedback(result, "", "");
      } catch (error) {
        if (sameView(token)) feedback(result, "error", t("Read failed · {0}", error.message));
      }
    });
  };
}
