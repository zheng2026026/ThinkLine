import { ModelError } from "./ai-provider.mjs";
import { estimatePrompt, estimateTokens } from "./ai-config.mjs";
import { analysisInstructions, incrementalInstructions, chunkInstructions, sharedTopicInstructions } from "./analysis-prompt.mjs";

const maxBytes = 400000;
const maxChunks = 32;
const encoder = new TextEncoder();
const alias = index => `m${index + 1}`;
const json = content => ({ role: "user", content: JSON.stringify(content) });
const sequence = (start, end) => Array.from({ length: end - start }, (_, i) => start + i);
const sourceIndex = id => Number(/^m([1-9]\d*)$/.exec(id)?.[1]) - 1;

function unicodeBoundary(text, offset) {
  const code = text.charCodeAt(offset);
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset;
}

function naturalBoundary(text, start, end) {
  if (end === text.length) return end;
  const floor = Math.max(start + Math.ceil((end - start) * 0.8), end - 1000);
  for (const separator of ["\n\n", "\n", " "]) {
    const index = text.lastIndexOf(separator, end - separator.length);
    if (index >= floor) return index + separator.length;
  }
  return end;
}

function turnStart(messages, index) {
  while (index > 0 && messages[index]?.role !== "user") index--;
  return index;
}

function matchedPrefix(current, previous) {
  let count = 0;
  while (count < current.length && current[count] === previous[count]) count++;
  return count;
}

function affectedBoundary(messages, cards, firstChanged) {
  if (firstChanged === 0 || firstChanged >= messages.length) return 0;
  let start = turnStart(messages, firstChanged);
  if (start > 0) start = turnStart(messages, start - 1);
  for (;;) {
    const touching = cards.filter(card => card.sourceRefs?.some(ref => ref.index >= start));
    const first = touching.reduce((min, card) => Math.min(min, card.sourceRefs[0].index), start);
    if (first >= start) return start;
    start = turnStart(messages, first);
  }
}

function relevantCards(cards, additions) {
  const query = additions.map(item => item.text.slice(0, 800)).join(" ").normalize("NFKC").toLowerCase();
  const words = text => text.normalize("NFKC").toLowerCase().match(/[a-z][a-z0-9_-]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  const scored = cards.map((card, index) => {
    const keywords = words([card.category, card.title, ...card.retained].join(" ")).flatMap(word =>
      /^[\p{Script=Han}]+$/u.test(word) ? Array.from({ length: Math.min(word.length - 1, 14) }, (_, i) => word.slice(i, i + 2)) : [word]);
    const score = [...new Set(keywords)].filter(word => query.includes(word)).length;
    return { card, index, score };
  });
  return [...new Set([...scored.slice(-2), ...scored.filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index).slice(0, 4)])].map(item => item.card);
}

function summary(card) {
  return { id: card.id, topicId: card.topicId, title: card.title, summary: card.detail.slice(-105),
    retained: card.retained.slice(-4), discarded: card.discarded.slice(-3).map(({ idea, reason }) => ({ idea, reason: reason.slice(0, 36) })),
    sourceRefs: (card.sourceRefs ?? []).slice(0, 3).map(ref => alias(ref.index)) };
}

export function reusableAnalysis(cache, profile) {
  if (!cache || cache.profile === profile) return cache;
  return { document: { topics: cache.document?.topics } };
}

export function sharedChunkRequest(job, topics, inputBudget = 12000) {
  const scope = job.prompt[2] ? JSON.parse(job.prompt[2].content) : {};
  const base = [{ ...job.prompt[0], content: job.prompt[0].content + sharedTopicInstructions }, ...job.prompt.slice(1, 2)];
  const withTopics = sentTopics => {
    const prompt = [...base, json({ ...scope, previousAnalysis: { topics: sentTopics } })];
    return { ...job, prompt, estimated: estimatePrompt(prompt), bytes: encoder.encode(JSON.stringify(prompt)).length, sentTopics };
  };
  const fits = value => value.estimated <= inputBudget && value.bytes <= maxBytes;
  const detailed = withTopics(topics.map(({ id, name, scope }) => ({ id, name, scope })));
  if (fits(detailed)) return detailed;
  const names = topics.map(({ id, name }) => ({ id, name }));
  const compact = withTopics(names);
  if (fits(compact)) return compact;
  const empty = withTopics([]);
  if (!fits(empty)) return { ...job, sentTopics: scope.previousAnalysis?.topics ?? [] };
  let best = empty;
  let low = 1;
  for (let high = names.length - 1; low <= high;) {
    const count = Math.floor((low + high) / 2);
    const candidate = withTopics(names.slice(0, count));
    if (fits(candidate)) { best = candidate; low = count + 1; }
    else high = count - 1;
  }
  return best;
}

export function analysisPlan(messages, currentHashes, previous, { inputBudget = 12000 } = {}) {
  const length = messages.length;
  const cachedHashes = previous?.messageHashes;
  const hasHistory = Boolean(previous?.document && cachedHashes?.length);
  const prefix = hasHistory ? matchedPrefix(currentHashes, cachedHashes) : 0;
  const oldCards = hasHistory ? previous.document.cards : [];
  const oldTopics = previous?.document?.topics ?? [];
  const topics = (oldTopics ?? []).map(({ id, name }) => ({ id, name }));
  const rows = messages.map(({ role, text, replyStatus, gapBefore }, index) => ({ id: alias(index), role, text,
    ...(replyStatus ? { replyStatus } : {}), ...(gapBefore ? { gapBefore: true } : {}) }));
  const rowCosts = rows.map(row => estimateTokens(JSON.stringify(row)) + 1);
  const tokenSum = [0];
  for (const cost of rowCosts) tokenSum.push(tokenSum.at(-1) + cost);

  function request(indices, instructions, context, outputTokens, fragment) {
    const prompt = [{ role: "system", content: instructions }, json(indices.map(index =>
      index === fragment?.index ? { ...rows[index], text: fragment.text } : rows[index]))];
    if (context) prompt.push(json(context));
    const estimated = estimatePrompt(prompt);
    return { prompt, indices, estimated, maxOutputTokens: outputTokens, bytes: encoder.encode(JSON.stringify(prompt)).length };
  }
  const fits = job => job.estimated <= inputBudget && job.bytes <= maxBytes;

  if (hasHistory && prefix === length && length === cachedHashes.length) return { route: "cached", document: previous.document };
  const appended = hasHistory && prefix === cachedHashes.length && length > prefix;
  if (appended) {
    const related = relevantCards(oldCards, messages.slice(prefix));
    const allowedCards = new Set(related.map(card => card.id));
    const candidateIndices = new Set(related.flatMap(card => (card.sourceRefs ?? []).slice(0, 3).map(ref => ref.index)));
    const added = sequence(prefix, length);
    let start = prefix;
    for (let i = 0; i < 2 && start > 0; i++) {
      const next = turnStart(messages, start - 1);
      if (prefix - next > Math.min(6, Math.floor(prefix / 2)) || tokenSum[prefix] - tokenSum[next] > 1800) break;
      start = next;
    }
    const previousAnalysis = { topics, cards: related.map(summary) };
    function incremental(extra = []) {
      const additions = [...new Set(extra.map(sourceIndex))].filter(i => candidateIndices.has(i) && i < start).slice(0, 2);
      const draft = request([...additions, ...sequence(start, length)].sort((a, b) => a - b), incrementalInstructions,
        { newMessages: added.map(alias), previousAnalysis, contextSupplemented: extra.length > 0 }, 2200);
      return fits(draft) ? draft : undefined;
    }
    const job = incremental();
    if (job) return { route: "incremental", job, prefix, previous: previous.document, allowedCards, incremental };
  }

  // A verified unchanged prefix does not need to be sent again when the new
  // suffix exceeds a single incremental request's budget.
  const start = appended ? prefix : hasHistory ? affectedBoundary(messages, oldCards, prefix) : 0;
  const before = start ? oldCards.filter(card => card.sourceRefs?.length && card.sourceRefs.every(ref => ref.index < start)) : [];
  const prior = hasHistory || topics.length ? { ...previous.document, cards: before } : undefined;
  const context = topics.length ? { previousAnalysis: { topics } } : undefined;
  function withTopics(indices, instructions, scope, outputTokens) {
    if (!context) return request(indices, instructions, scope, outputTokens);
    const preferred = request(indices, instructions, { ...scope, ...context }, outputTokens);
    return fits(preferred) ? preferred : request(indices, instructions, scope, outputTokens);
  }
  const single = withTopics(sequence(start, length), analysisInstructions, undefined,
    Math.min(8192, Math.max(1500, (length - start) * 75)));
  if (fits(single)) return { route: start ? "repair" : "single", job: single, previous: prior, prefix: start };

  const boundaries = [start, ...messages.flatMap((item, i) => i > start && item.role === "user" ? [i] : []), length];
  const chunks = [];
  const instructions = analysisInstructions + chunkInstructions;
  const available = Math.max(1, inputBudget - estimateTokens(instructions) - 180);
  const fragmentInstructions = instructions +
    "\nsourceFragment 指明本段负责的消息和片段序号。同一 m 编号的不同片段属于同一条原消息。保留可能连续的任务，仅引用本段可见的正文，不把片段边界当成新轮次。";
  const fitsFragment = job => fits(job) &&
    job.estimated <= inputBudget - Math.min(250, Math.floor(inputBudget * 0.06)) && job.bytes <= maxBytes - 1000;

  function appendChunk(job, ownedStart) {
    if (chunks.length >= maxChunks) throw new ModelError("chunk_count_limit");
    chunks.push({ ...job, ownedStart });
  }

  function splitOversizedTurn(from, to) {
    const question = rows[from].role === "user" && rowCosts[from] <= Math.min(900, inputBudget / 14) ? from : undefined;
    for (let index = from; index < to; index++) {
      const text = rows[index].text;
      let offset = 0;
      let part = 1;
      const context = question !== undefined && index !== question ? [question, index] : [index];
      const make = (end, indices) => {
        const fragment = { index, text: text.slice(offset, end) };
        const job = request(indices, fragmentInstructions, {
          ownedMessages: [alias(index), alias(index)],
          sourceFragment: { message: alias(index), part, continues: end < text.length },
        }, 1800, fragment);
        return { ...job, fragment };
      };
      do {
        if (chunks.length >= maxChunks) throw new ModelError("chunk_count_limit");
        // Bound temporary requests even when the source is a multi-megabyte message.
        const ceiling = unicodeBoundary(text, Math.min(text.length, offset + Math.min(maxBytes, inputBudget * 4 + 1000)));
        let end = ceiling;
        let job = make(end, context);
        if (!fitsFragment(job)) {
          function bestEnd(indices) {
            let best = offset;
            let low = offset + 1;
            let high = ceiling;
            while (low <= high) {
              const mid = Math.floor((low + high) / 2);
              const boundary = unicodeBoundary(text, mid);
              if (fitsFragment(make(boundary, indices))) { best = boundary; low = mid + 1; }
              else high = mid - 1;
            }
            return best;
          }
          let indices = context;
          let best = bestEnd(indices);
          if (best <= offset && context.length > 1) { indices = [index]; best = bestEnd(indices); }
          if (best <= offset) throw new ModelError("chunk_limit");
          end = naturalBoundary(text, offset, best);
          job = make(end, indices);
          if (!fitsFragment(job)) { end = best; job = make(end, indices); }
        }
        appendChunk(job, index);
        offset = end;
        part++;
      } while (offset < text.length);
    }
  }

  for (let i = 0; i < boundaries.length - 1;) {
    let left = i;
    if (i > 0 && tokenSum[boundaries[i]] - tokenSum[boundaries[i - 1]] <= available / 2 &&
        tokenSum[boundaries[i + 1]] - tokenSum[boundaries[i - 1]] <= available) left--;
    let right = i + 1;
    const offset = boundaries[left];
    while (right + 1 < boundaries.length && tokenSum[boundaries[right + 1]] - tokenSum[offset] <= available) right++;
    const make = () => withTopics(sequence(boundaries[left], boundaries[right]), instructions,
      { ownedMessages: [alias(boundaries[i]), alias(boundaries[right] - 1)] },
      Math.min(6200, Math.max(1500, (boundaries[right] - boundaries[i]) * 95)));
    let job = make();
    while (!fits(job) && right > i + 1) { right--; job = make(); }
    if (!fits(job) && left < i) { left = i; job = make(); }
    if (!fits(job)) splitOversizedTurn(boundaries[i], boundaries[right]);
    else appendChunk(job, boundaries[i]);
    i = right;
  }
  return { route: "chunks", chunks, previous: prior, prefix: start, inputBudget };
}
