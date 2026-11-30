import { parseBase, providers, estimatePrompt, estimateTokens, completionParameters } from "./ai-config.mjs";

export class ModelError extends Error {
  constructor(code, status, retryAfter) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function resolveConfig(draft, saved) {
  const url = parseBase(draft?.base);
  if (!url) throw new ModelError("invalid_base");
  const model = typeof draft?.model === "string" ? draft.model.trim() : "";
  if (!model || model.length > 200 || /[\x00-\x1f\x7f]/.test(model)) throw new ModelError("invalid_model");

  const supplied = typeof draft.key === "string" ? draft.key.trim() : "";
  const key = supplied || (url.base === saved?.base ? saved.key : "");
  if (!key || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) throw new ModelError("missing_key");

  const provider = providers.find(option => option.id === draft.provider)?.id || "custom";
  return { provider, base: url.base, model, key };
}

export function classifyError(status, data) {
  const error = data?.error ?? data?.base_resp ?? data ?? {};
  const tag = String(error.code ?? error.status_code ?? "") + " " + String(error.type ?? "");
  const message = String(error.message ?? error.status_msg ?? (typeof error === "string" ? error : "")).slice(0, 4096);
  if (status === 402 || /insufficient.quota|insufficient.balance|billing.hard.limit|resource.exhausted|\b1008\b/i.test(tag) ||
      /insufficient (?:balance|quota|credits)|exceeded your current quota|欠费|余额不足|额度不足/i.test(message)) return "quota";
  if (/unsupported.country.region|region.not.supported/i.test(tag)) return "region_unavailable";
  if (/invalid.api.key|authentication|\b1004\b/i.test(tag) || status === 401) return "authentication";
  const parameter = `${String(error.param ?? "").slice(0, 128)} ${message}`;
  if ([400, 422].includes(status) && /\b(?:enable_thinking|reasoning_effort|thinking)\b/i.test(parameter) &&
      /unsupported|not support|unknown|unrecognized|not allowed|invalid|不支持|不允许|无效/i.test(`${tag} ${message}`)) {
    return "thinking_parameter_unsupported";
  }
  if (/model.not.found|model.not.exist|invalid.model/i.test(tag) ||
      /model.{0,50}(?:does not exist|not found|not available|not supported)|模型.{0,50}(?:不存在|未开通|未找到)/i.test(message)) return "model_not_found";
  if (status === 403) return "authentication";
  if (status === 429 || /rate.limit|too.many.requests|\b1002\b/i.test(tag)) return "rate_limit";
  if (/context.length|context.window|input.too.long|maximum context|上下文长度/i.test(tag + " " + message)) return "context_limit";
  if (status === 404) return "endpoint_not_found";
  if (status === 408 || status === 504) return "timeout";
  return status >= 500 ? "provider_error" : "request_rejected";
}

async function readBody(response, onChunk, limit, onBytes = () => {}) {
  const reader = response.body?.getReader();
  if (!reader) throw new ModelError("response_no_content", response.status);
  let bytes = 0;
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { onChunk(decoder.decode(), true); return; }
      if (!value.byteLength) continue;
      onBytes();
      bytes += value.byteLength;
      if (bytes > limit) throw new ModelError("output_limit", response.status);
      if (onChunk(decoder.decode(value, { stream: true }))) return;
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readJson(response, limit = 2000000, onBytes) {
  let text = "";
  await readBody(response, chunk => { text += chunk; }, limit, onBytes);
  try { return JSON.parse(text); } catch { throw new ModelError("output_invalid"); }
}

function checkProviderError(status, data) {
  if (data?.error || (data?.base_resp?.status_code && Number(data.base_resp.status_code) !== 0)) {
    throw new ModelError(classifyError(status, data), status >= 400 ? status : undefined);
  }
}

function measuredUsage(usage) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  return { input: count(usage?.prompt_tokens ?? usage?.input_tokens),
    output: count(usage?.completion_tokens ?? usage?.output_tokens),
    cached: count(usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens),
    reasoningTokens: count(usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens) };
}

function sseReader(onEvent) {
  let buffer = "";
  let data = [];
  let type;
  function dispatch() {
    const payload = data.join("\n");
    const event = type;
    data = [];
    type = undefined;
    return Boolean(payload.trim() && onEvent(payload, event));
  }
  return (chunk, eof) => {
    buffer += chunk;
    let lineEnd;
    while ((lineEnd = /\r\n|\n|\r/.exec(buffer))) {
      if (!eof && lineEnd[0] === "\r" && lineEnd.index === buffer.length - 1) break;
      const line = buffer.slice(0, lineEnd.index);
      buffer = buffer.slice(lineEnd.index + lineEnd[0].length);
      if (!line && dispatch()) return true;
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      if (line.startsWith("event:")) type = line.slice(6).trim();
    }
    if (!eof) return false;
    if (buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /, ""));
    return dispatch();
  };
}

function messageText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter(part => /^(text|output_text)$/.test(part?.type))
    .map(part => typeof part.text === "string" ? part.text : "").join("");
}

function mediaType(response) {
  const value = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(value) ? value.slice(0, 100) : null;
}

async function responseText(response, onDelta, observe, diagnostics) {
  const { status } = response;
  let format;
  let initial = "";
  let buffered = "";
  let text = "";
  let done = false;
  let finishReason;
  const headerSse = diagnostics.contentType === "text/event-stream";

  function parse(value) {
    try { return JSON.parse(value); }
    catch { throw new ModelError("response_protocol", status); }
  }

  function handle(event, streamed) {
    checkProviderError(status, event);
    if (event?.usage) {
      for (const [key, value] of Object.entries(measuredUsage(event.usage))) if (value !== undefined) diagnostics[key] = value;
    }
    const choice = event?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta;
    const message = choice.message;
    if ([delta, message].some(value => value && Object.hasOwn(value, "reasoning_content"))) {
      observe("reasoning-field");
    }
    const reasoning = delta?.reasoning_content ?? message?.reasoning_content ?? delta?.reasoning ?? message?.reasoning;
    if (typeof reasoning === "string" && reasoning.trim()) observe("reasoning");
    if ([delta, message].some(value => value && Object.hasOwn(value, "content"))) observe("content-field");
    const content = messageText(delta?.content);
    const full = messageText(message?.content);
    let addition = content;
    if (addition === undefined && full !== undefined) {
      if (text && !full.startsWith(text)) throw new ModelError("response_protocol", status);
      addition = full.slice(text.length);
    }
    if (addition !== undefined) {
      if (addition.trim()) observe("content", streamed);
      text += addition;
      if (text.length > 480000) throw new ModelError("output_limit", status);
      if (streamed && addition) onDelta(addition);
    }
    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      finishReason = ["stop", "length", "content_filter", "tool_calls", "function_call"].includes(choice.finish_reason)
        ? choice.finish_reason : "other";
      diagnostics.finishReason = finishReason;
      observe("finish");
    }
  }

  const sse = sseReader((data, type) => {
    if (/^(ping|heartbeat|keepalive|keep-alive)$/i.test(type ?? "") || /^\[(PING|HEARTBEAT)\]$/i.test(data.trim())) return false;
    observe("sse");
    if (data.trim() === "[DONE]") { done = true; observe("done"); return true; }
    handle(parse(data), true);
    return false;
  });

  try {
    await readBody(response, (chunk, eof = false) => {
      if (!format) {
        initial += chunk;
        const prefix = initial.trimStart();
        const startsSse = /^(?:data:|event:|id:|retry:|:)/.test(prefix);
        const maybeSse = ["data:", "event:", "id:", "retry:"].some(key => key.startsWith(prefix));
        if (!eof && (maybeSse && initial.length <= 1024)) return false;
        const startsJson = /^[{\[]/.test(prefix);
        format = startsSse || (headerSse && !startsJson) ? "sse" : "json";
        diagnostics.protocol = format;
        if (headerSse !== (format === "sse")) observe("protocol-mismatch");
        chunk = initial;
        initial = "";
        if (format === "json") observe("buffered");
      }
      if (format === "sse") return sse(chunk, eof);
      observe("buffered-progress", Boolean(chunk.length));
      buffered += chunk;
      if (buffered.length > 2000000) throw new ModelError("output_limit", status);
      return false;
    }, 4000000, () => observe("bytes"));
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError(format === "json" ? "buffered_interrupted" : "stream_interrupted", status);
  }
  if (format === "json" && buffered.trim()) handle(parse(buffered), false);
  if (finishReason === "length") throw new ModelError("output_limit", status);
  if (format === "sse" && !done && !finishReason) throw new ModelError("stream_interrupted", status);
  if (finishReason && finishReason !== "stop") throw new ModelError("output_stopped", status);
  if (!text.trim()) throw new ModelError(diagnostics.firstReasoningMs !== undefined ? "reasoning_only" : "response_no_content", status);
  return text;
}

function requestShape(messages, parameters) {
  const categories = { systemEstimatedTokens: 0, dialogueEstimatedTokens: 0, contextEstimatedTokens: 0 };
  let userRows = 0;
  let contextCards = 0;
  let userMessages = 0;
  for (const { role, content } of messages) {
    if (role === "system") { categories.systemEstimatedTokens += estimateTokens(content); continue; }
    if (role === "user" && userMessages++ === 0) {
      categories.dialogueEstimatedTokens += estimateTokens(content);
      try { const value = JSON.parse(content); if (Array.isArray(value)) userRows += value.length; } catch {}
      continue;
    }
    categories.contextEstimatedTokens += estimateTokens(content);
    try { const cards = JSON.parse(content)?.previousAnalysis?.cards; if (Array.isArray(cards)) contextCards += cards.length; } catch {}
  }
  return { ...categories, userRows, contextCards, fields: ["model", "messages", "stream", ...Object.keys(parameters)] };
}

function retryAfterMs(value, now = Date.now()) {
  if (!value) return undefined;
  const milliseconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : undefined;
}

export async function requestCompletion(config, messages, {
  signal, stream = false, send = fetch, maxWait = stream ? 150000 : 55000,
  responseWait = 26000, firstTokenWait = 42000, idleWait = 24000, maxOutputTokens,
  onProgress = () => {}, onDelta = () => {},
} = {}) {
  const url = parseBase(config.base);
  if (!url) throw new ModelError("invalid_base");
  const controller = new AbortController();
  const expire = phase => controller.abort(phase);
  const cancel = () => expire("cancelled");
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(() => expire("task"), maxWait);
  let phaseTimer;
  let status;
  let lastProgress = 0;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const diagnostics = { contentType: null };
  const report = (phase, details) => onProgress({ phase, elapsed: elapsed(),
    ...(status === undefined ? {} : { status }), ...details });
  function waitFor(phase, ms) {
    clearTimeout(phaseTimer);
    phaseTimer = setTimeout(() => expire(phase), ms);
  }
  function first(name, metric) {
    if (diagnostics[name] !== undefined) return;
    diagnostics[name] = elapsed();
    report(metric);
  }
  function observe(event, active) {
    switch (event) {
      case "bytes": first("firstBodyMs", "first-body-byte"); break;
      case "sse": first("firstSseMs", "first-sse-data"); break;
      case "reasoning-field": first("reasoningFieldMs", "reasoning-field"); break;
      case "reasoning":
        first("firstReasoningMs", "first-reasoning");
        if (diagnostics.firstContentMs === undefined && diagnostics.protocol === "sse") waitFor("reasoning_idle", idleWait);
        break;
      case "content-field": first("contentFieldMs", "content-field"); break;
      case "content":
        first("firstContentMs", "first-token");
        if (elapsed() - lastProgress > 5000) {
          lastProgress = elapsed();
          report("body-progress");
        }
        if (active) waitFor("idle", idleWait);
        else clearTimeout(phaseTimer);
        break;
      case "finish": first("finishMs", "finish-reason"); break;
      case "done": first("doneMs", "done-marker"); break;
      case "buffered-progress": if (active) waitFor("buffered_idle", idleWait); break;
      default: report(event);
    }
  }

  const estimatedInputTokens = estimatePrompt(messages);
  const parameters = completionParameters(config, maxOutputTokens, stream);
  function summary(text, timer) {
    const { input, output, cached, ...events } = diagnostics;
    return { ...events, timer, inputTokens: input ?? estimatedInputTokens, inputEstimated: input === undefined,
      outputTokens: output ?? null, visibleOutputEstimatedTokens: typeof text === "string" && output === undefined ? estimateTokens(text) : undefined,
      cachedInputTokens: cached };
  }
  try {
    report("sent", { stream, estimatedInputTokens, maxOutputTokens,
      providerOutputCap: parameters.max_tokens ?? parameters.max_completion_tokens,
      thinkingDisableRequested: parameters.thinking?.type === "disabled" || parameters.enable_thinking === false,
      ...requestShape(messages, parameters) });
    waitFor("headers", responseWait);
    const response = await send(url.endpoint, {
      method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal,
      headers: { Authorization: "Bearer " + config.key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.model, messages, stream, ...parameters }),
    });
    status = response.status;
    diagnostics.headersMs = elapsed();
    diagnostics.contentType = mediaType(response);
    waitFor("first_token", firstTokenWait);
    report("headers", { contentType: diagnostics.contentType });
    if (!response.ok) {
      const data = await readJson(response, 65536, () => observe("bytes")).catch(() => undefined);
      if (stream && [400, 422].includes(status) && rejectsStreaming(data)) throw new ModelError("stream_unsupported", status);
      throw new ModelError(classifyError(status, data), status, retryAfterMs(response.headers.get("retry-after")));
    }
    const text = await responseText(response, onDelta, observe, diagnostics);
    report("complete", summary(text));
    return text;
  } catch (caught) {
    const timer = signal?.aborted ? (signal.reason === "task" ? "analysis_task" : "cancelled") : controller.signal.reason;
    const reasoning = diagnostics.firstReasoningMs !== undefined && diagnostics.firstContentMs === undefined;
    const error = signal?.aborted ? new ModelError(signal.reason === "task" ? "timeout_task" : "changed", status) :
      controller.signal.aborted ? new ModelError(`timeout_${timer === "task" && reasoning ? "reasoning_task" : timer}`, status) :
        caught instanceof ModelError ? caught : new ModelError("network_error", status);
    report("failed", { ...summary(undefined, timer), reason: error.code, status: error.status ?? status, retryAfter: error.retryAfter });
    throw error;
  } finally {
    clearTimeout(phaseTimer);
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
  }
}

function rejectsStreaming(data) {
  const error = data?.error ?? data?.base_resp;
  const detail = `${error?.code ?? ""} ${error?.param ?? ""} ${error?.message ?? error?.status_msg ?? ""}`;
  return /stream/i.test(detail) && /not support|unsupported|unknown|unrecognized|not allowed|must be false|不支[持援]/i.test(detail);
}
