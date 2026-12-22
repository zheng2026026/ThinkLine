import { ModelError, requestCompletion } from "./ai-provider.mjs";
import { cardStream, categoryKey, localSourceAnchor } from "./cards.mjs";
import { createSemanticTimeline, hasLaterUserEvidence, mergeCardIdeas } from "./semantic-timeline.mjs";
import { operationStream } from "./operations.mjs";
import { validationError } from "./structured-output.mjs";
import { mergeEvidence } from "./card-evidence.mjs";
import { sharedChunkRequest } from "./analysis-plan.mjs";
import { createTopicPool } from "./topics.mjs";

const retryable = new Set(["network_error", "timeout_headers", "timeout_first_token", "timeout_idle",
  "timeout_reasoning_idle", "timeout_buffered_idle", "stream_interrupted", "buffered_interrupted", "provider_error", "rate_limit"]);
const sameTitle = (a, b) => categoryKey(a).replace(/[？?。！!，,]/gu, "") === categoryKey(b).replace(/[？?。！!，,]/gu, "");
const timedOut = signal => new ModelError(signal.reason === "task" ? "timeout_task" : "changed");

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(timedOut(signal));
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    function cancel() { clearTimeout(timer); reject(timedOut(signal)); }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function withStream(config, job, { signal, request, report, parser, guard }) {
  let streamed = false;
  let transport;
  const options = { signal, stream: true, maxOutputTokens: job.maxOutputTokens, onProgress: event => {
    if (event.phase === "complete" || event.phase === "failed") transport = event;
    report(event);
  }, onDelta: chunk => {
    streamed = true;
    parser.push(chunk);
  } };
  let text;
  try {
    await guard();
    try {
      text = await request(config, job.prompt, options);
    } catch (error) {
      if (error.code !== "stream_unsupported" || signal.aborted || streamed) throw error;
      report({ phase: "fallback", status: error.status });
      await guard();
      transport = undefined;
      text = await request(config, job.prompt, { ...options, stream: false });
    }
  } catch (error) {
    const failure = error instanceof ModelError ? error : new ModelError("provider_error");
    failure.diagnostic = { ...parser.interrupt({ ...transport, reason: failure.code }), ...failure.diagnostic };
    throw failure;
  }
  if (!streamed) parser.push(text);
  try { return parser.finish(transport); }
  catch (error) {
    if (error instanceof ModelError) error.status ??= transport?.status;
    throw error;
  }
}

function reconcile(groups, jobs) {
  const cards = [];
  const matched = new Map();
  const links = new Map();
  const boundaryLinks = new Map();
  for (const [index, group] of groups.entries()) {
    const boundary = cards.length;
    for (const card of group) {
      const before = cards.slice(Math.max(0, boundary - 3), boundary).find(old =>
        sameTitle(old.title, card.title) && old.sourceRefs?.some(previous => card.sourceRefs?.some(ref => previous.id === ref.id)));
      if (before) {
        const laterDecision = categoryKey(before.category) === categoryKey(card.category) &&
          hasLaterUserEvidence(before, card, jobs[index].ownedStart);
        const consistent = laterDecision ||
          (!card.retained.some(idea => before.discarded.some(item => sameTitle(idea, item.idea))) &&
            !card.discarded.some(item => before.retained.some(idea => sameTitle(idea, item.idea))));
        Object.assign(before, mergeCardIdeas(before, card, laterDecision));
        before.sourceRefs = [...before.sourceRefs, ...card.sourceRefs];
        if (consistent && !before.detail.includes(card.detail)) before.detail += ` ${card.detail}`;
        matched.set(card, { card: before, consistent });
        mergeEvidence(before, card, before);
      } else {
        const copy = { ...card };
        cards.push(copy);
        matched.set(card, { card: copy, consistent: true });
      }
    }
    for (let i = 0; i + 1 < group.length; i++) {
      const from = matched.get(group[i]);
      const to = matched.get(group[i + 1]).card;
      const text = group[i].transitionToNext;
      if (!from.consistent || from.card === to || typeof text !== "string") continue;
      if (!links.has(from.card)) links.set(from.card, new Map());
      links.get(from.card).set(to, text);
    }
    const tail = group.at(-1);
    const from = matched.get(tail);
    if (from?.consistent && tail.transitionToNext) {
      boundaryLinks.set(from.card, { text: tail.transitionToNext, seen: jobs[index].indices });
    }
  }
  cards.sort((a, b) => a.sourceRefs[0].index - b.sourceRefs[0].index);
  return cards.map((card, i) => {
    const next = cards[i + 1];
    const boundary = boundaryLinks.get(card);
    const seenNext = boundary && next && boundary.seen.includes(next.sourceRefs[0].index);
    return { ...card, transitionToNext: links.get(card)?.get(next) ?? (seenNext ? boundary.text : "") };
  });
}

function recoveryJob(job, failure) {
  const diagnostic = failure?.diagnostic;
  const correction = diagnostic?.field && diagnostic?.rule ?
    `\n上次记录校验失败（${diagnostic.field}: ${diagnostic.rule}）。按原协议修正失败记录并正常结束。` : "";
  const omitEvidence = diagnostic?.truncated || failure?.reason === "output_limit" ? "\n本次续做省略可选 evidence，优先补全卡片和结束行。" : "";
  const instruction = "\n重做当前请求负责的完整范围，输出该范围的完整结果及结束行。";
  const prompt = [{ ...job.prompt[0], content: job.prompt[0].content + instruction + correction + omitEvidence }, ...job.prompt.slice(1)];
  return { ...job, prompt, bytes: new TextEncoder().encode(JSON.stringify(prompt)).length };
}

function mergeUpdate(old, card, change) {
  const sources = new Map([...old.sourceRefs, ...card.sourceRefs].map(ref => [ref.id, ref]));
  return mergeEvidence({ ...old, ...card, sourceRefs: [...sources.values()].sort((a, b) => a.index - b.index),
    ...mergeCardIdeas(old, card, hasLaterUserEvidence(old, card, change.newEvidenceStart)),
    detail: !old.detail || card.detail.includes(old.detail) ? card.detail :
      old.detail.includes(card.detail) ? old.detail : `${old.detail} ${card.detail}`,
    transitionToNext: card.transitionToNext ?? old.transitionToNext }, card, old);
}

export async function analyze(config, messages, plan, {
  signal: outerSignal, onProgress = () => {}, request = requestCompletion, checkpoints,
  retryUntil = 0, onThrottle = () => {},
} = {}) {
  if (plan.route === "cached") return plan.document;
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort("cancelled");
  if (outerSignal?.aborted) cancel();
  else outerSignal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(() => controller.abort("task"), 240000);
  const started = performance.now();
  const sendProgress = metric => onProgress({ route: plan.route, ...metric });
  const labels = plan.route === "chunks" ? plan.chunks.map((_, i) => `segment-${i + 1}`) : [plan.route];
  let requestCount = 0;
  let validationWarnings = 0;
  let firstCard = true;
  let waitUntil = retryUntil;
  let journal = {};
  let writes = Promise.resolve();

  function semanticTimeline() {
    const topics = plan.route === "chunks" ? labels.map(label => journal[label]?.topics).filter(Boolean).at(-1) : undefined;
    const previous = topics ? { ...plan.previous, topics } : plan.previous;
    return createSemanticTimeline(messages, previous, { appendOnly: Boolean(plan.prefix),
      preserveUnanchored: plan.route === "incremental" });
  }

  function finalDocument() {
    const semantic = semanticTimeline();
    if (plan.route === "chunks") {
      const groups = labels.map(label => (journal[label]?.records ?? []).map(({ card }) => card));
      for (const card of reconcile(groups, plan.chunks)) semantic.append(card);
    } else {
      for (const label of labels) for (const { card, change } of journal[label]?.records ?? []) semantic.append(card, change);
    }
    return semantic.finish();
  }

  function save(document = finalDocument()) {
    if (!checkpoints) return;
    const snapshot = structuredClone({ segments: journal, document });
    writes = writes.then(() => checkpoints.save(snapshot)).catch(() => {
      sendProgress({ phase: "checkpoint-failed" });
    });
  }

  function publish() {
    const document = finalDocument();
    save(document);
    if (!document.cards.length) return;
    sendProgress({ phase: "draft", document, elapsed: Math.round(performance.now() - started), first: firstCard });
    firstCard = false;
  }

  async function run(job, label, { segment = 1, operations = false, topicPool } = {}) {
    const entry = journal[label] ??= { records: [], complete: false };
    if (entry.complete) return entry.control;
    // A failed segment is replayed as a whole. Keep its prior draft until a
    // complete replacement has passed validation; other segments stay cached.
    const replacing = Boolean(entry.failure || entry.records.length);
    const records = replacing ? [] : entry.records;
    const allowed = new Set(job.indices);
    const topicNames = topicPool && new Map(job.sentTopics.map(({ id, name }) => [id, name]));
    const assignments = [];
    function append(card, change) {
      if (signal.aborted) return;
      if (Number.isSafeInteger(job.ownedStart) && !card.sourceRefs.some(ref => ref.index >= job.ownedStart)) return;
      if (topicPool) {
        const { topicId, topicScope, category, ...data } = card;
        const selected = topicNames.has(topicId) ? topicPool.get(topicId) : undefined;
        const exact = topicPool.find(category);
        const topic = selected || exact || topicPool.add(category, topicScope);
        assignments.push({ proposedId: topicId, topicId: topic.id, category: topic.name,
          mode: selected ? "id" : exact ? "name" : "new" });
        card = { ...data, category: topic.name, topicId: topic.id, topicSlot: topic.slot };
      }
      const latest = change?.cardId && records.find(previous => previous.change?.cardId === change.cardId);
      if (latest) {
        const merged = mergeUpdate(latest.card, card, change);
        if (JSON.stringify({ ...merged, id: latest.card.id }) === JSON.stringify(latest.card)) return;
        latest.card = merged;
      } else records.push({ card, change });
      if (!replacing) {
        if (topicPool) entry.topics = topicPool.list();
        publish();
      }
    }
    const warn = problem => {
      if (validationWarnings++ < 32) sendProgress({ phase: "validation-warning", segment, ...problem });
    };
    const sourceMessages = job.fragment ? messages.slice() : messages;
    if (job.fragment) {
      const { index, text } = job.fragment;
      sourceMessages[index] = { ...sourceMessages[index], segmentText: text };
    }
    const parser = operations ? operationStream(sourceMessages, job, plan, append, warn, {
      mayRequestContext: label === "incremental",
    }) :
      cardStream(append, sourceMessages, allowed, warn, topicNames);
    const payload = replacing ? recoveryJob(job, entry.failure) : job;
    try {
      const parsed = await withStream(config, payload, { signal, request, parser,
        guard: async () => {
          if (signal.aborted) throw timedOut(signal);
          if (waitUntil > Date.now()) throw new ModelError("rate_limit", 429, waitUntil - Date.now());
        },
        report: metric => {
          if (metric.phase === "sent") {
            requestCount++;
            if (topicPool) sendProgress({ phase: "topics-sent", segment, topics: job.sentTopics });
          }
          sendProgress({ ...metric, request: label, segment, sentMessages: job.indices.length, inputBytes: payload.bytes });
        },
      });
      const diagnostic = parsed.diagnostic ?? parsed;
      if (replacing && !records.length && (entry.records.length || diagnostic.validatedCards) && parsed.control?.type !== "context") {
        const error = validationError("output_incomplete", "end", "resume_no_progress");
        error.diagnostic = { ...diagnostic, ...error.diagnostic, unresolvedGap: true };
        throw error;
      }
      entry.records = records;
      entry.complete = true;
      entry.control = parsed.control;
      if (topicPool) {
        entry.topics = topicPool.list();
        sendProgress({ phase: "topics-confirmed", segment, assignments, topics: entry.topics });
      }
      delete entry.failure;
      sendProgress({ phase: "validation-complete", segment, ...diagnostic, savedCards: entry.records.length });
      if (replacing && records.length) publish();
      else save();
      return entry.control;
    } catch (error) {
      error.diagnostic = { ...error.diagnostic, segment, savedCards: entry.records.length };
      entry.failure = { reason: error.code, status: error.status, diagnostic: error.diagnostic };
      save();
      if (error.code === "rate_limit" && error.retryAfter > 0) {
        const until = Date.now() + error.retryAfter;
        if (until > waitUntil) { waitUntil = until; await onThrottle(waitUntil); }
      }
      throw error;
    }
  }

  async function mapChunks() {
    let confirmed = createTopicPool(plan.previous?.topics).list();
    const done = () => labels.filter(label => journal[label]?.complete).length;
    sendProgress({ phase: "chunk-plan", chunks: plan.chunks.length, reusedChunks: done(), concurrency: 1 });
    if (Object.values(journal).some(entry => entry.records.length)) publish();
    for (const [index, planned] of plan.chunks.entries()) {
      if (signal.aborted) throw timedOut(signal);
      const label = labels[index];
      const segment = index + 1;
      if (!journal[label]?.complete) {
        const job = sharedChunkRequest(planned, confirmed, plan.inputBudget);
        let attempt = 0;
        for (;;) {
          try {
            await run(job, label, { segment, topicPool: createTopicPool(confirmed) });
            break;
          } catch (error) {
            const pause = Math.max(350, waitUntil - Date.now(), error.retryAfter ?? 0);
            if (attempt++ >= 1 || signal.aborted || !retryable.has(error.code) || pause > 5000) throw error;
            sendProgress({ phase: "chunk-retry", segment, reason: error.code, retryMs: pause });
            await delay(pause, signal);
          }
        }
        sendProgress({ phase: "chunk-progress", chunks: plan.chunks.length, done: done() });
      }
      confirmed = journal[label]?.topics ?? confirmed;
    }
    if (signal.aborted) throw timedOut(signal);
  }

  try {
    if (signal.aborted) throw timedOut(signal);
    const restored = await checkpoints?.load();
    journal = restored?.segments ?? {};
    if (plan.route === "chunks") await mapChunks();
    else {
      const incremental = plan.route === "incremental";
      if (journal["targeted-context"]) labels.push("targeted-context");
      if (Object.values(journal).some(entry => entry.records.length)) publish();
      const response = await run(plan.job, plan.route, { operations: incremental });
      if (response?.type === "context") {
        const supplemented = plan.incremental(response.ids);
        if (!supplemented || supplemented.indices.length <= plan.job.indices.length) {
          throw validationError("source_invalid", "ids", "unavailable_context");
        }
        if (!labels.includes("targeted-context")) labels.push("targeted-context");
        const second = await run(supplemented, "targeted-context", { segment: 2, operations: true });
        if (second?.type === "context") throw validationError("source_invalid", "ids", "repeated_context");
      }
    }
    await writes;
    await checkpoints?.clear?.();
    return finalDocument();
  } catch (error) {
    const pending = labels.flatMap((label, index) => !journal[label]?.complete ? [index + 1] : []);
    const savedCards = Object.values(journal).reduce((sum, entry) => sum + entry.records.length, 0);
    error.diagnostic = { ...error.diagnostic, pendingSegments: pending, totalSavedCards: savedCards };
    sendProgress({ phase: "analysis-failed", reason: error.code, status: error.status, diagnostic: error.diagnostic });
    throw error;
  } finally {
    await writes;
    clearTimeout(deadline);
    outerSignal?.removeEventListener("abort", cancel);
    sendProgress({ phase: "analysis-end", requests: requestCount, elapsed: Math.round(performance.now() - started) });
  }
}
