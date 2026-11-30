import { t } from "./i18n.js";
import { button, element, feedback, option, status } from "./settings-fields.js";

const savedPlanKey = "dsp408.channel-link-plan.v1";
const planToken = /^v1-[cd]-[0-9a-f]{157}$/;
const channelId = /^(In[A-D]|Out[1-8])$/;

function validPlan(plan, hosted = false) {
  const token = plan?.plan;
  const validToken = hosted ? typeof token === "string" && token.length > 0 && token.length <= 16384 : planToken.test(token);
  return validToken && typeof plan.firmware === "string" && typeof plan.endpoint === "string" &&
    Number.isInteger(plan.active_slot) && ["create", "dissolve"].includes(plan.operation) &&
    Array.isArray(plan.members) && plan.members.length >= 2 && plan.members.every((id) => channelId.test(id));
}

function savedPlan() {
  try {
    const data = JSON.parse(localStorage.getItem(savedPlanKey));
    return validPlan(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

function savePlan(plan) {
  try {
    if (plan) localStorage.setItem(savedPlanKey, JSON.stringify(plan));
    else localStorage.removeItem(savedPlanKey);
  } catch {
    // The current page can retain the plan if browser storage is unavailable.
  }
}

export function mountLinkEdits(panel, device, settings, token, channel) {
  const controls = element("div", "settings-actions");
  const read = button(t("Read channel links"), "button", "refresh");
  const operation = element("select");
  operation.append(option("create", t("Create link group")), option("dissolve", t("Dissolve link group")));
  const bank = element("select");
  bank.append(option("inputs", t("Inputs")), option("outputs", t("Outputs")));
  if (device.outputIds.includes(channel)) bank.value = "outputs";
  const preview = button(t("Review link edit"), "button", "link");
  const choices = element("fieldset");
  const legend = element("legend", "", t("Channels"));
  const selection = element("div", "settings-actions");
  choices.append(legend, selection);
  const review = element("div");
  const operationLabel = element("label", "", t("Operation"));
  operationLabel.append(operation);
  const bankLabel = element("label", "", t("Bank"));
  bankLabel.append(bank);
  controls.append(read, operationLabel, bankLabel, preview);
  panel.append(controls, choices, review);
  const result = status(panel);

  let state;
  let plan = device.host ? undefined : savedPlan();
  let working = false;

  function post(action, values) {
    return device.request(device.operationUrl(action), {
      method: "POST",
      body: new URLSearchParams(values),
    }, undefined, 27000);
  }

  function run(message, action, failureMessage) {
    if (working || device.busy || !settings.sameView(token)) return;
    working = true;
    feedback(result, "pending", message);
    sync();
    const work = device.queueTask(async () => {
      try {
        await action();
        if (settings.sameView(token) && result.dataset.state === "pending") feedback(result, "", "");
      } catch (error) {
        if (settings.sameView(token)) feedback(result, "error", failureMessage ? failureMessage(error) : error.message);
      } finally {
        working = false;
        if (settings.sameView(token)) {
          render();
          sync();
        }
      }
    });
    void work.then(sync, sync);
  }

  async function readState() {
    const data = await device.request(device.operationUrl("link-edit-capabilities"));
    if (typeof data?.firmware !== "string" || typeof data.endpoint !== "string" ||
        !Array.isArray(data.inputs) || !Array.isArray(data.outputs)) {
      throw new Error(t("Invalid response from the router"));
    }
    if (device.host) {
      const saved = data.saved_plan;
      if (saved && (!validPlan(saved, true) || saved.endpoint !== data.endpoint || saved.firmware !== data.firmware))
        throw new Error(t("Invalid saved link plan"));
      plan = saved;
    }
    return data;
  }

  function render() {
    selection.replaceChildren();
    const create = operation.value === "create";
    for (const row of state?.[bank.value] ?? []) {
      if (!channelId.test(row?.channel)) continue;
      if (!create && (row.state !== "linked" || row.owner !== row.channel || !Array.isArray(row.members))) continue;
      const input = document.createElement("input");
      input.type = create ? "checkbox" : "radio";
      input.name = "link-channel";
      input.value = row.channel;
      input.disabled = create && row.state !== "independent";
      const group = row.state === "linked" && Array.isArray(row.members) ? ` · ${row.members.join(", ")}` :
        device.host && row.state !== "independent" ? ` · ${t("Unknown")}` : "";
      const label = element("label");
      label.append(input, document.createTextNode(row.channel + group));
      selection.append(label);
    }
    review.replaceChildren();
    if (!plan) return;

    const createPlan = plan.operation === "create";
    const preset = (plan.active_slot === 0 ? "F" : "U") + String(plan.active_slot).padStart(2, "0");
    review.append(element("p", "", t("{0} · {1} · Preset {2}", plan.firmware, plan.endpoint, preset)));
    review.append(element("p", "", createPlan ?
      t("{0} leads · Followers {1}", plan.members[0], plan.members.slice(1).join(", ")) :
      t("Dissolve group {0}", plan.members.join(", "))));
    review.append(element("p", "", createPlan ?
      t("The leader's processing settings replace the followers' settings.") :
      t("Each channel keeps its current stored settings.")));
    if (createPlan && (plan.fir_taps !== undefined || plan.copies_fir === true)) {
      review.append(element("p", "", t("The DSP also copies the leader's stored FIR coefficients.")));
    }
    if (plan.fir_taps !== undefined) review.append(element("p", "", t("Planned FIR taps: {0} / 4096", plan.fir_taps)));

    const actions = element("div", "settings-actions");
    const apply = button(t("Apply or resume saved link edit"), "button", "apply");
    const forget = button(t("Discard saved link plan"), "button", "close");
    apply.addEventListener("click", () => {
      if (!window.confirm(t("Apply the saved group change to {0}?", plan.endpoint))) return;
      const saved = plan;
      state = undefined;
      settings.discardCrossoverReadback();
      run(t("Applying channel links…"), async () => {
        const data = await post("link-edit-apply", { value: saved.plan, arg1: "1" });
        if (data?.ok !== true) throw new Error(t("Invalid response from the router"));
        plan = undefined;
        if (!device.host) savePlan(undefined);
        feedback(result, "success", t("Channel links confirmed by DSP readback."));
        try {
          if (device.host) await device.getCapabilities();
          state = await readState();
        } catch {
          // The verified apply reply remains valid even if the next read fails.
        }
      }, (error) => t("The link plan is still saved. {0}", error.message));
    });
    forget.addEventListener("click", () => {
      if (device.host) {
        run(t("Discard saved link plan"), async () => {
          const reply = await post("link-edit-discard", { value: plan.plan });
          if (reply?.ok !== true) throw new Error(t("Invalid saved link plan"));
          plan = undefined;
        });
      } else {
        plan = undefined;
        savePlan(undefined);
        feedback(result, "", "");
        render();
        sync();
      }
    });
    actions.append(apply, forget);
    review.append(actions);
  }

  function sync() {
    if (!settings.sameView(token)) return;
    const busy = working || device.busy;
    read.disabled = busy;
    operationLabel.hidden = !state || !!plan;
    bankLabel.hidden = operationLabel.hidden;
    preview.hidden = operationLabel.hidden;
    choices.hidden = operationLabel.hidden;
    operation.disabled = busy;
    bank.disabled = busy;
    choices.disabled = busy;
    const count = selection.querySelectorAll("input:checked").length;
    preview.disabled = busy || (operation.value === "create" ? count < 2 : count !== 1);
    for (const control of review.querySelectorAll("button")) control.disabled = busy;
  }

  read.addEventListener("click", () => {
    state = undefined;
    run(t("Reading channel links…"), async () => { state = await readState(); });
  });
  preview.addEventListener("click", () => {
    const selected = Array.from(selection.querySelectorAll("input:checked"), (input) => input.value).join("+");
    run(t("Reading channel links…"), async () => {
      const data = await post("link-edit-preview", { value: operation.value, channel: selected });
      if (!validPlan(data, Boolean(device.host)) || data.endpoint !== state?.endpoint || data.firmware !== state.firmware) {
        throw new Error(t("Invalid response from the router"));
      }
      plan = data;
      if (!device.host) savePlan(plan);
    });
  });
  selection.addEventListener("change", sync);
  for (const control of [operation, bank]) control.addEventListener("change", () => { render(); sync(); });
  render();
  sync();
  function loadHostLinks() {
    if (!settings.sameView(token) || state || working) return;
    const pending = device.pendingWork;
    if (pending.length) {
      void Promise.allSettled(pending).then(loadHostLinks);
      return;
    }
    sync();
    read.click();
  }
  if (device.host) queueMicrotask(loadHostLinks);
  return sync;
}
