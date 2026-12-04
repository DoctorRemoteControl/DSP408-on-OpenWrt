import { createChannelStrip } from "./output-channel.js";
import { t } from "./i18n.js";
import { FIR_MAX_BYTES, parseFirText } from "./fir-design.js";
import { button, channelLabel, controlCard, directChoiceField, element, errorCard, feedback, firTapCount, gainRange,
  makeField, numberField, readOnlyValues, reloadButton, status } from "./settings-fields.js";
import { mountChannelLinks } from "./settings-diagnostics.js";
import { canReadFirBackup, hasScalar, routerFir } from "./settings-capabilities.js";
import { openFirCurve } from "./settings-fir-curve.js";

export const firImportSize = FIR_MAX_BYTES;
const firNamePattern = /^[\x20-\x7E]{1,8}$/;
export const firImportName = {
  label: t("Name on DSP (1–8 ASCII characters)"), type: "text", maxLength: 8, pattern: firNamePattern.source,
};
const muteField = directChoiceField(t("Mute"), [["off", t("Off")], ["on", t("On")]]);
const muteValue = (muted) => typeof muted === "boolean" ? (muted ? "on" : "off") : undefined;

export const basicFields = [
  { op: "mute", key: "muted", field: muteField },
  { op: "gain", key: "gain_db", field: gainRange },
  { op: "delay", key: "delay_ms", field: numberField(t("Delay (ms)"), 0, 680) },
  { op: "phase", key: "phase", field: directChoiceField(t("Polarity"), [["normal", "0°"], ["inverted", "180°"]]) },
  { op: "name", key: "name", field: { label: t("Channel name"), type: "text", maxLength: 8, pattern: "[\\x20-\\x7E]*", required: false } },
];

export function createChannelView(device, settings, forms, channelSelect, channelControls) {
  const { outputIds, liveConsole, liveWrites, previewMode, writableStatus, cachedSettings,
    request, operationUrl, handleWriteError, queueTask } = device;
  const { beginView, sameView, onStatusUpdate, updateChannelLabels, readDeviceStatus,
    readStructured, firImportSupported } = settings;
  const { enableForms, manualRead, registerForm, valueFields } = forms;

  // The host contract makes the device-wide operation list optional.
  const allowsFirUpload = () => !device.host || !device.host.readOnly &&
    (!Array.isArray(device.host.writes) || device.canWriteOp("fir-upload"));

  async function showLiveChannelStatus(basic, channel, token) {
    await device.ready;
    while (liveWrites && sameView(token) && device.pendingWork.length) {
      await Promise.allSettled(device.pendingWork);
    }
    if (!sameView(token)) return;
    updateChannelLabels(device.channels);
    const current = device.channels.get(channel);
    if (!current) {
      feedback(status(controlCard(basic, t("Channel status"))), "error", t("Read the channel status under Overview → Gain first"));
    } else {
      basicSettings(basic, channel, token, current, !liveWrites || !writableStatus());
    }
  }

  function basicSettings(parent, channel, token, current, readOnly = false) {
    const updates = [];
    const fields = element("section", "channel-basic-fields");
    fields.setAttribute("aria-label", t("Channel settings"));
    const bank = outputIds.includes(channel) ? "output" : "input";
    const strip = createChannelStrip(fields, channel, bank, () => device.cachedSettingsVersion);
    strip.setName(current?.name);
    parent.append(fields);
    for (const { op, key, field } of basicFields) {
      const panel = element("div", "channel-basic-field");
      panel.dataset.setting = op;
      strip.place(panel, op);
      const reportedValue = (item) => {
        const value = op === "mute" ? muteValue(item?.[key]) : item?.[key];
        const valid = field.type === "number" ? Number.isFinite(value) : typeof value === "string";
        if (!valid) throw new Error(t("Invalid channel value"));
        return value;
      };
      const readBack = async (confirmed) => {
        // A host's scalar readback confirms the value but omits the next write revision.
        if (confirmed && !device.host) {
          if (op === "name") updateChannelLabels(device.channels);
          return [reportedValue(confirmed)];
        }
        return [reportedValue((await readDeviceStatus()).get(channel))];
      };
      let previous, mode;
      let updateField;
      const update = (item, freshRead) => {
        if (op === "name") strip.setName(item?.name);
        const known = op === "mute" ? typeof item?.[key] === "boolean" : item?.[key] != null;
        panel.hidden = !hasScalar(device, channel, op, key);
        const nextMode = panel.hidden ? "hidden" : !known ? "unknown" :
          !readOnly && settings.settingSupported(op, channel) && (cachedSettings || writableStatus()) ? "edit" : "read";
        if (op === "name" && nextMode !== "edit") panel.hidden = true;
        if (!freshRead && item === previous && mode === nextMode) return;
        if (nextMode !== mode) {
          mode = nextMode;
          panel.replaceChildren();
          updateField = undefined;
          try {
            if (panel.hidden) return;
            if (mode === "read") {
              updateField = readOnlyValues(panel, [field], [reportedValue(item)]);
              panel.append(element("p", "control-feedback", t("Read only")));
            } else if (mode === "edit") {
              updateField = valueFields(panel, { op, channel, token, specs: [field],
                createControl: spec => strip.control(op, spec), preferReadback: true,
                values: [reportedValue(item)], readBack, fromCache: cachedSettings, applyOnChange: !field.directChoice,
                getSettingsVersion: (cachedSettings || device.host) ? () => device.cachedSettingsVersion : undefined });
            } else if (mode === "unknown") {
              readOnlyValues(panel, [field], [t("Unknown")]);
              panel.append(element("p", "control-feedback", t("Read only")));
            }
          } catch (error) {
            errorCard(panel, error);
          }
        } else if (updateField) {
          updateField([reportedValue(item)]);
        }
        previous = item;
      };
      update(current);
      updates.push(update);
    }
    return (item, freshRead = false) => {
      for (const update of updates) update(item, freshRead);
    };
  }

  function showCachedChannelStatus(basic, channel, token) {
    let previousMode;
    let updateBasic;
    const render = () => {
      const current = device.channels.get(channel);
      const canEditFirmware = liveWrites && device.firmware === device.capabilities?.firmware;
      const mode = !current ? "waiting" : canEditFirmware ? "forms" : "values";
      if (mode !== previousMode) {
        basic.replaceChildren();
        updateBasic = undefined;
        if (current) {
          updateBasic = basicSettings(basic, channel, token, current, mode !== "forms");
        } else {
          const panel = controlCard(basic, t("Channel status"));
          feedback(status(panel), "pending", t("Waiting for channel settings …"));
        }
      }
      updateBasic?.(current);
      previousMode = mode;
    };
    onStatusUpdate(render);
    render();
  }

  function firFileNameControl(panel, channel, token) {
    manualRead(panel, t("Read stored filename"), token, async (content) => {
      const data = await readStructured("fir-file-name", { channel });
      if (data.channel !== channel || typeof data.name !== "string") {
        throw new Error(t("Invalid FIR filename response for {0}", channel));
      }
      content.append(element("p", "control-feedback", data.name
        ? t("Stored FIR name · “{0}”", data.name) : t("No FIR filename stored")));
    }, cachedSettings);
  }

  function firImportControls(panel, channel, token, openImport) {
    if (outputIds.includes(channel)) {
      panel.append(element("p", "control-feedback", t("The filter takes effect in FIR mode.")));
    }
    const form = element("form", "control-form");
    const fields = element("fieldset", "settings-fields");
    const { label: fileLabel, field: fileField } = makeField({ label: t("FIR file"), type: "file" });
    const { label: nameLabel, field: nameField } = makeField(firImportName);
    nameField.title = t("1 to 8 printable ASCII characters");
    const actions = element("div", "settings-actions");
    const apply = button(t("Import FIR file"), "submit", "import");
    actions.append(apply);
    fields.append(fileLabel, nameLabel);
    form.append(fields, actions);
    const result = status(form);
    panel.append(form);

    let selection;
    let suggestedName = "";
    let initialName = "";
    let uploading = false;
    const discardSelection = () => {
      selection = undefined;
      fileField.value = "";
    };
    const validName = (name) => firNamePattern.test(name) && Boolean(name.trim());
    const canWrite = () => sameView(token) && form.isConnected && allowsFirUpload() && firImportSupported(channel);
    const render = () => {
      if (selection?.settingsVersion !== undefined && selection.settingsVersion !== device.cachedSettingsVersion) {
        discardSelection();
        feedback(result, "error", t("DSP settings changed · Review the current settings and select the FIR file again"));
      }
      fields.disabled = uploading || !canWrite();
      apply.disabled = fields.disabled || !selection || !validName(nameField.value);
    };
    registerForm(form, {
      hasDraft: () => Boolean(fileField.files.length) || nameField.value !== initialName,
      enable: render,
    });
    const instructions = t("Choose a text file containing {0} FIR coefficients.", firTapCount);
    feedback(result, "", instructions);
    render();

    async function reviewFile() {
      const file = fileField.files[0];
      const settingsVersion = cachedSettings || device.host ? device.cachedSettingsVersion : undefined;
      selection = undefined;
      const stem = file?.name.replace(/\.[^.]+$/, "") ?? "";
      if (!nameField.value.trim() || nameField.value === suggestedName) {
        suggestedName = validName(stem) ? stem : "";
        nameField.value = suggestedName;
        initialName = suggestedName;
      }
      render();
      if (!file) {
        feedback(result, "", instructions);
        return;
      }

      feedback(result, "pending", t("Checking “{0}”…", file.name));
      let errorMessage;
      let bytes;
      try {
        if (file.size > firImportSize) throw new Error(t("File exceeds 32 KiB"));
        bytes = await file.arrayBuffer();
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        parseFirText(text);
      } catch (error) {
        errorMessage = error instanceof TypeError ? t("The file must contain UTF-8 text") : error.message;
      }

      if (!sameView(token) || !form.isConnected || fileField.files[0] !== file) return;
      if (errorMessage) {
        feedback(result, "error", t("“{0}” · {1}", file.name, errorMessage));
      } else {
        selection = { file, bytes, settingsVersion };
        feedback(result, "", t("“{0}” · {1} FIR coefficients", file.name, firTapCount));
      }
      render();
      return selection?.file === file;
    }
    fileField.addEventListener("change", reviewFile);
    async function prepare(file) {
      if (!canWrite() || uploading) throw new Error(t("Channel settings are not ready"));
      const transfer = new DataTransfer();
      transfer.items.add(file);
      fileField.files = transfer.files;
      const ready = await reviewFile();
      if (ready) {
        openImport(true);
        requestAnimationFrame(() => {
          apply.scrollIntoView({ block: "nearest" });
          (apply.disabled ? nameField : apply).focus({ preventScroll: true });
        });
      }
      return ready;
    }
    nameField.addEventListener("input", render);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const name = nameField.value;
      if (!canWrite() || device.busy || !selection || selection.file !== fileField.files[0] || !validName(name)) return;
      const { file, bytes, settingsVersion } = selection;
      const target = `${previewMode ? t("DSP408 test mode") : "DSP408"} · ${channelLabel(device.channels, channel)}`;
      if (!window.confirm(t("Import FIR file with {0} coefficients?\nTarget · {1}\nFile · “{2}”\nName on DSP · “{3}”", firTapCount, target, file.name, name))) return;

      uploading = true;
      render();
      feedback(result, "pending", t("Uploading and reading back FIR coefficients…"));
      try {
        await queueTask(async () => {
          if (!sameView(token) || selection?.file !== file) return;
          if (!canWrite()) {
            feedback(result, "error", cachedSettings ? t("Channel settings are not ready") :
              t("Read the channel status under Overview → Gain first"));
            return;
          }
          try {
            const params = { channel, value: name };
            if (settingsVersion) params.settings_version = settingsVersion;
            const data = await request(operationUrl("fir-upload", params), {
              method: "POST",
              headers: { "Content-Type": "text/plain" },
              body: bytes,
            }, undefined, 32000);
            if (data?.ok !== true) throw new Error(t("The response did not confirm the change"));
            discardSelection();
            initialName = name;
            feedback(result, "success", t("{0} · {1} FIR coefficients read back and verified", channel, firTapCount));
          } catch (error) {
            handleWriteError(error);
            const conflict = error.httpStatus === 409;
            if (conflict) discardSelection();
            const message = conflict
              ? t("{0} · Select the FIR file again", error.message)
              : t("FIR import could not be confirmed · {0}", error.message);
            try {
              await readDeviceStatus();
              feedback(result, "error", message);
            } catch (readError) {
              feedback(result, "error", t("{0} · Could not read channel status · {1}", message, readError.message));
            }
          }
        });
      } finally {
        uploading = false;
        render();
      }
    });
    return { render, prepare };
  }

  function mountChannelFir(workspace, channel, token) {
    const panel = controlCard(workspace, "FIR");
    const title = panel.querySelector("h3");
    title.id = "channel-fir-title";
    panel.setAttribute("aria-labelledby", title.id);
    const actions = element("div", "settings-actions");
    const draw = button(t("Draw filter"), "button", "eq");
    draw.setAttribute("aria-haspopup", "dialog");
    const view = button(t("View FIR curve"), "button", "eq");
    view.setAttribute("aria-haspopup", "dialog");
    const choose = button(t("Import file"), "button", "import");
    let storedName;
    const files = element("div", "channel-fir-file");
    files.id = "channel-fir-import";
    choose.setAttribute("aria-controls", files.id);
    actions.append(view, draw, choose);
    panel.append(actions, files);

    function openImport(open) {
      files.hidden = !open;
      choose.setAttribute("aria-expanded", String(open));
    }
    choose.addEventListener("click", () => openImport(files.hidden));
    let upload;
    let closeCurve;
    view.addEventListener("click", () => {
      const { targetIdentity, firmware } = device;
      const isCurrent = () => sameView(token) && targetIdentity === device.targetIdentity &&
        firmware === device.firmware && canReadFirBackup(device, channel);
      if (!targetIdentity || !firmware || !isCurrent()) return;
      closeCurve?.();
      closeCurve = openFirCurve(device, channel, firmware, isCurrent);
    });
    draw.addEventListener("click", async () => {
      const { openFirPainter } = await import("./fir-painter.js");
      if (sameView(token) && !draw.hidden) {
        openFirPainter({ channel, prepareUpload: firImportSupported(channel) ? upload?.prepare : undefined });
      }
    });

    openImport(false);
    function sync() {
      const advertised = firImportSupported(channel, false);
      const canDraw = advertised || device.firmware === "FIR408 V0113P" &&
        (outputIds.includes(channel) || channel === "InA" || channel === "InB");
      const canImport = advertised && device.channels.has(channel) && device.firmware === device.capabilities?.firmware &&
        (!liveConsole || liveWrites) && allowsFirUpload();
      const showName = canImport || liveConsole && routerFir(device);
      const canView = canReadFirBackup(device, channel);
      view.hidden = !canView;
      view.disabled = !device.firmware || !device.targetIdentity;
      draw.hidden = !canDraw;
      panel.hidden = !canView && !canDraw && !showName;
      const label = canView || canDraw ? "FIR" : t("FIR filename");
      if (title.textContent !== label) title.textContent = label;
      if (showName && !storedName) {
        storedName = element("div");
        files.before(storedName);
        firFileNameControl(storedName, channel, token);
      } else if (!showName && storedName) {
        storedName.remove();
        storedName = undefined;
      }
      choose.hidden = !canImport;
      if (canImport !== Boolean(upload)) {
        openImport(false);
        files.replaceChildren();
        upload = canImport ? firImportControls(files, channel, token, openImport) : undefined;
      }
      upload?.render();
    }
    onStatusUpdate(sync);
    sync();
    return () => closeCurve?.();
  }

  return function showChannel(preferredField) {
    const channel = channelSelect.value;
    const token = beginView();
    channelControls.replaceChildren();
    const workspace = element("div", "channel-workspace");
    const basic = element("div");
    const links = element("div", "control-grid");
    workspace.append(basic);
    const syncLinks = mountChannelLinks(links, device, settings, token, channel);
    if (syncLinks) onStatusUpdate(syncLinks);
    // Reads can finish after the channel opens. Focus the requested field once it exists.
    let focusField;
    if (preferredField === "delay") {
      focusField = new MutationObserver(() => {
        const field = basic.querySelector('form[data-op="delay"] input:enabled');
        if (field && sameView(token)) {
          field.focus();
          focusField.disconnect();
        }
      });
      focusField.observe(basic, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    }
    if (device.linkEditorOnly) {
      workspace.append(links);
      channelControls.append(workspace);
      return;
    }

    const closeFir = mountChannelFir(workspace, channel, token);
    const dispose = () => {
      focusField?.disconnect();
      closeFir();
    };
    workspace.append(links);
    const toolbar = element("div", "channel-toolbar");
    if (!liveConsole) reloadButton(toolbar, refresh);
    workspace.prepend(toolbar);

    if (liveConsole) {
      channelControls.append(workspace);
      if (cachedSettings) showCachedChannelStatus(basic, channel, token);
      else void showLiveChannelStatus(basic, channel, token);
      return dispose;
    }

    const result = status(workspace);
    toolbar.after(result);
    channelControls.append(workspace);
    let updateBasic;
    let refreshing = false;
    if (device.host) onStatusUpdate(() => {
      if (!refreshing && writableStatus()) updateBasic?.(device.channels.get(channel));
    });
    function refresh() {
      if (refreshing || !sameView(token)) return;
      refreshing = true;
      feedback(result, "pending", t("Reading {0}…", channel));
      void queueTask(async () => {
        try {
          if (!sameView(token)) return;
          const channels = await readDeviceStatus();
          if (!sameView(token)) return;
          if (updateBasic) updateBasic(channels.get(channel), true);
          else updateBasic = basicSettings(basic, channel, token, channels.get(channel));
          enableForms(workspace);
          feedback(result, "", "");
        } catch (error) {
          if (sameView(token)) feedback(result, "error", t("Read failed · {0}", error.message));
        } finally {
          refreshing = false;
        }
      });
    }
    refresh();
    return dispose;
  };
}
