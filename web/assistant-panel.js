import { formatTargetValue, targetLabel } from "./surface-targets.js";
import { t } from "./i18n.js";
import { createCrossoverPlot } from "./settings-crossover-plot.js";
import { displayDecimal, element } from "./settings-fields.js";

const keySourceMessages = {
  none: "No OpenAI API key configured on the companion.",
  session: "Using a session key on the companion computer.",
  saved: "Using the key saved on the companion computer.",
  environment: "Using the companion’s OPENAI_API_KEY environment variable.",
};

const publicToolErrors = new Set([
  "unavailable", "read_only", "linked_or_fir", "stale", "invalid_arguments", "proposal_pending", "device_error",
  "fader_permission_required", "fader_profile_changed",
]);
const faderTools = new Set(["dsp_read_fader_profile", "dsp_propose_fader_profile", "dsp_set_fader"]);
const proposalTools = new Set(["dsp_propose_crossover", "dsp_propose_fader_profile"]);
const faderStates = { confirmed: "Confirmed", unchanged: "Unchanged", failed: "Failed",
  unverified: "Unverified", "not-sent": "Not sent" };
const invalidArguments = "The console rejected the DSP tool arguments.";
const changedProfile = "The fader profile changed. Read the current profile and try again.";

function secureOrigin(url) {
  return url.protocol === "https:" || (url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)));
}

function companionOrigin(address) {
  let url;
  try { url = new URL(address); } catch { /* show the same address hint for invalid input */ }
  if (!url || !secureOrigin(url) || url.username || url.password || url.href !== url.origin + "/") {
    throw new Error(t("Enter an HTTPS address or a loopback address such as http://127.0.0.1:17840, without credentials, paths or query parameters."));
  }
  return url.origin;
}

// The browser supplies Origin. Keep the bearer on the selected origin across every request.
function post(connection, endpoint, payload, options) {
  return fetch(connection.origin + "/v1/" + endpoint, {
    method: "POST", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + connection.token },
    body: JSON.stringify(payload), ...options,
  });
}

async function request(connection, endpoint, payload, timeoutMs = 15000) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  connection.signal.throwIfAborted();
  connection.signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, timeoutMs);
  try {
    const response = await post(connection, endpoint, payload, { signal: controller.signal });
    // A command can time out while the DSP is still replying. The next poll checks the lease.
    if (endpoint === "result" && response.status === 409) return null;
    if (!response.ok) {
      const message = response.status === 401 && endpoint !== "chat" ? t("Check the pairing token.") :
        response.status === 409 && endpoint === "attach" ? t("Another console is already paired.") :
        response.status === 409 && endpoint !== "chat" ? t("The companion session has ended.") :
        response.status === 503 && endpoint === "settings" ? t("The companion could not access its credential store. Try again or use a session key.") :
        endpoint === "chat" ? t("Chat failed. Check your model, API key and companion connection.") :
        t("The companion rejected the request (HTTP {0}).", response.status);
      throw new Error(message);
    }
    return await response.json();
  } catch (error) {
    if (error.name === "TypeError" || error.name === "SyntaxError" || error.name === "AbortError")
      throw new Error(t("Companion unavailable. Check its address, certificate and allowed console origin."));
    throw error;
  } finally {
    clearTimeout(timeout);
    connection.signal.removeEventListener("abort", cancel);
  }
}

function filterText(filter, measured = true) {
  const hz = measured ? Number(filter.frequency_hz.toFixed(2)) : filter.frequency_hz;
  return displayDecimal(hz) + " Hz · " + filter.mode.toUpperCase();
}

function faderTarget(target) {
  const dsp = target.deviceId === "@selected" ? t("Selected DSP") : target.deviceId;
  return [dsp, target.channel, targetLabel(target)].join(" · ");
}

function virtualValue(value) {
  return typeof value === "boolean" ? t(value ? "On" : "Off") : displayDecimal(value);
}

export function mountAssistant({ device, faders }) {
  const get = id => document.getElementById("assistant-" + id);
  const tab = document.getElementById("nav-assistant");
  if (!document.getElementById("view-assistant") || !get("settings")) return;
  const pairing = get("pairing"), pair = get("pair"), disconnect = get("disconnect");
  const address = get("address"), token = get("token"), key = get("key");
  const badge = get("badge"), connectionStatus = get("connection"), readback = get("readback");
  const chat = get("chat"), compose = get("compose"), send = get("send"), message = get("message");
  const log = get("messages"), chatStatus = get("chat-status"), review = get("review");
  const model = get("model"), directForm = get("direct-form"), directKey = get("direct-key");
  const keyForm = get("key-form"), keyStatus = get("key-status"), keySave = get("key-save"), refresh = get("key-refresh");
  const remember = get("remember"), replace = get("key-replace"), remove = get("key-remove"), cancel = get("key-cancel");
  const faderPermission = get("fader-permission"), enableFaders = get("fader-enable"), disableFaders = get("fader-disable");
  const faderReview = get("fader-review"), crossoverReview = get("crossover-review");
  const allowed = (globalThis.origin !== "null" && secureOrigin(location)) ||
    (location.protocol === "file:" && Boolean(globalThis.dsp408));
  let current, direct, pending, proposalInFlight, readbackOwner, pollTimer;
  let enableAttempt, faderEnableError = "";
  let localKeyError = "";

  function showKeyRefresh() {
    refresh.hidden = Boolean(direct) || !current?.session || Boolean(key.value);
  }

  function renderFaderPermission() {
    if (!faders || !allowed) return;
    const scope = faders.status();
    const ready = Boolean(direct || current?.session);
    enableFaders.hidden = Boolean(scope.enabled || enableAttempt);
    enableFaders.disabled = !ready || !scope.canEnable;
    disableFaders.hidden = !scope.enabled && !enableAttempt;
    if (scope.enabled) {
      const dsp = scope.device_id === "@selected" ? t("Selected DSP") : t("DSP {0}", scope.device_id);
      faderPermission.textContent = redactCredentials(t("Fader commands enabled for {0} · {1}.", scope.profile_name, dsp));
    } else if (enableAttempt) {
      faderPermission.textContent = t("Reading the current DSP values …");
    } else if (!ready) {
      faderPermission.textContent = t("Start chat or pair a companion to enable fader commands.");
    } else {
      faderPermission.textContent = faderEnableError || (scope.canEnable ? t("Fader commands are disabled for this console session.") :
        t("Select a writable DSP and a fader profile with bindings."));
    }
  }

  function revokeFaders() {
    enableAttempt = undefined;
    faderEnableError = "";
    faders?.disable();
    renderFaderPermission();
  }

  enableFaders.addEventListener("click", async () => {
    if (enableFaders.disabled || enableFaders.hidden || !faders) return;
    const attempt = enableAttempt = Symbol();
    faderEnableError = "";
    renderFaderPermission();
    try { await faders.enable(); }
    catch (error) {
      if (enableAttempt === attempt)
        faderEnableError = t("Fader permission could not be enabled. {0}", redactCredentials(error.message));
    } finally {
      if (enableAttempt === attempt) {
        enableAttempt = undefined;
        renderFaderPermission();
      }
    }
  });
  disableFaders.addEventListener("click", () => {
    revokeFaders();
    enableFaders.focus();
  });

  function renderConnection() {
    address.disabled = token.disabled = pair.disabled = !allowed || Boolean(current);
    pair.hidden = Boolean(current);
    disconnect.hidden = !current;
    disconnect.disabled = !current?.session;

    const local = Boolean(direct || !current);
    const status = local ? undefined : current.keyStatus;
    const hasKey = Boolean(direct || (status && status.key_source !== "none"));
    const owner = direct || current;
    const editing = Boolean((local || status) && (!hasKey || owner?.editKey));
    const busy = Boolean(owner?.updatingKey || owner?.sending);
    get("key-editor").hidden = !editing;
    key.disabled = !allowed || !editing || busy;
    remember.disabled = !editing || !status?.can_remember || busy;
    get("remember-field").hidden = !status?.can_remember;
    keySave.disabled = key.disabled;
    keySave.textContent = remember.checked ? t("Save on companion computer") : t("Use for this session");
    replace.hidden = !hasKey || editing;
    replace.disabled = remove.disabled = cancel.disabled = refresh.disabled = busy;
    showKeyRefresh();
    remove.hidden = replace.hidden || status?.key_source === "environment";
    cancel.hidden = !hasKey;
    keyStatus.textContent = local ? (localKeyError || (direct ? t("Using a key in this console session.") : t("No OpenAI API key configured."))) :
      current.updatingKey === "status" ? t("Checking key status …") :
      current.keyError || (status ? t(keySourceMessages[status.key_source]) : t("Checking key status …"));
    chat.hidden = !hasKey;
    directForm.hidden = !allowed || hasKey;
    directKey.disabled = get("direct-save").disabled = directForm.hidden || busy;
    const modelReady = Boolean(model.value.trim());
    send.disabled = !hasKey || !modelReady || busy;
    const hint = get("chat-hint");
    if (!allowed) hint.textContent = t("Open this console over HTTPS or on loopback to use the assistant.");
    else if (hasKey && !modelReady) hint.textContent = t("Enter an OpenAI model in device settings to chat.");
    else if (local || localKeyError) hint.textContent = localKeyError;
    else hint.textContent = current.session ? t("Paired with {0}", current.origin) : t("Pairing …");
    const reviewLabel = t("Review change");
    badge.textContent = pending ? reviewLabel : current?.session ? t("Paired") : "";
    tab.toggleAttribute("data-pending", Boolean(pending));
    if (pending) {
      tab.setAttribute("aria-description", reviewLabel);
      tab.title = reviewLabel;
    } else {
      tab.removeAttribute("aria-description");
      tab.removeAttribute("title");
    }
    renderFaderPermission();
  }

  async function updateKey(connection, command) {
    if (!connection?.session || connection.updatingKey || connection.sending) return;
    connection.updatingKey = command.action;
    if (command.action === "set") {
      connection.submittedKey = command.key;
      protectCredential(command.key);
    }
    connection.keyError = "";
    renderConnection();
    try {
      const status = await request(connection, "settings", { session: connection.session, ...command });
      if (current !== connection) return;
      if (!status || !Object.hasOwn(keySourceMessages, status.key_source) ||
          typeof status.can_remember !== "boolean" || typeof status.has_saved_key !== "boolean")
        throw new Error(t("Invalid companion response."));
      connection.keyStatus = status;
      connection.editKey = false;
      if (!direct) {
        key.value = "";
        remember.checked = false;
      }
    } catch (error) {
      if (current === connection) connection.keyError = error.message;
    } finally {
      connection.submittedKey = undefined;
      if (current === connection) {
        connection.updatingKey = undefined;
        renderConnection();
      }
    }
  }

  function protectCredential(secret) {
    proposalInFlight?.credentials?.add(secret);
    if (pending?.fader && hasFaderCredential(pending.result.profile, secret)) {
      clearReview();
      readback.textContent = t(invalidArguments);
    }
    if (!direct) return;
    // A pairing can start or change while a direct turn is waiting for the DSP or for OpenAI.
    direct.turnSecrets?.add(secret);
    for (const item of direct.history) item.content = item.content.replaceAll(secret, "[redacted]");
    for (const line of log.querySelectorAll("p")) {
      if (line.textContent.includes(secret)) line.textContent = line.textContent.replaceAll(secret, "[redacted]");
    }
  }

  function redactCredentials(text) {
    for (const secret of [direct?.key, current?.token, current?.session, current?.submittedKey])
      if (secret) text = text.replaceAll(secret, "[redacted]");
    return text;
  }

  function hasFaderCredential(value, additionalSecret) {
    const transient = [...(proposalInFlight?.credentials ?? []), additionalSecret].filter(Boolean);
    let found = false;
    JSON.stringify(value, (_, field) => {
      if (typeof field === "string" && (redactCredentials(field) !== field || transient.some(secret => field.includes(secret))))
        found = true;
      return field;
    });
    return found;
  }

  function useDirectKey(input) {
    const value = input.value.trim();
    if (input.disabled || !allowed) return;
    if (!/^[!-~]{1,1024}$/.test(value)) {
      localKeyError = t("Enter a valid OpenAI API key.");
      renderConnection();
      return;
    }
    if (!direct) {
      direct = { history: [], controller: new AbortController() };
      revokeFaders();
      clearChat();
    }
    protectCredential(value);
    direct.key = value;
    direct.editKey = false;
    localKeyError = "";
    key.value = directKey.value = "";
    remember.checked = false;
    renderConnection();
  }

  directForm.addEventListener("submit", event => {
    event.preventDefault();
    useDirectKey(directKey);
    if (direct) message.focus();
  });
  keyForm.addEventListener("submit", event => {
    event.preventDefault();
    if (key.disabled) return;
    if (direct || !current) {
      useDirectKey(key);
      return;
    }
    const value = key.value.trim();
    if (!value) return;
    const scope = current.keyStatus.can_remember && remember.checked ? "saved" : "session";
    void updateKey(current, { action: "set", scope, key: value });
  });
  key.addEventListener("input", showKeyRefresh);
  refresh.addEventListener("click", () => {
    if (!direct && !key.value) void updateKey(current, { action: "status" });
  });
  model.addEventListener("input", renderConnection);
  remember.addEventListener("change", renderConnection);
  replace.addEventListener("click", () => {
    const owner = direct || current;
    if (!owner || replace.disabled) return;
    owner.editKey = true;
    renderConnection();
    key.focus();
  });
  cancel.addEventListener("click", () => {
    const owner = direct || current;
    if (!owner || cancel.disabled) return;
    owner.editKey = false;
    owner.keyError = localKeyError = "";
    key.value = "";
    remember.checked = false;
    renderConnection();
    replace.focus();
  });
  remove.addEventListener("click", () => {
    if (remove.disabled) return;
    if (direct) {
      endDirect();
      renderConnection();
      return;
    }
    const scope = current?.keyStatus?.key_source;
    if (scope === "session" || scope === "saved") void updateKey(current, { action: "remove", scope });
  });

  function clearReview() {
    pending = undefined;
    review.hidden = true;
    get("curve").replaceChildren();
    faderReview.replaceChildren();
    get("apply").disabled = true;
    renderConnection();
  }

  function clearChat() {
    message.value = "";
    chatStatus.textContent = "";
    log.replaceChildren();
  }

  function retireReviews(owner) {
    if (!owner) return;
    if (pending?.owner === owner) clearReview();
    if (readbackOwner === owner) {
      readbackOwner = undefined;
      readback.textContent = "";
    }
  }

  function endDirect() {
    if (direct) {
      direct.controller.abort();
      direct.key = "";
      direct.history.length = 0;
      retireReviews(direct);
      direct = undefined;
      revokeFaders();
    }
    localKeyError = "";
    directKey.value = key.value = "";
    clearChat();
  }

  function endCompanion(reason = "") {
    const previous = current;
    current = undefined;
    clearTimeout(pollTimer);
    previous?.controller.abort();
    if (previous?.session) {
      revokeFaders();
      // Detach also on pagehide. The companion's lease handles a tab that is killed.
      void post(previous, "detach", { session: previous.session }, { keepalive: true }).catch(() => {});
    }
    if (previous) previous.token = previous.submittedKey = "";
    token.value = "";
    if (!direct) {
      key.value = "";
      remember.checked = false;
      clearChat();
    }
    retireReviews(previous);
    connectionStatus.textContent = reason;
    renderConnection();
  }

  function showCrossoverProposal(result) {
    get("target").textContent = [result.channel, result.pass === "hp" ? t("High-pass") : t("Low-pass"), result.firmware].join(" · ");
    get("original").textContent = filterText(result.original);
    get("desired").textContent = filterText(result.desired, false);
    const draw = createCrossoverPlot(get("curve"));
    draw({ pair: result.filters, draft: { ...result.filters, [result.pass]: result.desired } });
  }

  function faderBindingText(binding, parameter) {
    if (!binding) return t("No binding");
    const { source, default_value, mode, example } = binding;
    const value = input => formatTargetValue(parameter, input);
    const description = [source, t(mode === "absolute" ? "Absolute" : "Relative"),
      t("Initial value"), value(default_value)].join(" · ");
    return redactCredentials(example ? description + " · " + example.control_id + " = " +
      virtualValue(example.value) + " → " + value(example.offset) : description);
  }

  function showFaderProposal({ previous_name, profile, targets }) {
    const previous = previous_name ?? "—";
    faderReview.append(element("p", "", redactCredentials(t("Fader profile · {0} → {1}", previous, profile.name))));
    const json = element("details");
    json.append(element("summary", "", t("Profile JSON")), element("pre", "", JSON.stringify(profile, null, 2)));
    faderReview.append(json);
    if (targets.length === 0) {
      faderReview.append(element("p", "", t("No target bindings in either profile.")));
      return;
    }
    const list = element("ul");
    for (const target of targets) {
      const item = element("li");
      item.append(element("h4", "", redactCredentials(faderTarget(target))));
      const summary = element("dl");
      for (const [label, binding] of [["Current", target.current], ["Proposed", target.proposed]]) {
        const side = element("div");
        side.append(element("dt", "", t(label)), element("dd", "", faderBindingText(binding, target.parameter)));
        summary.append(side);
      }
      item.append(summary);
      list.append(item);
    }
    faderReview.append(list);
  }

  function showProposal(owner, name, result) {
    const fader = name === "dsp_propose_fader_profile";
    crossoverReview.hidden = fader;
    faderReview.hidden = !fader;
    if (fader) showFaderProposal(result);
    else showCrossoverProposal(result);
    pending = { owner, result, fader };
    readbackOwner = owner;
    readback.textContent = "";
    get("apply").disabled = false;
    get("discard").disabled = false;
    review.hidden = false;
    renderConnection();
  }

  function showFaderResult(result) {
    const lines = [t("Fader command · {0} = {1}", result.control_id, virtualValue(result.value))];
    for (const entry of result.entries) {
      const values = entry.state === "unverified" || entry.state === "not-sent" ?
        "Target {0} · Last known {1} · {2}" : "Target {0} · Readback {1} · {2}";
      lines.push(faderTarget(entry) + " · " + t(values, formatTargetValue(entry.parameter, entry.requested), formatTargetValue(entry.parameter, entry.current), t(faderStates[entry.state])));
    }
    if (result.suspended) lines.push(t("Fader command interrupted."));
    log.append(element("p", "assistant-fader-result", redactCredentials(lines.join("\n"))));
    log.scrollTop = log.scrollHeight;
  }

  function checkFaderProposal(result) {
    if (hasFaderCredential(result.profile)) throw Object.assign(new Error(t(invalidArguments)), { code: "invalid_arguments" });
    if (result.profile_revision !== faders.status().profile_revision) {
      throw Object.assign(new Error(t(changedProfile)), { code: "fader_profile_changed" });
    }
  }

  // Hold the single review slot until the companion accepts the result or the local chat receives it.
  async function callTool(owner, name, args, { signal, report, expiresAt }) {
    signal.throwIfAborted();
    const proposes = proposalTools.has(name);
    const fader = faderTools.has(name);
    if (proposes && (pending || proposalInFlight)) {
      if (report) return report({ error: "proposal_pending" });
      throw Object.assign(new Error("proposal_pending"), { code: "proposal_pending" });
    }
    if (proposes) proposalInFlight = { credentials: fader ? new Set([current?.submittedKey].filter(Boolean)) : null };
    try {
      let result;
      try {
        if (fader) {
          if (!faders) throw Object.assign(new Error("unavailable"), { code: "unavailable" });
          if (hasFaderCredential(args)) throw Object.assign(new Error(t(invalidArguments)), { code: "invalid_arguments" });
          result = await faders.call(name, args, { signal, expiresAt });
          if (proposes) checkFaderProposal(result);
        } else {
          result = await device.call(name, args);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!report) throw error;
        return await report({ error: publicToolErrors.has(error?.code) ? error.code : "device_error" });
      }
      // A timed-out chat turn cannot publish to its caller, but the live console can show completed DSP writes.
      if (name === "dsp_set_fader" && !owner.controller.signal.aborted) showFaderResult(result);
      signal.throwIfAborted();
      const payload = fader ? JSON.parse(JSON.stringify(result, (_, value) =>
        typeof value === "string" ? redactCredentials(value) : value)) : result;
      if (report && !await report({ result: payload })) return;
      signal.throwIfAborted();
      if (report && fader && proposes) {
        try { checkFaderProposal(result); }
        catch (error) {
          readbackOwner = owner;
          readback.textContent = error.message;
          return;
        }
      }
      if (proposes) showProposal(owner, name, result);
      return payload;
    } finally {
      if (proposes) proposalInFlight = undefined;
    }
  }

  async function runCompanionJob(connection, job, pollStarted) {
    const report = outcome => request(connection, "result", { session: connection.session, id: job.id, ...outcome });
    if (job.name !== "dsp_set_fader") {
      return callTool(connection, job.name, job.arguments, { signal: connection.signal, report });
    }

    // The full poll turnaround bounds how much of the companion's remaining time we may have lost in transit.
    if (!Number.isSafeInteger(job.expires_in_ms)) return report({ error: "stale" });
    const remaining = Math.floor(job.expires_in_ms - (performance.now() - pollStarted));
    if (remaining <= 0) return report({ error: "stale" });
    const expiresAt = Date.now() + remaining;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    connection.signal.throwIfAborted();
    connection.signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, remaining);
    try {
      await callTool(connection, job.name, job.arguments, { signal: controller.signal, report, expiresAt });
    } catch (error) {
      if (error !== controller.signal.reason) throw error;
    } finally {
      clearTimeout(timer);
      connection.signal.removeEventListener("abort", cancel);
    }
  }

  async function poll(connection) {
    if (current !== connection) return;
    try {
      const pollStarted = performance.now();
      const job = await request(connection, "poll", { session: connection.session });
      if (current !== connection) return;
      if (!job || typeof job !== "object" || Array.isArray(job)) throw new Error(t("Invalid companion response."));
      if (Object.keys(job).length) {
        if (!job.id || typeof job.name !== "string") throw new Error(t("Invalid companion response."));
        await runCompanionJob(connection, job, pollStarted);
      }
      if (connection === current) pollTimer = setTimeout(() => poll(connection), 200);
    } catch (error) {
      if (current === connection) endCompanion(error.message);
    }
  }

  pairing.addEventListener("submit", async event => {
    event.preventDefault();
    if (current || !allowed || !token.value.trim()) return;
    let origin;
    try { origin = companionOrigin(address.value.trim()); }
    catch (error) { connectionStatus.textContent = error.message; return; }
    const controller = new AbortController();
    const connection = { origin, token: token.value.trim(), controller, signal: controller.signal };
    current = connection;
    protectCredential(connection.token);
    // An unsubmitted local credential must never become a companion settings request.
    if (!direct) key.value = directKey.value = "";
    remember.checked = false;
    localKeyError = "";
    token.value = "";
    renderConnection();
    connectionStatus.textContent = t("Pairing …");
    try {
      const response = await request(connection, "attach", {});
      if (current !== connection) return;
      if (typeof response?.session !== "string" || !response.session) throw new Error(t("Invalid companion response."));
      connection.session = response.session;
      revokeFaders();
      protectCredential(connection.session);
      connectionStatus.textContent = t("Paired with {0}", origin);
      void updateKey(connection, { action: "status" });
      void poll(connection);
    } catch (error) { if (current === connection) endCompanion(error.message); }
  });

  disconnect.addEventListener("click", () => endCompanion(t("Disconnected")));
  function leaveDevice() {
    endDirect();
    endCompanion();
    revokeFaders();
  }
  window.addEventListener("pagehide", leaveDevice);
  document.getElementById("host-connection")?.addEventListener("disconnecting", event => {
    queueMicrotask(() => { if (!event.defaultPrevented) leaveDevice(); });
  });

  get("discard").addEventListener("click", () => clearReview());
  get("apply").addEventListener("click", async () => {
    if (!pending || get("apply").disabled) return;
    const review = pending;
    review.applying = true;
    get("apply").disabled = get("discard").disabled = true;
    readback.textContent = t(review.fader ? "Saving fader profile …" : "Sending change …");
    try {
      if (review.fader) {
        checkFaderProposal(review.result);
        await faders.apply(review.result);
        if (pending === review)
          readback.textContent = t("Fader profile saved · {0}", redactCredentials(review.result.profile.name));
        return;
      }
      const result = await device.apply(review.result);
      if (pending !== review) return;
      readback.textContent = result?.actual
        ? t("DSP readback · {0} · {1}", get("target").textContent, filterText(result.actual))
        : t("Command accepted · Readback pending");
    } catch (error) {
      if (pending !== review) return;
      readback.textContent = review.fader ? redactCredentials(error.message) : error.actual
        ? error.message + " · " + t("DSP readback · {0} · {1}", get("target").textContent, filterText(error.actual))
        : error.message;
    } finally {
      if (pending === review) clearReview();
    }
  });

  function appendMessage(sender, text) {
    log.append(element("strong", "", sender), element("p", "", text));
    log.scrollTop = log.scrollHeight;
  }

  compose.addEventListener("submit", async event => {
    event.preventDefault();
    const owner = direct || current, modelName = model.value.trim();
    if (!owner || send.disabled || !message.value.trim() || !modelName) return;
    const local = owner === direct;
    const secrets = new Set(local ? [owner.key, current?.token, current?.session].filter(Boolean) : []);
    const redact = text => {
      for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
      return text;
    };
    const question = redact(message.value.trim());
    if (local && question.length > 8000) {
      chatStatus.textContent = t("Enter a message of up to 8000 characters.");
      return;
    }
    if (local) owner.turnSecrets = secrets;
    owner.sending = true;
    renderConnection();
    appendMessage(t("You"), question);
    message.value = "";
    chatStatus.textContent = t("Waiting for OpenAI …");
    const signal = owner.controller.signal;
    try {
      let answer;
      if (local) {
        const { runDirectChat } = await import("./assistant-chat.js");
        signal.throwIfAborted();
        const text = await runDirectChat({ key: owner.key, model: modelName, message: question, history: owner.history,
          signal, redact, callTool: (name, args, turnSignal) => callTool(owner, name, args, { signal: turnSignal }) });
        signal.throwIfAborted();
        answer = redact(text);
        owner.history.push({ role: "user", content: redact(question) }, { role: "assistant", content: answer });
        owner.history = owner.history.slice(-16);
      } else {
        const response = await request(owner, "chat", { session: owner.session, model: modelName, message: question }, 180000);
        signal.throwIfAborted();
        if (typeof response?.text !== "string") throw new Error(t("Invalid companion response."));
        answer = response.text;
      }
      appendMessage("OpenAI", answer);
      chatStatus.textContent = "";
    } catch (error) {
      if (!signal.aborted) chatStatus.textContent = redact(error.message);
    } finally {
      if (local) {
        owner.turnSecrets = undefined;
        secrets.clear();
      }
      if (!signal.aborted) {
        owner.sending = false;
        renderConnection();
      }
    }
  });

  if (faders && allowed) {
    get("fader-access").hidden = false;
    faders.subscribe(() => {
      renderFaderPermission();
      if (pending?.fader && !pending.applying && pending.result.profile_revision !== faders.status().profile_revision) {
        clearReview();
        readback.textContent = t(changedProfile);
      }
    });
  }
  renderConnection();
  if (!allowed) connectionStatus.textContent = t("Open this console over HTTPS or on loopback to pair a companion.");
}
