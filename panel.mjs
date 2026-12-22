import { modelMessage, parseBase } from "./ai-config.mjs";
import { cardFingerprint, messageFingerprints } from "./cards.mjs";
import { createTimeline } from "./timeline.mjs";
import { createCaptureSearch } from "./capture-search.mjs";
import { analysisPlan, reusableAnalysis } from "./analysis-plan.mjs";
import { startAnalysis, clearAnalysisProgress, loadAnalysisProgress } from "./analysis-host.mjs";
import { scopeKey, rangeKey, guardKey, readTimeline, completeTimeline, storedCoverage, timelineGuard,
  canResolveTimeline } from "./timeline-storage.mjs";

const byId = id => document.getElementById(id);
const readButton = byId("read");
const clearButton = byId("clear");
const stopCapture = byId("stop-capture");
const timeline = createTimeline(byId("category-nav"), byId("timeline"), byId("legend"), { onSource: locateSource });
const captureSearch = createCaptureSearch({ input: byId("capture-query"), summary: byId("capture-search-status"),
  results: byId("capture-results"), onSource: locateSource });
const exportButton = byId("export");
const exportFormats = byId("export-formats");
const footer = byId("timeline-status");
const previousButton = byId("previous-version");
const cancelButton = byId("cancel-analysis");
const completeButton = byId("complete-capture");
const retryButton = byId("retry-analysis");
const form = byId("configuration");
const settings = byId("settings");
const settingsButton = byId("api-settings");
const settingsControls = [...form.querySelectorAll("input, button")];
const windowId = (await chrome.windows.getCurrent()).id;
const intro = "在 ChatGPT 中定位至想开始的位置，再点「从当前位置更新思路」。";
let config;
let page;
let tabId;
let scope;
let snapshot;
let prepared;
let visibleDraft;
let epoch = 0;
let busy = false;
let clearing = false;
let modelJob;
let verify;
let verificationId = 0;
let lastSaved;
let failedDraft;
let failedTask;
let retrying = false;
let retryLocation;
let locationId = 0;
let exporting = false;
let pageReady;
let captureId = 0;
let activeCapture;
let savedNotice;
let savingSettings = false;
let incompleteScope;
let supplementing = false;
const captureJobs = new Map();
const pendingAnalyses = new Map();
const volatileRanges = new Map();
let locationNotice;
const locationFailure = "暂时无法定位原文，请重试";
const locatingStatus = "正在定位…";
const pageScripts = ["dom-reader.js", "capture-range.js", "source-navigation.js", "chatgpt.js"];

function locateSource(source, { additional, color } = {}) {
  if (clearing || (busy && !modelJob)) return status("正在读取对话，请稍后定位原文。");
  const request = ++locationId;
  clearTimeout(locationNotice);
  if (!source || !page || !scope) return finishLocation({ request, reason: "source-unavailable" });
  status(locatingStatus);
  try { page.postMessage({ type: "locate", request, key: scope.key, branch: scope.branch, account: scope.account, source, additional, color }); }
  catch { finishLocation({ request, reason: "disconnected" }); }
}

function finishLocation({ request, found, reason }) {
  if (retryLocation?.request === request) {
    retryLocation = undefined;
    return;
  }
  if (request !== locationId || clearing || activeCapture !== undefined) return;
  if (found || reason === "cancelled") {
    if (byId("status").textContent === locatingStatus) status("");
    return;
  }
  console.debug("Think Line source location unavailable", { reason });
  status(locationFailure, true);
  locationNotice = setTimeout(() => {
    if (request === locationId && byId("status").textContent === locationFailure) status("");
  }, 4000);
}

function closeExport(focus = false) {
  exportFormats.hidden = true;
  exportButton.setAttribute("aria-expanded", "false");
  if (focus && !exportButton.disabled) exportButton.focus();
}

function syncExport() {
  exportButton.disabled = busy || clearing || exporting || !timeline.hasCards;
  if (exportButton.disabled) closeExport();
}

exportButton.addEventListener("click", () => {
  if (!exportFormats.hidden) return closeExport();
  exportFormats.hidden = false;
  exportButton.setAttribute("aria-expanded", "true");
  exportFormats.firstElementChild.focus();
});
document.addEventListener("click", event => {
  if (!event.target.closest(".export-control")) closeExport();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !exportFormats.hidden) closeExport(true);
});
exportFormats.addEventListener("click", async event => {
  const format = event.target.closest("button[data-format]")?.dataset.format;
  if (!format || !timeline.hasCards || busy || clearing || exporting || !scope) return;
  const key = scopeKey(scope);
  const operationEpoch = epoch;
  const document = timeline.document;
  const title = lastSaved?.title || scope.title;
  closeExport(true);
  exporting = true;
  syncExport();
  status("正在导出…");
  try {
    const { exportResult, saveExport } = await import("./export.mjs");
    const file = await exportResult(format, title, document);
    if (!scope || scopeKey(scope) !== key || operationEpoch !== epoch) return;
    saveExport(file);
    status("导出已开始。");
  } catch (error) {
    if (scope && scopeKey(scope) === key && operationEpoch === epoch) {
      console.debug("Think Line export failed", error);
      status("导出失败，请重试。", true);
    }
  } finally {
    exporting = false;
    syncExport();
  }
});

function footerStatus(text = "", loading = false) {
  footer.textContent = text;
  footer.dataset.loading = String(loading);
}

function readingStatus() {
  if (timeline.hasCards) status("正在读取对话…");
  else {
    status("");
    footerStatus("正在读取对话…", true);
  }
}

previousButton.addEventListener("click", () => {
  if (!failedDraft?.previous || busy || clearing) return;
  failedDraft.showingPrevious = !failedDraft.showingPrevious;
  const view = failedDraft.showingPrevious ? failedDraft.previous : failedDraft;
  timeline.render(view.document, true);
  previousButton.textContent = failedDraft.showingPrevious ? "返回本次已生成内容" :
    failedDraft.previous.range?.verified ? "查看上次完整结果" : "查看上次结果";
  syncControls();
});

function status(text, error = false, node = byId("status")) {
  node.textContent = text;
  node.dataset.error = String(error);
}

function setSettingsOpen(open) {
  settings.hidden = !open;
  settingsButton.setAttribute("aria-expanded", String(open));
}

settingsButton.addEventListener("click", () => setSettingsOpen(settings.hidden));
form.addEventListener("invalid", event => {
  status(event.target.validationMessage, true, byId("settings-status"));
}, true);

function api(message) {
  const port = chrome.runtime.connect({ name: "think-line-api" });
  const cancel = () => port.disconnect();
  const result = new Promise(resolve => {
    port.onMessage.addListener(value => { resolve(value); cancel(); });
    port.onDisconnect.addListener(() => resolve({ ok: false, reason: "worker_disconnected" }));
    port.postMessage(message);
  });
  return { result, cancel };
}

function showConfig(value) {
  config = value;
  byId("base").value = value?.base ?? "";
  byId("model").value = value?.model ?? "";
  byId("key").value = "";
  byId("key").placeholder = value ? "已保存，留空沿用同一地址的密钥" : "";
  syncControls();
  if (snapshot && prepared?.revision !== value?.revision && !busy) void finishRead(snapshot);
}

function syncControls() {
  syncExport();
  clearButton.disabled = busy || clearing || !scope || (!timeline.hasCards && !captureSearch.hasMessages);
  const canRetry = scope && failedTask && scopeKey(scope) === scopeKey(failedTask.input) &&
    failedTask.revision === config?.revision;
  retryButton.hidden = !retrying && !canRetry;
  retryButton.disabled = busy || clearing || !canRetry;
  retryButton.querySelector("span").textContent = retrying ? "正在重新整理…" : "整理未完成，点击重新整理";
  const eligible = !busy && !clearing && scope && timeline.hasCards &&
    !canRetry && !failedDraft?.showingPrevious && incompleteScope === scopeKey(scope);
  completeButton.hidden = !supplementing && !eligible;
  completeButton.disabled = !eligible || supplementing;
  completeButton.querySelector("span").textContent = supplementing ? "正在补全…" : "检测到可能遗漏 · 点击补全";
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  const box = byId("settings-status");
  const test = event.submitter?.value === "test";
  if (busy || savingSettings) return status("请等待当前操作完成。", true, box);
  const draft = { base: byId("base").value, model: byId("model").value, key: byId("key").value };
  const url = parseBase(draft.base);
  if (!url) return status(modelMessage({ reason: "invalid_base" }), true, box);
  if (!draft.key.trim() && config?.base !== url.base) return status(modelMessage({ reason: "missing_key" }), true, box);
  savingSettings = true;
  settingsControls.forEach(control => { control.disabled = true; });
  if (test) status("保存配置并向指定服务发送固定短句…", false, box);
  try {
    if (!await chrome.permissions.request({ origins: [url.originPermission] })) {
      return status(modelMessage({ reason: "missing_permission" }), true, box);
    }
    const result = await api({ type: "save", draft }).result;
    if (!result.ok) return status(modelMessage(result), true, box);
    showConfig(result.value);
    if (test) {
      const checked = await api({ type: "test", revision: config.revision }).result;
      status(checked.ok ? "连接成功。" : modelMessage(checked), !checked.ok, box);
    } else {
      status("", false, box);
      setSettingsOpen(false);
      settingsButton.focus();
      // Do not cover a capture or analysis alert with a save notice.
      const prior = byId("status").textContent;
      if (!busy && (!prior || prior === intro)) {
        status("已保存");
        clearTimeout(savedNotice);
        savedNotice = setTimeout(() => {
          if (byId("status").textContent === "已保存") status(prior);
        }, 1400);
      }
    }
  } catch {
    status("无法完成 Chrome 域名授权。", true, box);
  } finally {
    savingSettings = false;
    settingsControls.forEach(control => { control.disabled = false; });
  }
});

const previousNote = () => timeline.hasCards ? " 已保留上次思路。" : "";
const readyStatus = document => document.cards.length ? "" : "这段对话暂无可整理的思考节点。";
const retryableFailures = new Set(["response_protocol", "reasoning_only", "response_no_content",
  "output_invalid", "output_json", "output_fields", "output_incomplete", "output_limit", "output_stopped", "source_invalid",
  "network_error", "rate_limit", "timeout", "timeout_headers", "timeout_first_token", "timeout_reasoning_idle",
  "timeout_reasoning_task", "timeout_buffered_idle", "timeout_idle", "timeout_task", "stream_interrupted", "buffered_interrupted",
  "worker_disconnected", "provider_error"]);

function rememberFailure(input, revision, fingerprint, baseFingerprint, result) {
  failedTask = undefined;
  if (!retryableFailures.has(result.reason)) return modelMessage(result);
  const { start, stop } = input.range ?? {};
  const first = input.messages?.[0];
  const last = input.messages?.at(-1);
  const confirmedStart = first && start?.role === first.role &&
    (start.id ? start.id === first.id : start.text && first.text.startsWith(start.text));
  if (!scope || scopeKey(scope) !== scopeKey(input) || !confirmedStart || !last?.text || !fingerprint ||
      ["scope-changed", "disconnected", "user"].includes(stop)) return "无法核对原整理范围，请从需要的起点重新更新。";
  failedTask = { input, revision, fingerprint, baseFingerprint };
  return "";
}

function recoveryProof(input) {
  const boundaries = [input.messages[0], input.messages.at(-1)].filter(item => item.id.startsWith("message:"))
    .map(({ id, role, text, anchor }) => ({ id, role, quote: [...text.trim()].slice(0, 100).join(""), anchor }));
  return { key: input.key, account: input.account, branch: input.branch, boundaries };
}

function locateRetryStart(input, proof) {
  const source = proof.boundaries.find(item => item.id === input.range.start.id);
  if (!source?.quote || !page) return;
  const request = ++locationId;
  retryLocation = { connection: page, request };
  try { page.postMessage({ type: "locate", request, key: proof.key, branch: proof.branch, account: proof.account, source }); }
  catch { retryLocation = undefined; }
}
const stops = {
  user: "已停止采集。", gap: "相邻窗口无法核对，可能有缺口。", budget: "已达到采集预算。",
  "selected-end": "停止前还没有采集到完整消息，请重新读取。",
  stalled: "页面滚动停滞。", size: "已达到单次采集大小限制。", layout: "页面结构已变化。",
  "latest-unverified": "未能确认已读到最新消息。", "scope-changed": "会话或分支已切换。",
  "start-changed": "当前视口已变化，请重新选择起点。",
  checkpoint: "当前窗口与上次采集末尾无法核对。请滚到上次采集末尾附近后再次更新。",
  "original-range": "未能核对原采集起点。请滚回原起点后再次补全。",
  disconnected: "页面连接已断开。"
};

function loadRange(scope) {
  const key = rangeKey(scope);
  return volatileRanges.has(key) ? Promise.resolve(volatileRanges.get(key)) :
    chrome.storage.session.get(key).then(values => values[key]).catch(() => undefined);
}

function retainCapture(job, data) {
  if (!data.messages.length) return undefined;
  if (job.supplement && (!data.range.bounded || ["scope-changed", "user", "disconnected"].includes(data.range.stop))) return undefined;
  const base = job.base;
  const join = base?.messages.findIndex(row => row.id === data.range.joinAt) ?? -1;
  if (base && join < 0) return undefined;
  const messages = base ? [...base.messages.slice(0, join), ...data.messages] : data.messages;
  const ids = new Set(messages.map(item => item.id));
  const range = { ...data.range };
  if (job.supplement && range.stop !== "selected-end") {
    range.supplemented = true;
    if (!range.verified && job.supplement.messages) {
      const previous = job.supplement.messages;
      const byId = new Map(data.messages.map(row => [row.id, row]));
      if (previous.some(row => byId.get(row.id)?.text !== row.text) || byId.size <= previous.length) return undefined;
    }
  }
  if (base && !range.verified && range.stop !== "selected-end") {
    const tail = base.messages.findIndex(row => row.id === data.messages.at(-1).id);
    if (tail >= join) messages.push(...base.messages.slice(tail + 1).filter(row => !ids.has(row.id)));
  }
  if (ids.size !== (base ? join + data.messages.length : data.messages.length)) range.stable = range.verified = false;
  if (base && !base.range.stable) range.stable = range.verified = false;
  if (!range.verified && range.coverage === "complete") {
    range.coverage = base?.range.coverage === "gap" && messages.slice(0, join).some(row => row.gapBefore) ? "gap" : "unknown";
  }
  const unique = [...new Map(messages.map(item => [item.id, item])).values()];
  const tail = unique.at(-1);
  if (!range.target && tail?.id.startsWith("message:")) range.target = { id: tail.id, index: tail.index, exact: false };
  const saved = { messages: unique, range };
  const key = rangeKey(job.scope);
  volatileRanges.delete(key);
  volatileRanges.set(key, saved);
  if (volatileRanges.size > 4) volatileRanges.delete(volatileRanges.keys().next().value);
  void chrome.storage.session.set({ [key]: saved }).catch(() => {
    if (scope && scopeKey(scope) === scopeKey(job.scope)) status("本机缓存空间不足，已保留在当前侧栏。", true);
  });
  return saved;
}

function retainProgress(job, stop) {
  if (!job.supplement && job.rows.size) return retainCapture(job, { messages: [...job.rows.values()],
    range: { start: job.start, target: job.target, joinAt: job.joinAt, stop, stable: false, verified: false } });
}

function setReading(value) {
  readButton.disabled = value || clearing;
}

function resetJob() {
  modelJob?.cancel();
  modelJob = undefined;
  cancelButton.hidden = true;
  busy = false;
  retrying = false;
  if (retryLocation) {
    try { retryLocation.connection.postMessage({ type: "cancel-locate", request: retryLocation.request }); } catch {}
    retryLocation = undefined;
  }
  supplementing = false;
  setReading(false);
  stopCapture.hidden = true;
  syncControls();
}

function invalidate(message, clearCards) {
  ++epoch;
  ++locationId;
  captureSearch.reset();
  snapshot = undefined;
  failedTask = undefined;
  incompleteScope = !clearCards && scope && lastSaved?.range.coverage === "gap" ? scopeKey(scope) : undefined;
  prepared = undefined;
  activeCapture = undefined;
  if (!clearCards && visibleDraft && lastSaved) timeline.render(lastSaved.document, true);
  visibleDraft = undefined;
  verify?.(false);
  resetJob();
  if (clearCards) {
    timeline.render(undefined, true);
    lastSaved = undefined;
    failedDraft = undefined;
    incompleteScope = undefined;
    syncControls();
  }
  syncControls();
  previousButton.hidden = true;
  footerStatus();
  status(message + previousNote());
}

function selectScope(message, force = false) {
  const prior = scope;
  if (message.mismatch) {
    scope = undefined;
    captureSearch.reset();
    return;
  }
  scope = message;
  const key = scopeKey(message);
  if (!force && prior && scopeKey(prior) === key && prior.branchObserved === message.branchObserved) return;
  captureSearch.reset();
  incompleteScope = undefined;
  lastSaved = undefined;
  failedDraft = undefined;
  failedTask = undefined;
  previousButton.hidden = true;
  timeline.render(undefined, true);
  syncControls();
  const token = epoch;
  void canResolveTimeline(key, message.branchObserved).then(async allowed => {
    if (!allowed) return;
    const [value, record] = await Promise.all([loadRange(message), readTimeline(key)]);
    const current = () => scope && scopeKey(scope) === key && epoch === token && !busy && !clearing;
    if (!current()) return;
    if (value?.messages.length) {
      captureSearch.replace(value.messages);
      syncControls();
    }
    const cached = record?.latest;
    if (cached?.document && !timeline.hasCards) {
      lastSaved = cached;
      timeline.render(lastSaved.document, true);
      incompleteScope = cached.range.coverage === "gap" ? key : undefined;
      if (record.previousComplete) offerPrevious(cached.document, record.previousComplete);
      syncControls();
      status("");
      if (record.legacy) {
        const guard = await timelineGuard(key);
        if (current()) void api({ type: "timeline-save", key, guard, latest: cached, migration: true,
          branchObserved: message.branchObserved }).result;
      }
    }
    if (!value?.messages.length) return;
    const revision = config?.revision;
    const fingerprint = revision ? await cardFingerprint(value.messages, revision).catch(() => undefined) : undefined;
    if (!current() || (fingerprint && cached?.fingerprint === fingerprint)) return;
    if (!fingerprint) return;
    const recovered = await loadAnalysisProgress(key, fingerprint);
    if (!current() || revision !== config?.revision || !recovered) return;
    const failure = Object.values(recovered.segments).find(segment => segment.failure)?.failure;
    if (recovered.document?.cards.length) {
      if (!lastSaved?.document.cards.length) timeline.render(recovered.document, false, true);
      else if (failure) restorePreviousAfterFailure(recovered.document);
    }
    if (failure) {
      console.debug("Think Line recovered analysis failure", failure);
      const input = { ...message, ...value, limited: !value.range.verified, reason: "" };
      const notice = rememberFailure(input, revision, fingerprint, recovered.baseFingerprint, failure);
      status(notice, Boolean(notice));
    }
    syncControls();
  }).catch(error => {
    console.debug("Think Line restore timeline", { reason: error.message });
    if (scope && scopeKey(scope) === key && epoch === token && !busy) status("暂时无法恢复已保存的思路。", true);
  });
}

async function finishRead(message, recovery) {
  snapshot = message;
  prepared = undefined;
  const token = epoch;
  const revision = config?.revision;
  if ((!message.reason || message.limited) && revision) {
    try {
      const key = scopeKey(message);
      const canIndex = await canResolveTimeline(key, message.branchObserved).catch(() => false);
      const [record, fingerprint, hashes, profile, guard] = await Promise.all([
        canIndex ? readTimeline(key).catch(() => undefined) : undefined, cardFingerprint(message.messages, revision),
        messageFingerprints(message.messages), cardFingerprint([], revision), timelineGuard(key),
      ]);
      const cache = completeTimeline(record);
      if (token !== epoch || snapshot !== message || revision !== config?.revision) return;
      const baseFingerprint = (!message.limited ? cache?.fingerprint : undefined) ?? null;
      if (recovery && (fingerprint !== recovery.fingerprint || baseFingerprint !== recovery.baseFingerprint)) {
        return invalidate("原任务的分析基线或范围已变化，请重新更新。", false);
      }
      lastSaved ??= record?.latest;
      if (!message.limited && cache === record?.latest && cache?.fingerprint === fingerprint && cache.document) {
        timeline.render(cache.document);
        snapshot = undefined;
        failedTask = undefined;
        incompleteScope = undefined;
        resetJob();
        status(readyStatus(cache.document));
        footerStatus("已完成本次思路整理");
        console.debug("Think Line analysis", { phase: "cache-hit", messagesRead: message.messages.length, requests: 0 });
        return;
      }
      const history = message.limited ? undefined : reusableAnalysis(cache, profile);
      const plan = analysisPlan(message.messages, hashes, history);
      const count = plan.job?.indices.length ?? message.messages.length;
      prepared = { revision, fingerprint, hashes, profile, guard, canIndex, complete: cache, route: plan.route, count,
        chunks: plan.chunks?.length, inputCount: message.messages.length, baseFingerprint };
    } catch (error) {
      if (token !== epoch || revision !== config?.revision) return;
      resetJob();
      footerStatus();
      status(modelMessage({ reason: error.code }) + previousNote(), true);
      return;
    }
  }
  if (recovery) {
    busy = false;
    return generateAnalysis(recovery);
  }
  if (supplementing && config && prepared?.revision === config.revision) {
    busy = false;
    stopCapture.hidden = true;
    return generateAnalysis();
  }
  resetJob();
  footerStatus();
  status(message.reason || (config ? "" : "请先在 API 设置中保存有效配置。"), Boolean(message.reason || !config));
  if (config && prepared && prepared.revision === config.revision && (!message.reason || message.limited)) {
    // Let the capture completion paint before starting network work. busy is
    // set synchronously inside generateAnalysis, preventing duplicate clicks.
    queueMicrotask(() => void generateAnalysis());
  }
}

function attach(id) {
  const connection = chrome.tabs.connect(id, { frameId: 0, name: "think-line-page" });
  page = connection;
  let connected;
  const wait = setTimeout(() => connected(false), 1200);
  pageReady = new Promise(resolve => { connected = resolve; });
  connection.onMessage.addListener(message => {
    if (page !== connection) return;
    if (message.type === "connected") {
      selectScope(message);
      clearTimeout(wait);
      connected(true);
    }
    if (message.type === "changed" || message.type === "updated") {
      const different = message.mismatch || !scope || scopeKey(message) !== scopeKey(scope);
      invalidate(message.type === "changed" ? "会话或分支已变化，请更新思路。" : "对话内容已更新，请重新读取。", different);
      selectScope(message);
    }
    if (message.type === "verified" && message.request === verificationId) verify?.(message.ok);
    if (message.type === "located") finishLocation(message);
    if (["preview", "progress", "done", "error"].includes(message.type)) void receiveCapture(message, connection);
  });
  connection.onDisconnect.addListener(() => {
    clearTimeout(wait);
    connected(false);
    retainDisconnected(connection);
    if (page !== connection) return;
    page = undefined;
    scope = undefined;
    invalidate("页面已断开。请在 ChatGPT 标签页重新点击工具栏的 Think Line 图标。", true);
  });
  return connection;
}

function retainDisconnected(connection) {
  for (const [id, job] of captureJobs) {
    if (job.connection !== connection) continue;
    retainProgress(job, "disconnected");
    captureJobs.delete(id);
  }
}

const bodyFingerprints = messages => messageFingerprints(messages.map(({ id, role, text }) => ({ id, role, text })));

async function receiveCapture(message, connection) {
  const id = message.request;
  const job = captureJobs.get(id);
  if (!job || job.connection !== connection || scopeKey(job.scope) !== scopeKey(message) ||
      job.scope.documentId !== message.documentId) return;
  const foreground = activeCapture === id && scope && scopeKey(scope) === scopeKey(message);
  const token = epoch;
  if (message.type === "progress") {
    job.start = message.start;
    job.target = message.target;
    job.joinAt = message.joinAt;
    for (const row of message.patch) job.rows.set(row.id, row);
    if (foreground && message.patch.length) {
      if (!job.searchStarted) captureSearch.replace(job.base?.messages ?? []);
      job.searchStarted = true;
      captureSearch.append(message.patch);
    }
    return;
  }
  captureJobs.delete(id);
  if (foreground) activeCapture = undefined;
  if (message.type === "preview") {
    if (!foreground) return;
    resetJob();
    footerStatus();
    if (!message.start) return status("当前视口没有可读取的消息。", true);
    return queueMicrotask(() => void beginRead("capture"));
  }
  if (message.type === "error" && foreground) {
    retainProgress(job, "layout");
    resetJob();
    footerStatus();
    return status((message.reason || "页面采集失败。") + previousNote(), true);
  }
  if (foreground && message.range?.stop === "user") {
    retainProgress(job, "user");
    resetJob();
    footerStatus();
    return status(stops.user + previousNote());
  }
  if (foreground && message.type === "done" && job.supplement?.bodyHashes &&
      !message.range.verified && message.range.stop !== "selected-end") {
    const known = new Set(await bodyFingerprints(message.messages));
    if (token !== epoch || page !== connection) return;
    const savedHashes = job.supplement.bodyHashes;
    if (known.size <= savedHashes.length || !savedHashes.every(hash => known.has(hash))) {
      resetJob();
      footerStatus();
      return status("补全仍有缺口，已保留当前卡片。", true);
    }
  }
  const saved = message.type === "done" ? retainCapture(job, message) : retainProgress(job, "layout");
  if (!foreground) return;
  if (!saved) {
    console.debug("Think Line capture stopped", { reason: message.reason, stop: message.range?.stop,
      recoveryRounds: message.recoveryRounds, scans: message.scans });
    resetJob();
    footerStatus();
    const stop = message.range?.stop;
    const explanation = job.supplement && stop !== "original-range" ? "补全仍有缺口，已保留当前卡片。" :
      stops[stop] || "没有采集到可用消息。";
    return status((message.reason || explanation) + (job.supplement ? "" : previousNote()), true);
  }
  const input = { ...message, ...saved, limited: !saved.range.verified, reason: "" };
  captureSearch.replace(saved.messages);
  console.debug("Think Line selected capture", { count: input.messages.length, elapsed: message.elapsed,
    first: input.messages[0].index, last: input.messages.at(-1).index, verified: input.range.verified,
    scans: message.scans, steps: message.steps, duplicates: message.duplicates,
    recoveryRounds: message.recoveryRounds, stop: input.range.stop,
    coverage: input.range.coverage, evidence: input.range.evidence });
  void finishRead(input);
}

function detach(message = intro) {
  const previous = page;
  page = undefined;
  retainDisconnected(previous);
  previous?.disconnect();
  tabId = undefined;
  scope = undefined;
  invalidate(message, true);
}

async function beginRead(type) {
  if (busy || clearing || savingSettings) return;
  const complete = type === "supplement";
  if (complete && (!scope || incompleteScope !== scopeKey(scope) || !config)) {
    if (!config) status("请先在 API 设置中保存有效配置。", true);
    return;
  }
  if (!complete) previousButton.hidden = true;
  failedTask = undefined;
  footerStatus();
  ++locationId;
  const token = ++epoch;
  busy = true;
  supplementing = complete;
  if (!complete) {
    snapshot = undefined;
    prepared = undefined;
  }
  setReading(true);
  syncControls();
  if (!complete) readingStatus();
  else status("");
  try {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (token !== epoch) return;
    if (!tab?.url) throw new Error("请在当前 ChatGPT 标签页点击 Chrome 工具栏的 Think Line 图标以授权读取。");
    if (new URL(tab.url).origin !== "https://chatgpt.com") throw new Error("请打开 chatgpt.com 上的对话。");
    if (page && tab.id !== tabId) {
      const previous = page;
      page = undefined;
      retainDisconnected(previous);
      previous.disconnect();
      scope = undefined;
      timeline.render(undefined, true);
    }
    tabId = tab.id;
    if (!page) {
      await chrome.scripting.executeScript({ target: { tabId }, files: pageScripts });
      if (token !== epoch) return;
      attach(tabId);
    }
    if (!await pageReady || token !== epoch || !page || !scope) {
      if (token === epoch) throw new Error("请等待当前对话连接后重试。");
      return;
    }
    let stored = complete || type === "update" ? await loadRange(scope) : undefined;
    if (complete && lastSaved?.range.coverage === "gap" && lastSaved.bodyHashes) {
      stored = { range: lastSaved.range, bodyHashes: lastSaved.bodyHashes };
    }
    if (token !== epoch) return;
    const base = type === "update" ? stored : undefined;
    const target = stored?.range.target;
    if (complete && (!stored?.range.start || !target)) throw new Error("请滚回原采集起点，使用「从当前位置更新思路」。");
    const id = ++captureId;
    activeCapture = id;
    captureJobs.set(id, { connection: page, scope, base, supplement: complete ? stored : undefined, rows: new Map() });
    stopCapture.hidden = type === "preview";
    stopCapture.disabled = false;
    page.postMessage({ type, request: id, ...(complete ? { key: scope.key, branch: scope.branch, account: scope.account,
      supplement: { start: stored.range.start, target } } : {}), ...(base ? { resume: { start: base.range.start,
      ids: base.messages.slice(-12).filter(item => item.id.startsWith("message:")).map(item => item.id) } } : {}) });
  } catch (error) {
    if (token !== epoch) return;
    resetJob();
    footerStatus();
    status(error.message.startsWith("请") ? error.message : "读取权限不可用，请重新点击当前标签页工具栏的 Think Line 图标。", true);
  }
}

readButton.addEventListener("click", () => void beginRead("preview"));
completeButton.addEventListener("click", () => void beginRead("supplement"));
retryButton.addEventListener("click", () => {
  const task = failedTask;
  if (busy || clearing || savingSettings || !page || !scope || !task || scopeKey(scope) !== scopeKey(task.input)) return;
  if (task.revision !== config?.revision) return invalidate("API 配置已变化，请重新更新。", false);
  ++epoch;
  busy = retrying = true;
  setReading(true);
  status("");
  footerStatus();
  syncControls();
  void finishRead(task.input, task);
});
clearButton.addEventListener("click", async () => {
  if (!scope || busy || clearing || (!timeline.hasCards && !captureSearch.hasMessages)) return;
  const current = scope;
  const key = scopeKey(current);
  const token = ++epoch;
  clearing = true;
  ++locationId;
  setReading(true);
  syncControls();
  const sameScope = () => epoch === token && scope && scopeKey(scope) === key;
  try {
    // A cancelled analysis may still be writing its last checkpoint.
    await Promise.allSettled([...pendingAnalyses].flatMap(([result, jobKey]) => jobKey === key ? [result] : []));
    for (const [id, job] of captureJobs) if (scopeKey(job.scope) === key) captureJobs.delete(id);
    const resolved = await canResolveTimeline(key, current.branchObserved);
    const outcome = resolved ? await api({ type: "timeline-clear", key, branchObserved: current.branchObserved }).result :
      { ok: true };
    if (!outcome.ok) throw new Error(outcome.reason);
    volatileRanges.delete(rangeKey(current));
    if (sameScope()) {
      captureSearch.reset();
      timeline.render(undefined, true);
      lastSaved = failedDraft = visibleDraft = undefined;
      failedTask = undefined;
      incompleteScope = snapshot = prepared = undefined;
      previousButton.hidden = true;
      footerStatus();
      status(resolved ? "" : "当前分支尚未核实，已清空当前侧栏。");
    }
  } catch {
    if (sameScope()) status("未能清空保存的结果，请重试。", true);
  } finally {
    clearing = false;
    setReading(busy);
    syncControls();
    if (scope && scopeKey(scope) !== key) selectScope(scope, true);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session" || clearing || !scope) return;
  const key = scopeKey(scope);
  if (!changes[guardKey(key)]?.newValue) return;
  volatileRanges.delete(rangeKey(scope));
  for (const [id, job] of captureJobs) if (scopeKey(job.scope) === key) captureJobs.delete(id);
  invalidate("", true);
});
stopCapture.addEventListener("click", () => {
  if (activeCapture === undefined || !page) return;
  stopCapture.disabled = true;
  page.postMessage({ type: "finish-capture", request: activeCapture });
});

function confirmPage(recovery) {
  return new Promise(resolve => {
    const timer = setTimeout(() => finish(false), 1000);
    function finish(ok) {
      clearTimeout(timer);
      if (verify === finish) verify = undefined;
      resolve(ok);
    }
    verify = finish;
    try { page.postMessage({ type: "verify", request: ++verificationId, recovery }); }
    catch { finish(false); }
  });
}

function offerPrevious(draft, previous = lastSaved) {
  if (!draft?.cards.length || !previous?.document.cards.length) return;
  failedDraft = { document: draft, previous, showingPrevious: false };
  previousButton.textContent = previous.range?.verified ? "查看上次完整结果" : "查看上次结果";
  previousButton.hidden = false;
}

function restorePreviousAfterFailure(draft) {
  offerPrevious(draft);
  if (!lastSaved?.document.cards.length) return;
  timeline.render(lastSaved.document, true);
  if (failedDraft) {
    failedDraft.showingPrevious = true;
    previousButton.textContent = "查看本次部分结果";
  }
}

cancelButton.addEventListener("click", () => {
  if (!modelJob) return;
  ++epoch;
  verify?.(false);
  if (!snapshot?.range.supplemented || !timeline.hasCards) restorePreviousAfterFailure(visibleDraft);
  resetJob();
  footerStatus("已取消整理，可继续当前对话");
  status(modelMessage({ reason: "cancelled" }));
});

async function generateAnalysis(recovery) {
  if (!config || !snapshot || !prepared || prepared.revision !== config.revision ||
      (snapshot.reason && !snapshot.limited) || busy || clearing) return;
  const input = snapshot;
  const setup = prepared;
  const revision = config.revision;
  const token = epoch;
  const proof = recovery ? recoveryProof(input) : undefined;
  busy = true;
  setReading(true);
  syncControls();
  if (!await confirmPage(proof) || token !== epoch || config?.revision !== revision) {
    if (token === epoch) invalidate(recovery ? "无法核对原整理范围，请从需要的起点重新更新。" :
      "当前对话或配置已变化，请重新读取。", false);
    return;
  }
  if (proof) locateRetryStart(input, proof);
  status("");
  footerStatus("正在整理思路…", true);
  const started = performance.now();
  const fullDraft = { cards: [] };
  // An old result can remain available for recovery, but never mix it into a
  // draft generated with a different prompt or configuration.
  const oldCards = setup.complete?.profile === setup.profile ? setup.complete.document.cards : [];
  const keepVisible = input.range.supplemented && timeline.hasCards;
  visibleDraft = undefined;
  let first = true;
  if (!keepVisible) {
    failedDraft = undefined;
    previousButton.hidden = true;
  }
  const job = startAnalysis({ type: "generate", consent: true, revision, messages: input.messages,
    scope: setup.canIndex ? scopeKey(input) : undefined,
    ...(recovery ? { expectedBase: recovery.baseFingerprint } : {}),
    limited: input.limited === true }, ({ phase, card, document, ...metrics }) => {
    if (token !== epoch || modelJob !== job) return;
    if (phase !== "card" && phase !== "draft") return console.debug("Think Line analysis", { phase, ...metrics });
    if (keepVisible) return;
    if (phase === "draft") {
      visibleDraft = document;
      timeline.render(document, false, true);
    } else {
      fullDraft.cards.push(card);
      visibleDraft = fullDraft;
      if (oldCards.length) {
        const current = new Map(oldCards.map(old => [old.id, old]));
        for (const entry of fullDraft.cards) current.set(entry.id, entry);
        timeline.render({ cards: [...current.values()] }, false, true);
      } else {
        if (fullDraft.cards.length === 1) timeline.render(undefined, true);
        timeline.append(card);
      }
    }
    if (!first || !visibleDraft.cards.length) return;
    first = false;
    console.debug("Think Line first card validated", metrics);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (token === epoch) console.debug("Think Line first card visible frame", { elapsed: Math.round(performance.now() - started) });
    }));
  });
  modelJob = job;
  pendingAnalyses.set(job.result, scopeKey(input));
  void job.result.then(() => pendingAnalyses.delete(job.result));
  cancelButton.hidden = false;
  const result = await job.result;
  if (token !== epoch || modelJob !== job) return;
  if (!await confirmPage(proof) || token !== epoch || modelJob !== job) {
    if (token === epoch && modelJob === job) invalidate("对话已变化，请重新读取。", false);
    return;
  }
  if (result.ok && keepVisible && !result.value.cards.length) {
    await clearAnalysisProgress(scopeKey(input), setup.fingerprint);
    if (token !== epoch || modelJob !== job) return;
    failedTask = undefined;
    resetJob();
    footerStatus();
    return status("模型未返回可替换的卡片，已保留已有结果。", true);
  }
  if (!result.ok) {
    console.debug("Think Line analysis result", { reason: result.reason, status: result.status, diagnostic: result.diagnostic,
      elapsed: Math.round(performance.now() - started) });
    if (!keepVisible) {
      if (visibleDraft?.cards.length && !lastSaved?.document.cards.length) timeline.render(visibleDraft, false, true);
      restorePreviousAfterFailure(visibleDraft);
    }
    const notice = rememberFailure(input, revision, setup.fingerprint, setup.baseFingerprint, result);
    snapshot = prepared = undefined;
    resetJob();
    footerStatus(result.diagnostic?.totalSavedCards ? "已保留有效卡片。" : "");
    return status(notice, Boolean(notice));
  }
  failedDraft = undefined;
  previousButton.hidden = true;
  timeline.render(result.value, false, true);
  if (first && result.value.cards.length && setup.route !== "incremental") {
    console.debug("Think Line first card rendered", Math.round(performance.now() - started));
  }
  const bodyHashes = input.range.coverage === "gap" ? await bodyFingerprints(input.messages) : undefined;
  if (token !== epoch || modelJob !== job) return;
  const latest = { fingerprint: setup.fingerprint, profile: setup.profile, messageHashes: setup.hashes,
    messageCount: input.messages.length, document: result.value, title: input.title || scope?.title || "ChatGPT 对话",
    range: storedCoverage(input.range), ...(bodyHashes ? { bodyHashes } : {}) };
  const key = scopeKey(input);
  const committed = setup.canIndex ? await api({ type: "timeline-save", key, guard: setup.guard, latest,
    branchObserved: input.branchObserved }).result : { ok: false, reason: "timeline_branch" };
  if (committed.ok) await clearAnalysisProgress(key, setup.fingerprint);
  if (token !== epoch || modelJob !== job) return;
  if (!committed.ok && committed.reason === "changed") return invalidate("已清空本会话的思路。", true);
  if (input.limited) offerPrevious(result.value, setup.complete ?? lastSaved);
  lastSaved = latest;
  failedTask = undefined;
  incompleteScope = input.range.coverage === "gap" && result.value.cards.length ? scopeKey(input) : undefined;
  snapshot = undefined;
  prepared = undefined;
  visibleDraft = undefined;
  resetJob();
  status(committed.ok ? (input.limited ? "" : readyStatus(result.value)) : "未能保存本次思路，已保留在当前侧栏。", !committed.ok);
  footerStatus(input.range.stop === "selected-end" ? "已整理至手动选定的尾部" : input.limited ? "" : "已完成本次思路整理");
  console.debug("Think Line all cards rendered", Math.round(performance.now() - started));
}

chrome.tabs.onActivated.addListener(info => {
  if (info.windowId === windowId && info.tabId !== tabId) {
    detach();
    void chrome.tabs.get(info.tabId).then(restorePage).catch(() => {});
  }
});
chrome.runtime.onMessage.addListener(message => {
  if (message.type === "think-line-tab-granted") void chrome.tabs.get(message.tabId).then(restorePage).catch(() => {});
});
// Restore a locally cached timeline after reload using the current tab grant.
async function restorePage(tab) {
  if (page || busy || !tab?.active || tab.windowId !== windowId || !tab.url?.startsWith("https://chatgpt.com/")) return;
  const token = epoch;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: pageScripts });
    if (token !== epoch || page || busy) return;
    tabId = tab.id;
    attach(tab.id);
  } catch {
    // Chrome may require the user to reopen the side panel to renew activeTab.
  }
}

chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (id === tabId && change.status === "loading") detach("页面正在加载…");
  if (change.status === "complete") void restorePage(tab);
});

const initial = await api({ type: "config" }).result;
if (initial.ok) showConfig(initial.value);
else status(modelMessage(initial), true, byId("settings-status"));

void chrome.tabs.query({ active: true, windowId }).then(([tab]) => restorePage(tab)).catch(() => {});
