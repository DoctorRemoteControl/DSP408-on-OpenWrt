import { formatMessage, language } from "./i18n.js";
import { compileSurface } from "./surface-layout.js";

const messages = {
  "Choose elements": "Elemente auswählen",
  "Loading …": "Wird geladen …",
  "No elements.": "Keine Elemente.",
  "Share surface": "Oberfläche freigeben",
  "Share {0}": "{0} freigeben",
  "Surface accounts": "Oberflächenkonten",
  "No surface accounts. Create one under Users to grant access.": "Keine Oberflächenkonten vorhanden. Erstelle unter Benutzer ein Konto für die Freigabe.",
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
  "Publish a surface to grant access to this account.": "Veröffentliche eine Oberfläche, um sie für dieses Konto freizugeben.",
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

// A change is one user's complete widget selection for one published surface.
export function mountUserGrants(root) {
  let records = null, grants = [], username = "";
  const groups = new Map();

  function savedWidgets(id) {
    return grants.find(grant => grant.username === username && grant.surface === id)?.widgets ?? [];
  }

  function changes() {
    const changed = [];
    for (const { id, revision } of records ?? []) {
      const previous = savedWidgets(id);
      const widgets = groups.get(id).selection();
      if (!sameWidgets(previous, widgets)) changed.push({ id, revision, previous, widgets });
    }
    return changed;
  }

  function render(draft = []) {
    groups.clear();
    root.replaceChildren();
    if (!records?.length) {
      root.append(el("small", records ? "Publish a surface to grant access to this account." : "Could not load control surfaces."));
      return;
    }
    for (const record of records) {
      const pending = draft.find(change => change.id === record.id);
      const saved = savedWidgets(record.id);
      // Restore an unsaved draft only if the publication and its saved grant still match.
      const current = pending && pending.revision === record.revision && sameWidgets(pending.previous, saved);
      const { name, widgets } = record.surface;
      const duplicate = records.some(other => other !== record && other.surface.name === name);
      const choices = grantChoices(name, widgets, current ? pending.widgets : saved, record.id, duplicate);
      root.append(choices.group);
      groups.set(record.id, choices);
    }
  }

  return {
    edit(name) { username = name; render(); },
    setCatalog(surfaces, access) {
      const draft = changes();
      records = surfaces;
      grants = access;
      render(draft);
    },
    changes,
    saved(name, { id, widgets }) {
      username = name;
      grants = grants.filter(grant => grant.username !== name || grant.surface !== id);
      if (widgets.length) grants.push({ username: name, surface: id, widgets });
    },
    assignedAreas(name) {
      const ids = grants.filter(grant => grant.username === name).map(grant => grant.surface);
      return [...new Set((records ?? []).filter(record => ids.includes(record.id)).map(record => record.area))];
    },
  };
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
  let revision, recipients;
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
    fields.append(labelled("Area", area));
    if (!compatible.length) fields.append(el("small", "No compatible area. Check the device and channels under Users."));

    const accounts = el("fieldset", undefined, "surface-recipients");
    accounts.append(el("legend", "Surface accounts"));
    recipients = users.filter(user => user.role === "surface").map(user => {
      const previous = grants.find(grant => grant.surface === surface.id && grant.username === user.username)?.widgets ?? [];
      const choices = grantChoices(user.username, surface.widgets, previous);
      if (user.enabled === false) choices.group.querySelector("legend").append(el("small", "Disabled"));
      accounts.append(choices.group);
      // The store prunes vanished elements. Send the original grant when the remaining selection is edited.
      return { username: user.username, revision: user.recipient_revision,
        previous, initial: choices.selection(), selection: choices.selection };
    });
    if (!recipients.length) accounts.append(el("small", "No surface accounts. Create one under Users to grant access."));
    fields.append(accounts);
    feedback.textContent = "";
    save.disabled = !compatible.length;
    area.focus();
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
        if (save.disabled || !area.value) return;
        fields.disabled = save.disabled = cancel.disabled = true;
        feedback.textContent = tr("Saving …");
        feedback.dataset.state = "";
        try {
          const scope = scopeRevisions.get(area.value);
          if (!scope) throw new Error("Could not load control surfaces.");
          const changes = [];
          for (const recipient of recipients) {
            const widgets = recipient.selection();
            if (!sameWidgets(widgets, recipient.initial)) {
              if (!recipient.revision) throw new Error("Could not load control surfaces.");
              changes.push([recipient.username, recipient.revision, recipient.previous.join(","), widgets.join(",")].join(":"));
            }
          }
          await account("surfaces", { action: "share", ...publication(compiled, area.value),
            revision, scope_revision: scope, grants: changes.join("\n") });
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
