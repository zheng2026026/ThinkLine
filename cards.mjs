import { analysisVersion } from "./analysis-prompt.mjs";
import { recordStream, validationError } from "./structured-output.mjs";
import { mergeEvidence } from "./card-evidence.mjs";

async function hash(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

const evidence = ({ id, role, text, replyStatus, gapBefore }) => [id, role, text, replyStatus, gapBefore];
export const cardFingerprint = (messages, revision) =>
  hash([analysisVersion, revision, messages.map(evidence)]);

export const messageFingerprints = messages => Promise.all(messages.map(item => hash(evidence(item))));

export const categoryKey = name => name.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

export function localSourceAnchor({ id, role, anchor }) {
  return anchor?.messageId && id === `message:${anchor.messageId}` && anchor.role === role ? { anchor } : {};
}

const normalized = value => typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
const meaningful = value => /[\p{L}\p{N}]/u.test(value);

function statementEvidence(raw, messages, permitted, warn) {
  if (raw.evidence === undefined) return [];
  const evidence = [];
  let ignored = !Array.isArray(raw.evidence) || raw.evidence.length > 24;
  for (const entry of Array.isArray(raw.evidence) ? raw.evidence.slice(0, 24) : []) {
    const [targets, id, supplied] = Array.isArray(entry) ? entry : [];
    const index = typeof id === "string" && /^m[1-9]\d*$/.test(id) ? Number(id.slice(1)) - 1 : -1;
    const source = messages[index];
    const quote = typeof supplied === "string" ? supplied.trim() : "";
    const exact = normalized(quote);
    const text = normalized(source?.text);
    const at = exact && text.indexOf(exact);
    if (typeof targets !== "string" || targets.length > 48 || !source?.id?.startsWith("message:") ||
        !["user", "assistant"].includes(source.role) || (permitted && !permitted.has(index)) || !meaningful(exact) ||
        Array.from(quote).length > 100 || at < 0 || at !== text.lastIndexOf(exact) || !source.text.includes(quote) ||
        (source.segmentText !== undefined && !source.segmentText.includes(quote))) {
      ignored = true;
      continue;
    }
    for (const target of targets.split(",")) {
      const position = /^([rx])([1-9]\d*)$/.exec(target);
      const field = target === "t" ? "title" : target === "d" ? "detail" :
        position?.[1] === "r" ? "retained" : position ? "discarded" : undefined;
      const item = position && Array.isArray(raw[field]) ? raw[field][Number(position[2]) - 1] : undefined;
      const label = normalized(position ? (field === "retained" ? item : item?.idea) : raw[field]);
      if (!field || !label) { ignored = true; continue; }
      evidence.push({ field, label, id: source.id, role: source.role, quote, index, exact: true, ...localSourceAnchor(source) });
    }
  }
  if (ignored) warn({ field: "evidence", rule: "unverified_evidence_omitted" });
  return evidence;
}

function sourceRefs(raw, messages, permitted, warn) {
  if (!Array.isArray(raw) || !raw.length) throw validationError("source_invalid", "sources", "source_required");
  if (raw.length > 8) warn({ field: "sources", rule: "extra_sources_omitted" });
  const result = new Map();
  for (const ref of raw) {
    const alias = typeof ref === "string" ? ref : ref?.id;
    const parts = typeof alias === "string" && /^m([1-9]\d*)$/.exec(alias);
    const index = parts ? Number(parts[1]) - 1 : -1;
    const source = messages[index];
    if (!source?.id || (permitted && !permitted.has(index))) throw validationError("source_invalid", "sources", "source_outside_segment");
    const text = normalized(source.segmentText ?? source.text);
    if (!text) throw validationError("source_invalid", "sources", "source_empty");
    const selected = normalized(ref?.quote) || normalized(ref?.hint);
    const start = selected ? text.indexOf(selected) : 0;
    if (start < 0 || (!ref?.quote && selected && start !== text.lastIndexOf(selected))) {
      throw validationError("source_invalid", "sources", "quote_mismatch");
    }
    // Derive a short verified excerpt from the actual message. The request
    // sends only the alias, and localSourceAnchor verifies the stable DOM ID.
    if (!result.has(source.id) && result.size < 8) {
      const quote = selected ? text.slice(start, start + Math.min(100, selected.length)) : Array.from(text).slice(0, 58).join("");
      result.set(source.id, { id: source.id, role: source.role, quote, index, ...localSourceAnchor(source) });
    }
  }
  return [...result.values()].sort((a, b) => a.index - b.index);
}

export function cardReader(messages, permitted, onWarning = () => {}, topicNames) {
  return (raw, card) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw validationError("output_fields", "card", "object_required");
    const warn = item => onWarning({ ...item, card });
    function phrase(value, field, target, required = false) {
      const text = normalized(value);
      if (required && !meaningful(text)) throw validationError("output_fields", field, "required_text");
      if (typeof value === "string" && text.length > target) warn({ field, rule: "length_preserved" });
      else if (value != null && typeof value !== "string") warn({ field, rule: "optional_value_omitted" });
      return text;
    }
    function list(value, field) {
      if (Array.isArray(value)) return value;
      if (value != null) warn({ field, rule: "optional_value_omitted" });
      return [];
    }
    const topicId = typeof raw.topicId === "string" && /^[a-z0-9_-]{1,48}$/i.test(raw.topicId) ? raw.topicId : undefined;
    const category = phrase(topicNames?.get(topicId) ?? raw.category, "category", 40, true);
    if (categoryKey(category) === "全部") throw validationError("output_fields", "category", "reserved_category");
    const title = phrase(raw.title, "title", 80, true);
    const retained = list(raw.retained, "retained").map(value => phrase(value, "retained", 40)).filter(Boolean);
    const discarded = [];
    for (const item of list(raw.discarded, "discarded")) {
      const idea = phrase(item?.idea, "discarded.idea", 60);
      const reason = phrase(item?.reason, "discarded.reason", 120);
      if (idea && reason) discarded.push({ idea, reason });
      else warn({ field: "discarded", rule: "missing_idea_or_reason" });
    }
    const detail = phrase(raw.detail, "detail", 160);
    if (![detail, ...retained, ...discarded.map(item => item.idea)].some(meaningful)) {
      throw validationError("output_fields", "card", "missing_semantic_content");
    }
    const refs = sourceRefs(raw.sources ?? raw.sourceRefs, messages, permitted, warn);
    const topicScope = Array.from(normalized(raw.topicScope)).slice(0, 48).join("");
    const transition = phrase(raw.transitionToNext, "transitionToNext", 80);
    const cardData = {
      id: `record-${card}`, category, title, stage: phrase(raw.stage, "stage", 40),
      ...(typeof raw.transitionToNext === "string" ? { transitionToNext: transition } : {}),
      retained, discarded, detail,
      sourceRefs: refs, ...(topicId ? { topicId } : {}), ...(topicScope ? { topicScope } : {}),
    };
    return mergeEvidence(cardData, { evidence: statementEvidence(raw, messages, permitted, warn) });
  };
}

export function cardStream(onCard, messages, permitted, onWarning, topicNames) {
  const read = cardReader(messages, permitted, onWarning, topicNames);
  return recordStream({ key: "cards", onWarning,
    accept(value, index, legacy) {
      if (!legacy && value?.type !== "card") throw validationError("output_fields", "type", "card_record_required");
      // Accept a complete flat card while keeping explicitly invalid envelopes
      // and every required field on the existing validation path.
      const flat = !legacy && !Object.hasOwn(value, "card") && Object.hasOwn(value, "category") &&
        Object.hasOwn(value, "title") && (Object.hasOwn(value, "sources") || Object.hasOwn(value, "sourceRefs"));
      onCard(read(legacy || flat ? value : value.card, index));
      return true;
    },
  });
}
