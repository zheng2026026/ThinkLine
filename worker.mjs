import { configKey, parseBase } from "./ai-config.mjs";
import { ModelError, requestCompletion, resolveConfig } from "./ai-provider.mjs";
import { mutateTimeline } from "./timeline-storage.mjs";

const localReady = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
const panelURL = chrome.runtime.getURL("panel.html");
const publicConfig = config => config && { base: config.base, model: config.model, revision: config.revision };
let migration;
const saved = async () => {
  try {
    await localReady;
    const config = (await chrome.storage.local.get(configKey))[configKey];
    if (!config || !Object.hasOwn(config, "thinkingMode")) return config;
    if (!migration || migration.revision !== config.revision) {
      const { thinkingMode, ...rest } = config;
      const updated = { ...rest, revision: crypto.randomUUID() };
      const result = chrome.storage.local.set({ [configKey]: updated }).then(() => updated).catch(error => {
        migration = undefined;
        throw error;
      });
      migration = { revision: config.revision, result };
    }
    return await migration.result;
  } catch {
    throw new ModelError("storage_error");
  }
};

function enableToolbarPanel() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(console.error);
}
chrome.runtime.onInstalled.addListener(enableToolbarPanel);
chrome.action.onClicked.addListener(tab => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(console.error);
  chrome.runtime.sendMessage({ type: "think-line-tab-granted", tabId: tab.id }).catch(() => {});
});

async function checkPermission(config) {
  if (!await chrome.permissions.contains({ origins: [parseBase(config.base).originPermission] })) {
    throw new ModelError("missing_permission");
  }
}

async function handle(message, signal) {
  if (message.type === "timeline-save" || message.type === "timeline-clear") {
    await localReady;
    try { return await mutateTimeline(message); }
    catch (error) {
      console.debug("Think Line timeline storage", { operation: message.type, reason: error.message });
      throw new ModelError(error.message === "timeline_cleared" ? "changed" : "storage_error");
    }
  }
  const config = await saved();
  if (message.type === "config") return publicConfig(config) ?? null;
  if (message.type === "save") {
    const draft = resolveConfig(message.draft, config);
    await checkPermission(draft);
    if (draft.base === config?.base && draft.model === config.model && draft.key === config.key) return publicConfig(config);
    const updated = { ...draft, revision: crypto.randomUUID() };
    try { await chrome.storage.local.set({ [configKey]: updated }); }
    catch { throw new ModelError("storage_error"); }
    return publicConfig(updated);
  }
  if (!config) throw new ModelError("not_configured");
  if (message.revision !== config.revision) throw new ModelError("config_changed");
  await checkPermission(config);
  if (message.type === "test") {
    await requestCompletion(config, [{ role: "user", content: "请回复 OK。" }], { signal });
    return true;
  }
  throw new ModelError("request_rejected");
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "think-line-api" || port.sender?.url !== panelURL) return;
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  let started = false;
  port.onMessage.addListener(async message => {
    if (started || !message) return;
    started = true;
    try {
      const value = await handle(message, controller.signal);
      if (!controller.signal.aborted) port.postMessage({ ok: true, value });
    } catch (error) {
      if (!controller.signal.aborted) port.postMessage({ ok: false, reason: error.code, status: error.status, retryAfter: error.retryAfter });
    }
  });
});
