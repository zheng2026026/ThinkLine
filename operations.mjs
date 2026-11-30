import { cardReader } from "./cards.mjs";
import { recordStream, validationError } from "./structured-output.mjs";

export function operationStream(messages, job, plan, onOperation, onWarning, { allowEmpty, mayRequestContext } = {}) {
  const read = cardReader(messages, new Set(job.indices), onWarning);
  const updated = new Set();
  let special;
  const parser = recordStream({ key: "operations", onWarning, allowEmpty: Boolean(allowEmpty),
    accept(value, index) {
      if (index > 12 || special) throw validationError("output_fields", "operation", "operation_limit_or_conflict");
      if (value?.type === "context") {
        if (!mayRequestContext || allowEmpty || index !== 1 || !Array.isArray(value.ids) || !value.ids.length || value.ids.length > 2 ||
            !value.ids.every(id => typeof id === "string" && /^m[1-9]\d*$/.test(id))) {
          throw validationError("source_invalid", "ids", "invalid_context_request");
        }
        const supplemented = plan.incremental(value.ids);
        if (!supplemented || supplemented.indices.length <= job.indices.length) {
          throw validationError("source_invalid", "ids", "unavailable_context");
        }
        special = { type: "context", ids: value.ids };
        return false;
      }
      if (value?.type !== "op" || !["CREATE", "UPDATE", "NO_CHANGE"].includes(value.op)) {
        throw validationError("output_fields", "op", "invalid_operation");
      }
      if (value.op === "NO_CHANGE") {
        if (index !== 1) throw validationError("output_fields", "op", "no_change_conflict");
        special = { type: "unchanged" };
        return false;
      }
      if (value.op === "UPDATE" && (!plan.allowedCards.has(value.cardId) || updated.has(value.cardId))) {
        throw validationError("output_fields", "cardId", "invalid_update_target");
      }
      const card = read(value.card, index);
      const evidence = card.sourceRefs.filter(ref => ref.index >= plan.prefix);
      if (!evidence.length) throw validationError("source_invalid", "sources", "new_evidence_required");
      if (value.op === "CREATE") card.sourceRefs = evidence;
      if (value.op === "UPDATE") updated.add(value.cardId);
      const fromPrevious = value.op === "CREATE" && typeof value.fromPrevious === "string" ?
        value.fromPrevious.replace(/\s+/gu, " ").trim() : undefined;
      onOperation(card, { cardId: value.op === "UPDATE" ? value.cardId : undefined, fromPrevious, newEvidenceStart: plan.prefix });
      return true;
    },
  });
  return { push: parser.push, interrupt: parser.interrupt, finish(transport) {
    return { diagnostic: parser.finish(transport), control: special };
  } };
}
