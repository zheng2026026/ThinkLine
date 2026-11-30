import { ModelError } from "./ai-provider.mjs";

export function validationError(reason, field, rule) {
  const error = new ModelError(reason);
  error.diagnostic = { field, rule };
  return error;
}

const fence = /^\`\`\`(?:json|ndjson|jsonl)?$/i;

// Only use brackets and quoting to find record boundaries. JSON.parse still
// decides whether the complete record is valid JSON.
function scan(frame, line) {
  for (const ch of line) {
    if (frame.quoted) {
      if (frame.escaped) frame.escaped = false;
      else if (ch === "\\") frame.escaped = true;
      else if (ch === '"') frame.quoted = false;
    } else if (ch === '"') frame.quoted = true;
    else if (ch === "{" || ch === "[") frame.closing.push(ch === "{" ? "}" : "]");
    else if ((ch === "}" || ch === "]") && ch !== frame.closing.pop()) return false;
  }
  return frame.closing.length > 0;
}

export function recordStream({ key, accept, onWarning = () => {}, allowEmpty = true }) {
  let pending = "";
  let frame;
  let document;
  let ended = false;
  let residualChars = 0;
  let records = 0;
  let validatedCards = 0;
  let rejected = 0;
  let firstError;

  function reject(error, index = records || 1) {
    rejected++;
    if (!firstError) {
      firstError = error;
      firstError.diagnostic = { ...error.diagnostic, card: index };
    }
  }

  function record(value, bareCard = false) {
    if (value?.type === "end") {
      if (Object.hasOwn(value, "count") && value.count !== records) onWarning({ field: "count", rule: "count_ignored" });
      ended = true;
      return;
    }
    records++;
    try {
      if (ended) throw validationError("output_invalid", "record", "after_end");
      if (accept(value, records, bareCard)) validatedCards++;
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      reject(error);
    }
  }

  function syntaxError(incomplete, size = 0) {
    if (incomplete) residualChars = size;
    reject(validationError("output_json", "record", incomplete ? "unfinished_json" : "json_syntax"), ++records);
  }

  function line(text) {
    const trimmed = text.trim();
    if (!frame && (!trimmed || fence.test(trimmed))) return;
    if (document) {
      reject(validationError("output_invalid", "record", "after_end"), records + 1);
      return;
    }

    let value;
    if (frame) {
      frame.lines.push(text);
      if (scan(frame, text)) return;
      try { value = JSON.parse(frame.lines.join("\n")); }
      catch { syntaxError(false); return; }
      finally { frame = undefined; }
    } else {
      try { value = JSON.parse(trimmed); }
      catch {
        const candidate = { lines: [text], closing: [], quoted: false, escaped: false };
        if (/^[{[]/.test(trimmed) && scan(candidate, text)) frame = candidate;
        else syntaxError(false);
        return;
      }
    }

    const collection = Array.isArray(value) ? value :
      value && typeof value === "object" && !Object.hasOwn(value, "type") ? value[key] : undefined;
    if (collection !== undefined) {
      if (records || ended) reject(validationError("output_invalid", "record", "array_items"), records + 1);
      else if (!Array.isArray(collection)) reject(validationError("output_fields", key, "array_items"), 1);
      else document = collection;
      return;
    }
    record(value);
  }

  function inspect(transport, interrupted = false) {
    line(pending);
    pending = "";
    if (frame) {
      syntaxError(true, frame.lines.join("\n").trim().length);
      frame = undefined;
    }
    const truncated = transport?.finishReason === "length" || transport?.reason === "output_limit";
    // A complete array is an alternative document format, so wait until EOF
    // before trusting its closing bracket or publishing any of its entries.
    if (document && !interrupted && !truncated && !firstError) {
      for (const value of document) {
        const bareCard = key === "cards" && value && typeof value === "object" && !Object.hasOwn(value, "type");
        record(value, bareCard);
      }
      ended = true;
    }
    const detail = { validatedCards, rejectedRecords: rejected, finishReason: transport?.finishReason ?? null,
      protocolEnd: ended, transportEnd: Number.isFinite(transport?.doneMs), truncated, residualChars };
    if (interrupted) return { ...firstError?.diagnostic, ...detail };
    if (truncated) {
      const error = new ModelError("output_limit", transport?.status);
      error.diagnostic = detail;
      throw error;
    }
    if (firstError) {
      Object.assign(firstError.diagnostic, detail);
      throw firstError;
    }
    if ((!records && !allowEmpty) || (!records && !ended) || (!ended && transport?.finishReason !== "stop")) {
      const error = validationError("output_incomplete", "end", records || allowEmpty ? "no_completion_proof" : "missing_operation");
      Object.assign(error.diagnostic, detail);
      throw error;
    }
    return detail;
  }

  return {
    push(chunk) {
      let searchFrom = pending.length;
      pending += chunk;
      let start = 0;
      for (let newline; (newline = pending.indexOf("\n", searchFrom)) !== -1;) {
        line(pending.slice(start, newline));
        start = searchFrom = newline + 1;
      }
      pending = pending.slice(start);
    },
    finish(transport) { return inspect(transport); },
    interrupt(transport) { return inspect(transport, true); },
  };
}
