import { formatMessage, language } from "./i18n.js";
import { compileSurface } from "./surface-layout.js";

const messages = {
  "Choose elements": "Elemente auswählen",
  "Loading …": "Wird geladen …",
  "No elements.": "Keine Elemente.",
  "Share surface": "Oberfläche freigeben",
  "Share {0}": "{0} freigeben",
  "User accounts": "Benutzerkonten",
  "Create a user under Users to share this surface.": "Lege unter Benutzer ein Konto an, um diese Oberfläche freizugeben.",
  "No compatible area. Check the device and channels under Users.": "Kein passender Bereich vorhanden. Prüfe Gerät und Kanäle unter Benutzer.",
  "Disabled": "Deaktiviert",
  "Cancel": "Abbrechen",
  "Saving …": "Wird gespeichert …",
  "The surface, area or account has changed. Reopen sharing to review the current permissions.": "Die Oberfläche, der Bereich oder das Konto hat sich geändert. Öffne die Freigabe erneut und prüfe die aktuellen Berechtigungen.",
  "Select a surface account and valid widget IDs.": "Wähle ein Oberflächenkonto und gültige Element-IDs aus.",
  "Select a configured area.": "Wähle einen eingerichteten Bereich aus.",
  "The surface grant limit has been reached.": "Die maximale Anzahl an Oberflächenfreigaben ist erreicht.",
  "New published surface": "Neue veröffentlichte Oberfläche",
  "Select a published surface": "Veröffentlichte Oberfläche auswählen",
  "Publish surface": "Oberfläche veröffentlichen",
  "Surface JSON": "JSON der Bedienoberfläche",
  "Open surface JSON file": "JSON-Datei öffnen",
  "Choose an area": "Bereich auswählen",
  "Area": "Bereich",
  "Delete surface": "Oberfläche löschen",
  "Delete surface {0} and its grants?": "Oberfläche {0} und ihre Freigaben löschen?",
  "Replace the published surface {0}? Existing grants for matching elements still apply.": "Veröffentlichte Oberfläche {0} ersetzen? Freigaben für Elemente mit derselben ID gelten weiterhin.",
  "Could not load control surfaces.": "Die Bedienoberflächen konnten nicht geladen werden.",
  "Save a surface in the control panel or import its JSON file here.": "Speichere eine Bedienoberfläche im Control Panel oder importiere hier ihre JSON-Datei.",
  "Import surface JSON": "Oberfläche aus JSON importieren",
  "Could not read the saved surface.": "Die gespeicherte Oberfläche konnte nicht gelesen werden.",
  "This ID is already published. Update the layout under Published control surfaces before assigning the new version.":
    "Diese ID ist bereits veröffentlicht. Aktualisiere das Layout unter Veröffentlichte Bedienoberflächen, bevor du die neue Version zuweist.",
  "The published layout differs from the local draft.": "Das veröffentlichte Layout unterscheidet sich vom lokalen Entwurf.",
  "Saved in this browser": "In diesem Browser gespeichert",
  "DSP for {0}": "DSP für {0}",
  "Choose a DSP": "DSP auswählen",
  "Status channel": "Kanal für Statusanzeige",
  "Choose a status channel": "Statuskanal auswählen",
  "No control surfaces have been published.": "Es wurden noch keine Bedienoberflächen veröffentlicht.",
  "The selected area does not include every DSP channel used by the surface.": "Der gewählte Bereich umfasst nicht alle DSP-Kanäle der Oberfläche.",
  "The surface is bound to another DSP.": "Die Bedienoberfläche ist an einen anderen DSP gebunden.",
  "Surface published.": "Oberfläche veröffentlicht.",
  "Surface deleted.": "Oberfläche gelöscht.",
  "Could not update the surface.": "Die Bedienoberfläche konnte nicht aktualisiert werden.",
  "The JSON file is larger than 64 KiB.": "Die JSON-Datei ist größer als 64 KiB.",
  "Invalid surface JSON, widget policy or area channels.": "Das JSON, die Elementregeln oder die Bereichskanäle sind ungültig.",
  "The surface or widget policy exceeds its size limit.": "Die Oberfläche oder ihre Elementregeln sind zu groß.",
  "The published surface limit has been reached.": "Die maximale Anzahl veröffentlichter Oberflächen ist erreicht.",
};

const tr = (message, ...values) => formatMessage(language === "de" ? messages[message] ?? message : message, values);

function el(tag, label, className) {
  const node = document.createElement(tag);
  if (label !== undefined) node.textContent = tr(label);
  if (className) node.className = className;
  return node;
}

function labelled(title, control) {
  const label = el("label");
  control.setAttribute("aria-label", tr(title));
  label.append(el("span", title), control);
  return label;
}

function action(label, type = "button") {
  const button = el("button", label);
  button.type = type;
  return button;
}

function options(select, placeholder, items, selected = select.value) {
  const empty = el("option", placeholder);
  empty.value = "";
  select.replaceChildren(empty, ...items.map(([value, name]) => {
    const item = el("option");
    item.value = value;
    item.textContent = name;
    return item;
  }));
  select.value = items.some(([value]) => value === selected) ? selected : "";
}

function sameWidgets(first, second) {
  const ids = new Set(second);
  return first.length === ids.size && first.every(id => ids.has(id));
}

function choiceCaption(name, id, duplicate) {
  const caption = el("span");
  caption.textContent = name;
  caption.title = id;
  if (duplicate) {
    const code = el("code");
    code.textContent = id;
    caption.append(" ", code);
  }
  return caption;
}

// Used for both a surface in the account form and a recipient in the sharing dialog.
function grantChoices(title, widgets, selected, id = title, duplicate = false) {
  const group = el("fieldset", undefined, "user-grant-group");
  group.setAttribute("aria-label", duplicate ? title + " " + id : title);
  const legend = el("legend");
  const whole = el("input");
  whole.type = "checkbox";
  whole.value = id;
  whole.disabled = !widgets.length;
  const label = el("label", undefined, "account-check");
  label.append(whole, choiceCaption(title, id, duplicate));
  legend.append(label);

  const details = el("details");
  const summary = el("summary", "Choose elements");
  const list = el("div", undefined, "surface-grant-elements");
  const inputs = widgets.map(widget => {
    const input = el("input");
    input.type = "checkbox";
    input.value = widget.id;
    input.checked = selected.includes(widget.id);
    const duplicateLabel = widgets.some(other => other !== widget && other.label === widget.label);
    const choice = el("label", undefined, "account-check");
    choice.append(input, choiceCaption(widget.label, widget.id, duplicateLabel));
    list.append(choice);
    return input;
  });
  const selection = () => inputs.filter(input => input.checked).map(input => input.value);
  function updateWhole() {
    const count = selection().length;
    whole.checked = count > 0 && count === inputs.length;
    whole.indeterminate = count > 0 && count < inputs.length;
  }
  whole.addEventListener("change", () => {
    for (const input of inputs) input.checked = whole.checked;
  });
  list.addEventListener("change", updateWhole);
  updateWhole();
  details.append(summary, list);
  group.append(legend, widgets.length ? details : el("small", "No elements."));
  return { group, selection };
}

// The editor stores version 1 surfaces at this origin. A local draft is published
// to the router only when an administrator saves a selection for an account.
function browserSurfaces() {
  const local = new Map();
  let unreadable = false;
  try {
    const library = JSON.parse(localStorage.getItem("dsp408.ui.surfaceLibrary.v1") ?? "{}");
    for (const item of library.surfaces ?? []) {
      try {
        const compiled = compileSurface(item);
        local.set(compiled.surface.id, compiled);
      } catch { unreadable = true; }
    }
  } catch { unreadable = true; }
  return { local, unreadable };
}

function sameLayout(compiled, published) {
  try {
    return JSON.stringify(compiled.surface) === JSON.stringify(compileSurface(published).surface);
  } catch { return false; }
}

export function mountUserGrants(root) {
  let records = null, grants = [], devices = [], canPublish = false, username = "";
  const groups = new Map(), imported = new Map();

  function savedWidgets(id) {
    return grants.find(grant => grant.username === username && grant.surface === id)?.widgets ?? [];
  }

  function changes() {
    const changed = [];
    for (const [id, group] of groups) {
      const previous = savedWidgets(id);
      const widgets = group.selection();
      if (!sameWidgets(previous, widgets)) changed.push({
        id, revision: group.revision, previous, widgets, compiled: group.compiled,
        device: group.device?.value, statusChannel: group.statusChannel?.value,
      });
    }
    return changed;
  }

  function render(draft = []) {
    groups.clear();
    root.replaceChildren();
    if (!records) {
      root.append(el("small", "Could not load control surfaces."));
      return;
    }
    const { local, unreadable } = canPublish ? browserSurfaces() : { local: new Map() };
    for (const [id, compiled] of imported) local.set(id, compiled);
    const entries = records.map(record => ({ surface: record.surface, revision: record.revision }));
    for (const [id, compiled] of local) {
      if (!records.some(record => record.id === id)) entries.push({ surface: compiled.surface, revision: "new", compiled });
    }
    for (const { surface, revision, compiled } of entries) {
      const { id, name, widgets } = surface;
      const saved = savedWidgets(id);
      const pending = draft.find(change => change.id === id && change.revision === revision &&
        sameWidgets(change.previous, saved) && (!compiled || JSON.stringify(compiled.surface) === JSON.stringify(change.compiled?.surface)));
      const duplicate = entries.some(entry => entry.surface.id !== id && entry.surface.name === name);
      const choices = grantChoices(name, widgets, pending?.widgets ?? saved, id, duplicate);
      if (local.has(id) && !compiled && !sameLayout(local.get(id), surface)) {
        choices.group.append(el("small", "The published layout differs from the local draft."));
      }
      if (compiled) {
        const eligible = devices.filter(item => !compiled.requiredDevice || item.id === compiled.requiredDevice);
        const device = el("select");
        options(device, "Choose a DSP", eligible.map(item => [item.id, item.label]),
          pending?.device ?? (eligible.length === 1 ? eligible[0].id : ""));
        const label = labelled("Choose a DSP", device);
        device.setAttribute("aria-label", tr("DSP for {0}", name));
        const statusChannel = compiled.channels.length ? null : statusChannelPicker(pending?.statusChannel);
        choices.group.querySelector("legend").append(el("small", "Saved in this browser"));
        choices.group.append(label);
        if (statusChannel) choices.group.append(labelled("Status channel", statusChannel));
        const updateScope = () => {
          const selected = choices.selection().length > 0;
          label.hidden = !selected || eligible.length === 1;
          device.disabled = !selected;
          device.required = selected;
          if (statusChannel) {
            statusChannel.parentNode.hidden = !selected;
            statusChannel.required = selected;
            statusChannel.disabled = !selected;
          }
        };
        choices.group.addEventListener("change", updateScope);
        updateScope();
        choices.device = device;
        choices.statusChannel = statusChannel;
      }
      root.append(choices.group);
      groups.set(id, { ...choices, compiled, revision });
    }
    if (!canPublish) {
      if (!entries.length) root.append(el("small", "No control surfaces have been published."));
      return;
    }
    if (!entries.length) root.append(el("small", "Save a surface in the control panel or import its JSON file here."));
    const feedback = el("small", unreadable ? "Could not read the saved surface." : "");
    feedback.setAttribute("role", "status");
    const file = el("input");
    file.type = "file";
    file.accept = ".json,application/json";
    file.hidden = true;
    const pick = action("Import surface JSON");
    pick.addEventListener("click", () => file.click());
    file.addEventListener("change", async () => {
      const selected = file.files[0];
      if (!selected) return;
      try {
        if (selected.size > 65536) throw new Error("The JSON file is larger than 64 KiB.");
        const compiled = compileSurface(JSON.parse(await selected.text()));
        if (!root.contains(file)) return;
        const record = records.find(item => item.id === compiled.surface.id);
        if (record && !sameLayout(compiled, record.surface)) {
          throw new Error("This ID is already published. Update the layout under Published control surfaces before assigning the new version.");
        }
        imported.set(compiled.surface.id, compiled);
        render(changes());
        groups.get(compiled.surface.id)?.group.querySelector("legend input")?.focus();
      } catch (error) {
        feedback.textContent = tr(Object.hasOwn(messages, error.message) ? error.message : "Could not read the saved surface.");
        file.value = "";
      }
    });
    root.append(file, pick, feedback);
  }

  return {
    edit(name) { username = name; render(); },
    setCatalog(surfaces, access, configuredDevices, publish = true) {
      const draft = changes();
      records = surfaces;
      grants = access;
      devices = configuredDevices;
      canPublish = publish;
      render(draft);
    },
    changes,
    saved(name, { id, widgets }) {
      username = name;
      grants = grants.filter(grant => grant.username !== name || grant.surface !== id);
      if (widgets.length) grants.push({ username: name, surface: id, widgets });
    },
    assignedSurfaceNames(name) {
      const ids = grants.filter(grant => grant.username === name).map(grant => grant.surface);
      return (records ?? []).filter(record => ids.includes(record.id)).map(record => record.surface.name);
    },
  };
}

export async function saveAccountSurface(account, username, recipientRevision, change) {
  const { id, compiled, widgets, revision, previous } = change;
  if (compiled) {
    if (!recipientRevision) throw new Error("Could not load control surfaces.");
    const scope = await publicationScope(account, compiled, change.device, change.statusChannel);
    await account("surfaces", { action: "share", ...publication(compiled, scope.id), revision: "new",
      scope_revision: scope.scope_revision, grants: [username, recipientRevision, "", widgets.join(",")].join(":") });
    return;
  }
  const body = { action: widgets.length ? "save" : "delete", username, id };
  if (widgets.length) body.widgets = widgets.join(",");
  if (revision) Object.assign(body, { revision, previous: previous.join(",") });
  if (recipientRevision) body.recipient_revision = recipientRevision;
  await account("surface-grants", body);
}

function publication(compiled, area) {
  const json = JSON.stringify(compiled.surface);
  if (new TextEncoder().encode(json).length > 65536) throw new Error("The JSON file is larger than 64 KiB.");
  const policy = compiled.policy.map(rule => [rule.widget, rule.operation, rule.channel, rule.min, rule.max].join(",")).join("\n");
  return { id: compiled.surface.id, area, json, policy };
}

function includesChannels(area, compiled) {
  const channels = area.channels.split(",");
  return channels.includes("*") || compiled.channels.every(channel => channels.includes(channel));
}

const channelIds = ["InA", "InB", "InC", "InD", "Out1", "Out2", "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"];

function statusChannelPicker(selected) {
  const select = el("select");
  options(select, "Choose a status channel", channelIds.map(id => [id, id]), selected);
  select.required = true;
  return select;
}

// Local layouts have no router scope yet. Reuse an exact channel scope without
// attaching a new publication to a broader area or modifying existing limits.
async function publicationScope(account, compiled, device, statusChannel) {
  if (!device || (compiled.requiredDevice && compiled.requiredDevice !== device)) {
    throw new Error("Choose a DSP");
  }
  const channels = channelIds.filter(id => compiled.channels.length ? compiled.channels.includes(id) : id === statusChannel);
  if (!channels.length) throw new Error("Choose a status channel");
  const csv = channels.join(",");
  const caption = channels.length > 3 ? channels[0] + " +" + (channels.length - 1) : channels.join(", ");
  let { areas } = await account("areas");
  // A concurrent publication may have taken the proposed ID for a different scope.
  // Never overwrite an area, including one subsequently edited by its administrator.
  for (let attempt = 0; attempt < 32; attempt++) {
    const existing = areas.find(item => /^surface-[1-9]\d*$/.test(item.id) && item.device === device &&
      item.channels === csv && item.scope_revision);
    if (existing) return existing;
    const ids = new Set(areas.map(item => item.id));
    let number = 1;
    while (ids.has("surface-" + number)) number++;
    const id = "surface-" + number;
    try {
      await account("areas", { action: "create", id, name: device + " · " + caption,
        device, channels: csv, min_gain: "-60", max_gain: "12" });
    } catch (error) {
      if (error.httpStatus !== 409 || error.message !== "This area ID is already in use.") throw error;
    }
    ({ areas } = await account("areas"));
    const created = areas.find(item => item.id === id && item.device === device && item.channels === csv && item.scope_revision);
    if (created) return created;
  }
  throw new Error("The selected area has changed. Reload and try again.");
}

export async function openSurfaceSharing(compiled, account, deviceId) {
  const { surface } = compiled;
  const dialog = el("dialog", undefined, "account-card surface-sharing");
  const title = el("h2");
  title.textContent = tr("Share {0}", surface.name);
  dialog.setAttribute("aria-label", title.textContent);
  const form = el("form");
  const fields = el("fieldset");
  const area = el("select");
  area.required = true;
  const feedback = el("p", "Loading …", "account-feedback");
  feedback.setAttribute("role", "status");
  const buttons = el("div", undefined, "account-actions");
  const save = action("Share surface", "submit");
  save.disabled = true;
  const cancel = action("Cancel");
  buttons.append(save, cancel);
  form.append(fields, feedback, buttons);
  dialog.append(title, form);
  (document.fullscreenElement ?? document.body).append(dialog);
  let revision, recipients, autoDevice, statusChannel;
  const scopeRevisions = new Map();

  async function load() {
    const [{ areas }, { users }, { surfaces }, { grants }] = await Promise.all(
      ["areas", "users", "surfaces", "surface-grants"].map(resource => account(resource)));
    if (!dialog.open) return;
    if (![areas, users, surfaces, grants].every(Array.isArray)) throw new Error(tr("Could not load control surfaces."));

    const record = surfaces.find(item => item.id === surface.id);
    revision = record?.revision ?? "new";
    const compatible = areas.filter(area => (!deviceId || deviceId === area.device) &&
      (!compiled.requiredDevice || compiled.requiredDevice === area.device) && includesChannels(area, compiled));
    for (const scope of compatible) scopeRevisions.set(scope.id, scope.scope_revision);
    const selectedArea = compatible.find(item => item.id === record?.area) ?? (compatible.length === 1 && compatible[0]);
    options(area, "Choose an area", compatible.map(item => [item.id, item.name]), selectedArea?.id);
    if (!record && !compatible.length) autoDevice = compiled.requiredDevice ?? deviceId;
    if (autoDevice) {
      if (!compiled.channels.length) {
        statusChannel = statusChannelPicker();
        fields.append(labelled("Status channel", statusChannel));
      }
    } else {
      fields.append(labelled("Area", area));
      if (!compatible.length) fields.append(el("small", "No compatible area. Check the device and channels under Users."));
    }

    const accounts = el("fieldset", undefined, "surface-recipients");
    accounts.append(el("legend", "User accounts"));
    recipients = users.filter(user => user.role === "surface").map(user => {
      const previous = grants.find(grant => grant.surface === surface.id && grant.username === user.username)?.widgets ?? [];
      const choices = grantChoices(user.username, surface.widgets, previous);
      if (user.enabled === false) choices.group.querySelector("legend").append(el("small", "Disabled"));
      accounts.append(choices.group);
      // The store prunes vanished elements. Send the original grant when the remaining selection is edited.
      return { username: user.username, revision: user.recipient_revision,
        previous, initial: choices.selection(), selection: choices.selection };
    });
    if (!recipients.length) accounts.append(el("small", "Create a user under Users to share this surface."));
    fields.append(accounts);
    feedback.textContent = "";
    save.disabled = !compatible.length && !autoDevice;
    (fields.querySelector("select, input") ?? cancel).focus();
  }

  try {
    dialog.showModal();
    return await new Promise((resolve, reject) => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue === "shared"), { once: true });
      cancel.addEventListener("click", () => dialog.close());
      dialog.addEventListener("cancel", event => { if (fields.disabled) event.preventDefault(); });
      void load().catch(error => { if (dialog.open) reject(error); });
      form.addEventListener("submit", async event => {
        event.preventDefault();
        if (save.disabled || (!area.value && !autoDevice)) return;
        fields.disabled = save.disabled = cancel.disabled = true;
        feedback.textContent = tr("Saving …");
        feedback.dataset.state = "";
        try {
          const scope = autoDevice ? await publicationScope(account, compiled, autoDevice, statusChannel?.value) :
            { id: area.value, scope_revision: scopeRevisions.get(area.value) };
          if (!scope.scope_revision) throw new Error("Could not load control surfaces.");
          const changes = [];
          for (const recipient of recipients) {
            const widgets = recipient.selection();
            if (!sameWidgets(widgets, recipient.initial)) {
              if (!recipient.revision) throw new Error("Could not load control surfaces.");
              changes.push([recipient.username, recipient.revision, recipient.previous.join(","), widgets.join(",")].join(":"));
            }
          }
          await account("surfaces", { action: "share", ...publication(compiled, scope.id),
            revision, scope_revision: scope.scope_revision, grants: changes.join("\n") });
          dialog.close("shared");
        } catch (error) {
          if (error.httpStatus === 401 || error.httpStatus === 403) {
            reject(error);
            return;
          }
          fields.disabled = save.disabled = cancel.disabled = false;
          const fallback = error.httpStatus === 409
            ? "The surface, area or account has changed. Reopen sharing to review the current permissions."
            : "Could not update the surface.";
          feedback.textContent = tr(Object.hasOwn(messages, error.message) ? error.message : fallback);
          feedback.dataset.state = "error";
          save.focus();
        }
      });
    });
  } finally {
    if (dialog.open) dialog.close();
    dialog.remove();
  }
}

export function mountSurfaceAdmin(root, { account, openLogin, reloadCatalog }) {
  const publishForm = el("form", undefined, "account-editor surface-admin-forms");
  const published = el("select");
  const area = el("select");
  area.required = true;
  const input = el("textarea");
  input.required = true;
  input.rows = 10;
  input.spellcheck = false;
  const file = el("input");
  file.type = "file";
  file.accept = ".json,application/json";
  file.hidden = true;
  const openFile = action("Open surface JSON file");
  const publish = action("Publish surface", "submit");
  const remove = action("Delete surface");
  const publisherActions = el("div", undefined, "account-actions");
  publisherActions.append(openFile, publish, remove);
  publishForm.append(labelled("Select a published surface", published),
    labelled("Area", area), labelled("Surface JSON", input), file, publisherActions);
  const feedback = el("p", undefined, "account-feedback");
  feedback.setAttribute("role", "status");
  root.append(publishForm, feedback);

  let areas = [], records = [], busy = false;
  const picked = () => records.find(record => record.id === published.value);

  function show(message, error = false) {
    feedback.textContent = tr(message);
    feedback.dataset.state = error ? "error" : "";
  }

  function updateButtons() {
    for (const control of [published, area, input, openFile]) control.disabled = busy;
    publish.disabled = busy || !areas.length;
    remove.disabled = busy || !picked();
  }

  function editPublished() {
    const record = picked();
    options(area, "Choose an area", areas.map(item => [item.id, item.name]), record?.area);
    input.value = record ? JSON.stringify(record.surface, null, 2) : "";
    updateButtons();
  }

  async function run(work) {
    if (busy) return;
    busy = true;
    show("");
    updateButtons();
    try {
      await work();
    } catch (error) {
      if (error.httpStatus === 401) openLogin();
      else show(Object.hasOwn(messages, error.message) ? error.message : "Could not update the surface.", true);
    } finally {
      busy = false;
      updateButtons();
    }
  }

  publishForm.addEventListener("submit", event => {
    event.preventDefault();
    void run(async () => {
      const compiled = compileSurface(JSON.parse(input.value));
      const scope = areas.find(item => item.id === area.value);
      if (!scope) throw new Error("Choose an area");
      if (!includesChannels(scope, compiled))
        throw new Error("The selected area does not include every DSP channel used by the surface.");
      if (compiled.requiredDevice && compiled.requiredDevice !== scope.device) throw new Error("The surface is bound to another DSP.");
      const { id } = compiled.surface;
      if (records.some(record => record.id === id) &&
          !confirm(tr("Replace the published surface {0}? Existing grants for matching elements still apply.", compiled.surface.name))) return;
      await account("surfaces", { action: "save", ...publication(compiled, scope.id) });
      await reloadCatalog();
      published.value = id;
      editPublished();
      show("Surface published.");
    });
  });

  remove.addEventListener("click", () => {
    const record = picked();
    if (!record || !confirm(tr("Delete surface {0} and its grants?", record.surface.name))) return;
    void run(async () => {
      await account("surfaces", { action: "delete", id: record.id });
      await reloadCatalog();
      editPublished();
      show("Surface deleted.");
    });
  });

  published.addEventListener("change", editPublished);
  openFile.addEventListener("click", () => file.click());
  file.addEventListener("change", () => {
    const selected = file.files[0];
    file.value = "";
    if (!selected) return;
    void run(async () => {
      if (selected.size > 65536) throw new Error("The JSON file is larger than 64 KiB.");
      input.value = await selected.text();
    });
  });

  updateButtons();
  return {
    setCatalog(surfaces, configuredAreas) {
      records = surfaces;
      areas = configuredAreas;
      options(published, "New published surface", records.map(item => [item.id, item.surface.name]));
      options(area, "Choose an area", areas.map(item => [item.id, item.name]));
      updateButtons();
    },
  };
}
