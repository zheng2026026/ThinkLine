const scopePrefix = "semantic-timeline:v3:";
const schemaVersion = 1;
const mutations = new Map();

export const scopeKey = ({ account, key, branch }) => scopePrefix + JSON.stringify([account ?? "", key, branch]);
export const rangeKey = scope => `think-line-capture:${scopeKey(scope)}`;
export const guardKey = key => `think-line-clear:${key}`;
export const analysisProgressPrefix = key => `think-line-analysis:${key}:`;
const stableConversation = /^\/c\/[\w-]{1,200}$/;

export function parseTimelineScope(key) {
  if (typeof key !== "string" || key.length >= 4096 || !key.startsWith(scopePrefix)) return undefined;
  try {
    const fields = JSON.parse(key.slice(scopePrefix.length));
    if (!Array.isArray(fields) || fields.length !== 3 || fields.some(value => typeof value !== "string")) return undefined;
    const [account, conversation, branch] = fields;
    const scope = { account, key: conversation, branch };
    return scopeKey(scope) === key ? scope : undefined;
  } catch {
    return undefined;
  }
}

function storageArea(scope) {
  return stableConversation.test(scope.key) ? chrome.storage.local : chrome.storage.session;
}

function legacyKey(scope) {
  return !scope.account && stableConversation.test(scope.key) ?
    `semantic-timeline:v2:${JSON.stringify([scope.key, scope.branch])}` : undefined;
}

export async function readTimeline(key) {
  const scope = parseTimelineScope(key);
  if (!scope) return undefined;
  const stored = (await storageArea(scope).get(key))[key];
  if (stored) {
    if (stored.schemaVersion !== schemaVersion || scopeKey(stored.scope) !== key) throw new Error("timeline_schema");
    return stored;
  }
  const oldKey = legacyKey(scope);
  if (oldKey) {
    const old = (await chrome.storage.session.get(oldKey))[oldKey];
    if (old?.document) return { legacy: true, latest: { ...old, range: { verified: true, coverage: "complete" } } };
  }
}

export const completeTimeline = record => record?.latest?.range?.verified ? record.latest : record?.previousComplete;
export const timelineGuard = async key => (await chrome.storage.session.get(guardKey(key)))[guardKey(key)] ?? null;

export async function canResolveTimeline(key, branchObserved) {
  const scope = parseTimelineScope(key);
  if (!scope) return false;
  if (branchObserved || scope.branch !== "[]" || !stableConversation.test(scope.key)) return true;
  const family = scopePrefix + JSON.stringify([scope.account, scope.key]).slice(0, -1) + ",";
  const local = chrome.storage.local;
  const names = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
  return !names.some(name => name.startsWith(family) && name !== key);
}

export function storedCoverage(range) {
  const { start, target, coverage, verified, bounded, stable, stop, evidence } = range;
  return {
    coverage, verified, bounded, stable, stop, evidence,
    ...(start ? { start: { id: start.id, index: start.index, role: start.role, top: start.top, stable: start.stable } } : {}),
    ...(target ? { target: { id: target.id, index: target.index, exact: target.exact } } : {}),
  };
}

export async function mutateTimeline(message) {
  const { key, guard, latest, type } = message;
  const scope = parseTimelineScope(key);
  if (!scope) throw new Error("timeline_scope");
  const pending = (mutations.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const storage = storageArea(scope);
    if (type === "timeline-clear") {
      if (!await canResolveTimeline(key, message.branchObserved)) throw new Error("timeline_branch");
      const oldKey = legacyKey(scope);
      const session = chrome.storage.session;
      const keys = session.getKeys ? await session.getKeys() : Object.keys(await session.get(null));
      await session.remove([rangeKey(scope), ...keys.filter(name => name.startsWith(analysisProgressPrefix(key))),
        ...(oldKey ? [oldKey, `think-line-capture:${oldKey}`, `think-line-validated-partial:${oldKey}`,
          ...keys.filter(name => name.startsWith(analysisProgressPrefix(oldKey)))] : [])]);
      await storage.remove(key);
      await session.set({ [guardKey(key)]: crypto.randomUUID() });
      return true;
    }
    if (!Array.isArray(latest?.document?.cards) || !latest.range || typeof latest.fingerprint !== "string") {
      throw new Error("timeline_record");
    }
    if (await timelineGuard(key) !== guard) throw new Error("timeline_cleared");
    if (!await canResolveTimeline(key, message.branchObserved)) throw new Error("timeline_branch");
    const before = await readTimeline(key);
    if (message.migration && !before?.legacy) return true;
    const previousComplete = !latest.range.verified ? completeTimeline(before) : undefined;
    await storage.set({ [key]: { schemaVersion, scope, updatedAt: Date.now(), latest,
      ...(previousComplete ? { previousComplete } : {}) } });
    return true;
  });
  mutations.set(key, pending);
  try { return await pending; }
  finally { if (mutations.get(key) === pending) mutations.delete(key); }
}
