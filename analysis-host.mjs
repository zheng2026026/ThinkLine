import { configKey, parseBase } from "./ai-config.mjs";
import { ModelError } from "./ai-provider.mjs";
import { cardFingerprint, messageFingerprints } from "./cards.mjs";
import { analysisPlan, reusableAnalysis } from "./analysis-plan.mjs";
import { analyze } from "./analysis-runner.mjs";
import { analysisProgressPrefix, completeTimeline, parseTimelineScope, readTimeline } from "./timeline-storage.mjs";

const progressKey = (scope, fingerprint) => analysisProgressPrefix(scope) + fingerprint;

export async function loadAnalysisProgress(scope, fingerprint) {
  const key = progressKey(scope, fingerprint);
  return chrome.storage.session.get(key).then(values => values[key]).catch(() => undefined);
}

export function clearAnalysisProgress(scope, fingerprint) {
  return chrome.storage.session.remove(progressKey(scope, fingerprint)).catch(() => {});
}

// The panel is an extension-owned document. Storage grants remain restricted
// to trusted extension contexts, and the key never enters the page port or DOM.
async function generate(message, signal, onProgress) {
  const config = await chrome.storage.local.get(configKey).then(values => values[configKey],
    () => { throw new ModelError("storage_error"); });
  if (!config) throw new ModelError("not_configured");
  if (message.revision !== config.revision) throw new ModelError("config_changed");
  if (!await chrome.permissions.contains({ origins: [parseBase(config.base).originPermission] })) {
    throw new ModelError("missing_permission");
  }
  if (message.type !== "generate" || message.consent !== true || !Array.isArray(message.messages) ||
      !message.messages.length) throw new ModelError("coverage_gap");
  const scope = parseTimelineScope(message.scope) ? message.scope : undefined;
  const throttleKey = `think-line-backoff:${config.revision}`;
  const [stored, record] = await Promise.all([chrome.storage.session.get(throttleKey).catch(() => ({})),
    scope && !message.limited ? readTimeline(scope).catch(() => undefined) : undefined]);
  const profile = await cardFingerprint([], config.revision);
  const complete = completeTimeline(record);
  const baseFingerprint = complete?.fingerprint ?? null;
  if (Object.hasOwn(message, "expectedBase") && message.expectedBase !== baseFingerprint) {
    throw new ModelError("recovery_base_changed");
  }
  const cached = reusableAnalysis(complete, profile);
  const hashes = await messageFingerprints(message.messages);
  const plan = analysisPlan(message.messages, hashes, cached);
  const fingerprint = scope ? await cardFingerprint(message.messages, config.revision) : undefined;
  const checkpoints = fingerprint ? {
    load: async () => {
      const saved = await loadAnalysisProgress(scope, fingerprint);
      if (saved?.baseFingerprint === baseFingerprint) return saved;
    },
    save: progress => chrome.storage.session.set({ [progressKey(scope, fingerprint)]: { ...progress, baseFingerprint } }),
  } : undefined;
  onProgress({ phase: "analysis-plan", route: plan.route, messagesRead: message.messages.length,
    messagesPlanned: plan.job?.indices.length, chunks: plan.chunks?.length });
  return analyze(config, message.messages, plan, { signal, onProgress, checkpoints, retryUntil: stored[throttleKey],
    onThrottle: until => chrome.storage.session.set({ [throttleKey]: until }).catch(() => {}) });
}

export function startAnalysis(message, onProgress = () => {}) {
  const controller = new AbortController();
  // Closing the panel or navigating its document also aborts network work.
  const cancel = () => controller.abort("cancelled");
  globalThis.addEventListener("pagehide", cancel, { once: true });
  const result = generate(message, controller.signal, progress => {
    if (!controller.signal.aborted) onProgress(progress);
  }).then(value => ({ ok: true, value }), error => ({
    ok: false, reason: controller.signal.aborted ? "cancelled" : (error?.code ?? "provider_error"), status: error?.status,
    retryAfter: error?.retryAfter, diagnostic: error?.diagnostic,
  })).finally(() => globalThis.removeEventListener("pagehide", cancel));
  return { result, cancel };
}
