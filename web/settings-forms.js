import { t } from "./i18n.js";
import { appendButton, button, displayDecimal, element, feedback, gainAtPosition, gainPosition,
  makeField, readOnlyValues, sameNumericInput, showGainSliderValue, status, submitOnChange, updateDbPreview } from "./settings-fields.js";

export function createSettingForms(device, { onStatusUpdate, sameView, settingSupported }) {
  const { cachedSettings, handleWriteError, invalidateStatus, liveWrites, postSetting, queueTask,
    showReadError, writableStatus } = device;
  const formStates = new WeakMap();
  function registerForm(form, state) {
    formStates.set(form, state);
  }

  function hasDrafts(panel) {
    return Array.from(panel.querySelectorAll("form")).some((form) => formStates.get(form)?.hasDraft());
  }

  function replaceWithDrafts(content, next, savedForms) {
    for (const form of content.querySelectorAll(".control-form")) {
      const state = formStates.get(form);
      if (state?.snapshot) savedForms.set(state.key, state.snapshot());
    }
    for (const form of next.querySelectorAll(".control-form")) {
      const state = formStates.get(form);
      if (state?.restoreDraft && savedForms.has(state.key)) state.restoreDraft(savedForms.get(state.key));
    }
    content.replaceChildren(next);
  }

  const isGainSlider = (field) => field.dataset.gainSlider !== undefined;
  const numericField = (field) => field.type === "number" || isGainSlider(field);
  const fieldValue = (field) => {
    if (isGainSlider(field)) return String(gainAtPosition(Number(field.value)));
    return field.type === "checkbox" ? field.checked : field.value;
  };
  const sameValue = (field, first, second) => first === second ||
    (numericField(field) && sameNumericInput(field, first, second));
  const setFieldValue = (field, value) => {
    if (sameValue(field, fieldValue(field), value)) return;
    if (isGainSlider(field)) {
      field.value = String(gainPosition(Number(value)));
      showGainSliderValue(field);
    } else if (field.type === "checkbox") field.checked = value;
    else {
      field.value = value;
      updateDbPreview(field);
    }
  };

  function changeForm(panel, op, channel, token, getPayload, readBack, fieldValues, fields, action = t("Apply"),
      fromCache = false, getSettingsVersion, prefix = [], { successMessage, onDraftChange, requireDraft = false,
        controls = Array.from(fields.querySelectorAll("input, select")), canEdit = () => true, directChoice = false, applyOnChange = false, preferReadback = false } = {}) {
    const form = element("form", "control-form");
    form.dataset.op = op;
    const actions = element("div", "settings-actions");
    const apply = button(action, "submit", "apply");
    apply.disabled = device.busy;
    actions.hidden = directChoice || applyOnChange;
    form.toggleAttribute("data-auto-apply", applyOnChange);
    actions.append(apply);
    form.append(fields, actions);
    const result = status(form);
    panel.append(form);
    let sending = false;
    let draftVersion;
    let needsRead = false;
    const choices = fields.querySelectorAll(".setting-choices button");
    const valuesOnScreen = () => controls.map(fieldValue);
    let confirmedFields = valuesOnScreen();
    let conflicts = new Set();
    let writeFeedback = { state: "", message: "" };
    const isDraft = (index) => !sameValue(controls[index], fieldValue(controls[index]), confirmedFields[index]);
    const hasDraft = () => controls.some((_, index) => isDraft(index));
    const reviewCompanionFields = op === "crossover" || op === "fir-generator";
    const needsReview = () => reviewCompanionFields && conflicts.size > 0 && hasDraft();

    function snapshot() {
      return { confirmedFields, draftVersion, values: valuesOnScreen(), conflicts, writeFeedback };
    }

    function renderFeedback() {
      onDraftChange?.(hasDraft(), valuesOnScreen());
      const reviewing = needsReview();
      const actionLabel = reviewing ? t("Review changes") : action;
      if (apply.textContent !== actionLabel) apply.textContent = actionLabel;
      let { state, message } = writeFeedback;
      if (state !== "pending") {
        const fieldsToReview = reviewing ? [...conflicts] : [...conflicts].filter(isDraft);
        const changed = fieldsToReview.map((index) => {
          const field = controls[index];
          const current = confirmedFields[index];
          const label = field.labels?.[0]?.querySelector("span")?.textContent ?? t("Value");
          const choice = Array.from(field.options ?? []).find((option) => option.value === current);
          const shown = field.type === "checkbox" ? (current ? t("on") : t("off")) :
            numericField(field) ? displayDecimal(current) : choice?.textContent ?? current;
          return `${label} ${shown}`;
        });
        if (changed.length) {
          message = t("{0} · Current {1} · Review your draft", state === "error" ? message : t("DSP values changed"), changed.join(", "));
          state = "error";
        }
        if (state === "error" && hasDraft()) message += t(" · Draft kept");
      }
      if (result.dataset.state !== state || result.textContent !== message) feedback(result, state, message);
    }

    function report(state, message) {
      writeFeedback = { state, message };
      renderFeedback();
    }

    function restoreDraft(previous) {
      const nextConflicts = new Set();
      const hadCompoundDraft = reviewCompanionFields && controls.some((field, index) =>
        !sameValue(field, previous.values[index], previous.confirmedFields[index]));
      let confirmedValuesChanged = false;
      controls.forEach((field, index) => {
        const draft = previous.values[index];
        const current = confirmedFields[index];
        const currentChanged = !sameValue(field, current, previous.confirmedFields[index]);
        const changed = previous.conflicts.has(index) || currentChanged;
        confirmedValuesChanged ||= currentChanged;
        if (hadCompoundDraft && changed) nextConflicts.add(index);
        if (sameValue(field, draft, previous.confirmedFields[index]) || sameValue(field, current, draft)) {
          setFieldValue(field, current);
          return;
        }
        if (changed) nextConflicts.add(index);
        setFieldValue(field, draft);
      });
      conflicts = reviewCompanionFields && !hasDraft() ? new Set() : nextConflicts;
      draftVersion = hasDraft() ? previous.draftVersion : undefined;
      writeFeedback = previous.writeFeedback;
      if (reviewCompanionFields && confirmedValuesChanged && writeFeedback.state === "success") {
        writeFeedback = { state: "", message: t("DSP settings changed · Showing current values") };
      }
      renderFeedback();
    }

    function renderConfirmed(actual, keepDraft) {
      const previous = keepDraft ? snapshot() : undefined;
      confirmedFields = fieldValues(actual);
      if (previous) {
        restoreDraft(previous);
      } else {
        conflicts = new Set();
        draftVersion = undefined;
        controls.forEach((field, index) => setFieldValue(field, confirmedFields[index]));
      }
    }

    const enable = () => {
      const editable = canEdit() && writableStatus() && settingSupported(op, channel) && !sending && !needsRead &&
        (!getSettingsVersion || getSettingsVersion());
      fields.disabled = !editable;
      apply.disabled = !editable || (requireDraft && !hasDraft()) || Boolean(cachedSettings && device.busy);
      for (const choice of choices) choice.disabled = apply.disabled;
    };
    registerForm(form, {
      key: JSON.stringify([op, channel, prefix]), snapshot, restoreDraft,
      hasDraft, enable,
    });
    if (cachedSettings) enable();
    fields.addEventListener("input", (event) => {
      const index = controls.indexOf(event.target);
      if (device.host) draftVersion = hasDraft() ? draftVersion ?? getSettingsVersion?.() : undefined;
      if (reviewCompanionFields) {
        if (!hasDraft()) conflicts.clear();
      } else if (index >= 0 && !isDraft(index)) {
        conflicts.delete(index);
      }
      if (writeFeedback.state === "success") writeFeedback = { state: "", message: "" };
      renderFeedback();
      if (requireDraft) enable();
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!sameView(token) || !canEdit() || device.busy || sending || needsRead || !writableStatus() || !settingSupported(op, channel)) return;
      const choice = directChoice ? event.submitter?.value : undefined;
      if (directChoice && (!choice || choice === confirmedFields[0])) return;
      const version = draftVersion ?? getSettingsVersion?.();
      if ((getSettingsVersion && !version) || (requireDraft && !hasDraft())) return;
      if (needsReview()) {
        conflicts = new Set();
        draftVersion = getSettingsVersion?.();
        report("", t("Draft reviewed · Apply to send the displayed values"));
        return;
      }
      const values = directChoice ? [...prefix, choice] : getPayload();
      const view = document.getElementById(`view-${device.activeView}`);
      const submitButtons = view.querySelectorAll(".control-form button[type=submit]:enabled");
      const autoFields = view.querySelectorAll(".control-form[data-auto-apply] > fieldset:enabled");
      sending = true;
      fields.disabled = true;
      for (const other of autoFields) other.disabled = true;
      for (const submit of submitButtons) submit.disabled = true;
      report("pending", t("Sending change…"));
      void queueTask(async () => {
        let writeError;
        let confirmed;
        try {
          if (!sameView(token)) return;
          if (liveWrites && !writableStatus()) {
            report("error", cachedSettings ? t("Channel settings are not ready") :
              t("Read the channel status under Overview → Gain first"));
            return;
          }
          try {
            confirmed = await postSetting(op, channel, values, version);
          } catch (error) {
            writeError = error;
            handleWriteError(error);
          }

          if (liveWrites || sameView(token)) {
            const actual = await readBack(confirmed?.acknowledgedOnly ? undefined : confirmed);
            if (sameView(token)) {
              renderConfirmed(actual, !preferReadback && (cachedSettings || device.host) && Boolean(writeError));
              if (device.host && writeError?.httpStatus === 409) draftVersion = getSettingsVersion?.();
              const differs = preferReadback && !confirmed?.acknowledgedOnly &&
                !sameValue(controls[0], values[0], confirmedFields[0]);
              if (writeError) report("error", t("Change could not be confirmed · {0}", writeError.message));
              else if (differs) {
                const shown = controls[0].getAttribute("aria-valuetext") || String(actual[0]);
                report("error", t("Requested {0} · DSP reports {1}", values[0], shown));
              } else if (confirmed?.acknowledgedOnly) report("", t("Command accepted · Readback pending"));
              else report("success", successMessage?.(confirmed, actual) ?? t("Change confirmed"));
            }
          }
        } catch (error) {
          if (liveWrites) invalidateStatus();
          needsRead = !cachedSettings && !fromCache;
          const message = writeError ? t("Change could not be confirmed · {0}", writeError.message) : t("DSP acknowledged the change");
          report("error", t("{0} · Readback failed · {1}", message, error.message));
          // Keep the form disabled until a fresh read replaces its values.
          return;
        } finally {
          sending = false;
          for (const other of autoFields) {
            if (other !== fields) other.disabled = !writableStatus();
          }
          for (const submit of submitButtons) {
            if (submit !== apply) submit.disabled = !writableStatus();
          }
        }
        enableForms(view);
      });
    });
    if (applyOnChange) submitOnChange(form, fields);
    return (actual) => {
      if (needsRead) {
        needsRead = false;
        writeFeedback = { state: "", message: "" };
        enable();
      }
      renderConfirmed(actual, true);
    };
  }

  function enableForms(panel) {
    for (const form of panel.querySelectorAll(".control-form")) {
      formStates.get(form)?.enable?.();
    }
  }

  function valueFields(panel, { op, channel, token, specs, values, readBack, prefix = [], action, fromCache,
      getSettingsVersion, successMessage, onDraftChange, requireDraft, canEdit, readOnlyMessage, applyOnChange, createControl = makeField, preferReadback, fieldOrder }) {
    if (!settingSupported(op, channel) || (!cachedSettings && !writableStatus())) {
      const update = readOnlyValues(panel, specs, values, fieldOrder);
      panel.append(element("p", "control-feedback", readOnlyMessage ?? t("Read only")));
      return update;
    }

    const fields = element("fieldset", "settings-fields");
    const controls = specs.map(spec => createControl(spec));
    const ordered = fieldOrder ? fieldOrder.map(index => controls[index]) : controls;
    for (const { label } of ordered) fields.append(label);
    const fieldValues = (actual) => {
      return controls.map(({ field, showSelected }, index) => {
        const value = String(actual[index] ?? "");
        showSelected?.(value);
        let next = value;
        if (field.tagName === "SELECT") {
          const available = Array.from(field.options).some((item) => item.value === value);
          field.options[0].textContent = available ? t("Select an option") : t("DSP value {0} · Select an option", value);
          if (!available) next = "";
        }
        return next;
      });
    };
    const initial = fieldValues(values);
    controls.forEach(({ field }, index) => setFieldValue(field, initial[index]));
    const payload = () => [...prefix, ...controls.map(({ field }, index) =>
      specs[index].storedDb ? String(specs[index].storedDb(field.value)) : fieldValue(field))];
    return changeForm(panel, op, channel, token, payload,
      readBack, fieldValues, fields, action, fromCache, getSettingsVersion, prefix,
      { successMessage, onDraftChange, requireDraft: requireDraft ?? applyOnChange, canEdit, applyOnChange, preferReadback,
        controls: controls.map(({ field }) => field), directChoice: specs[0]?.directChoice });
  }

  function manualRead(parent, label, token, render, fromCache = false, toolbar) {
    let control, loading = false, loadedAt, retryAfter = 0;
    const savedForms = new Map();
    const content = element("div");
    // Only navigation controls supply a focus key for replacement during a cached refresh.
    const canRefresh = (focused) => !content.contains(focused) || Boolean(focused.dataset.refreshFocus);
    const read = () => {
      if (!sameView(token) || loading || (fromCache && !device.cachedReady)) return;
      loading = true;
      const recording = device.cachedRecordedAt;
      if (control) control.disabled = true;
      if (!fromCache || loadedAt === undefined)
        feedback(result, "pending", fromCache ? t("Loading channel settings…") : t("Reading from the DSP…"));
      void queueTask(async () => {
        try {
          if (!fromCache) await device.ready;
          if (!sameView(token)) return;
          const next = document.createDocumentFragment();
          await render(next, () => { loadedAt = undefined; });
          const focused = document.activeElement;
          // A write can be queued on the displayed controls while this read is in flight.
          if (!sameView(token) || content.querySelector('[aria-busy="true"]') || (fromCache && !canRefresh(focused))) return;
          const focusKey = fromCache && content.contains(focused) && focused.dataset.refreshFocus;
          if (fromCache || parent.closest("#channel-controls, #crossover-controls, #dynamics-controls")) replaceWithDrafts(content, next, savedForms);
          else content.replaceChildren(next);
          if (focusKey && document.activeElement === document.body) {
            content.querySelector(`[data-refresh-focus="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
          }
          loadedAt = recording;
          if (liveWrites || device.host) enableForms(content);
          feedback(result, "", "");
        } catch (error) {
          retryAfter = Date.now() + 3000;
          if (liveWrites && !fromCache) showReadError(error);
          if (sameView(token)) {
            if (liveWrites && !fromCache) {
              content.replaceChildren();
              enableForms(parent.closest(".view"));
            }
            feedback(result, "error", t("Read failed · {0}", error.message));
          }
        } finally {
          loading = false;
          if (control) control.disabled = false;
        }
      });
    };
    if (!fromCache) {
      const actions = toolbar ?? element("div", "settings-actions");
      control = appendButton(actions, label, read, "refresh");
      if (toolbar) {
        control.classList.add("icon-only");
        control.title = label;
        control.setAttribute("aria-label", label);
      } else parent.append(actions);
    }
    const result = status(parent);
    parent.append(content);
    if (fromCache) {
      let showingCacheStatus = false;
      const sync = () => {
        if (!parent.isConnected || loading || Date.now() < retryAfter) return;
        if (!device.cachedReady) {
          const error = device.cachedError;
          if (error || loadedAt === undefined || showingCacheStatus) {
            feedback(result, error ? "error" : "pending", error || t("Waiting for channel settings…"));
            showingCacheStatus = true;
          }
          return;
        }
        if (showingCacheStatus) {
          feedback(result, "", "");
          showingCacheStatus = false;
        }
        if (loadedAt !== device.cachedRecordedAt && canRefresh(document.activeElement)) read();
      };
      onStatusUpdate(sync);
      queueMicrotask(sync);
    }
    return read;
  }

  return { changeForm, enableForms, hasDrafts, manualRead, registerForm, replaceWithDrafts, valueFields };
}
