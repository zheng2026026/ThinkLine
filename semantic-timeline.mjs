import { categoryKey, localSourceAnchor } from "./cards.mjs";
import { mergeEvidence } from "./card-evidence.mjs";
import { createTopicPool } from "./topics.mjs";

const comparable = text => categoryKey(text).replace(/[。.!！?？；;，,、…]+$/u, "");
const exactText = text => text.replace(/\s+/gu, " ").trim();
const refs = card => card.sourceRefs || [];

function uniqueSources(...lists) {
  const byId = new Map();
  for (const source of lists.flat()) if (!byId.has(source.id)) byId.set(source.id, source);
  return [...byId.values()].sort((a, b) => a.index - b.index);
}

function uniqueIdeas(retained, discarded) {
  const names = new Map();
  for (const text of retained) if (!names.has(comparable(text))) names.set(comparable(text), text);
  const decisions = new Map();
  for (const { idea, reason } of discarded) {
    const key = comparable(idea);
    if (!decisions.has(key)) decisions.set(key, { idea, reasons: new Map() });
    const { reasons } = decisions.get(key);
    if (!reasons.has(comparable(reason))) reasons.set(comparable(reason), reason);
  }
  return {
    retained: [...names.values()],
    discarded: [...decisions.values()].map(({ idea, reasons }) => ({ idea, reason: [...reasons.values()].join("；") })),
  };
}

export function hasLaterUserEvidence(previous, current, ownedStart = 0) {
  const before = refs(previous);
  if (!before.length) return false;
  const latest = Math.max(...before.map(source => source.index));
  return refs(current).some(source => source.role === "user" && source.index > latest && source.index >= ownedStart);
}

export function mergeCardIdeas(previous, current, allowStateChange = hasLaterUserEvidence(previous, current)) {
  const keptBefore = new Set(previous.retained.map(comparable));
  const droppedBefore = new Set(previous.discarded.map(({ idea }) => comparable(idea)));
  const keptNow = new Set(current.retained.map(comparable));
  const droppedNow = new Set(current.discarded.map(({ idea }) => comparable(idea)));
  const retained = current.retained.filter(text => {
    const key = comparable(text);
    return !droppedNow.has(key) && (allowStateChange || !droppedBefore.has(key));
  });
  const discarded = current.discarded.filter(({ idea }) => {
    const key = comparable(idea);
    return !keptNow.has(key) && (allowStateChange || !keptBefore.has(key));
  });
  const renewed = new Set(retained.map(comparable));
  const superseded = new Set(discarded.map(({ idea }) => comparable(idea)));
  return uniqueIdeas(
    [...previous.retained.filter(item => !superseded.has(comparable(item))), ...retained],
    [...previous.discarded.filter(({ idea }) => !renewed.has(comparable(idea))), ...discarded],
  );
}

function overlap(a, b) {
  return a.id === b.id && (a.quote.includes(b.quote) || b.quote.includes(a.quote));
}

export function createSemanticTimeline(messages, previous, { appendOnly = false, preserveUnanchored = false } = {}) {
  const messageById = new Map(messages.map((item, index) => [item.id, { ...item, index }]));
  const topics = createTopicPool(previous?.topics);
  const knownTopics = new Map(topics.list().map(topic => [topic.id, topic]));

  const prior = [];
  for (const card of Array.isArray(previous?.cards) ? previous.cards : []) {
    if (typeof card?.id !== "string" || typeof card.category !== "string") continue;
    const topic = topics.get(card.topicId) || topics.find(card.category) || topics.add(card.category);
    const refresh = list => (Array.isArray(list) ? list : []).flatMap(ref => {
      const original = messageById.get(ref?.id);
      if (!original || original.role !== ref.role || typeof ref.quote !== "string") return [];
      const quote = ref.exact === true ? ref.quote : exactText(ref.quote);
      const text = ref.exact === true ? original.text : exactText(original.text);
      const { anchor: previousAnchor, ...reference } = ref;
      const currentAnchor = localSourceAnchor(original).anchor ?? previousAnchor;
      return quote && text.includes(quote) ? [{ ...reference, quote, index: original.index,
        ...localSourceAnchor({ ...original, anchor: currentAnchor }) }] : [];
    });
    const sourceRefs = uniqueSources(refresh(card.sourceRefs));
    prior.push(mergeEvidence({ ...card, category: topic.name, topicId: topic.id, topicSlot: topic.slot, sourceRefs },
      { evidence: refresh(card.evidence) }));
  }

  const reserved = new Set(prior.map(card => card.id));
  const updated = new Set();
  const cards = [];
  const newLinks = new Map();
  let nextCard = Number.isSafeInteger(previous?.nextCardId) && previous.nextCardId > 0 ? previous.nextCardId : 1;

  function previousCard(card) {
    const available = prior.filter(old => !updated.has(old.id) && old.sourceRefs.length);
    const explicit = available.find(old => old.id === card.id);
    if (explicit && (refs(card).some(ref => ref.id === explicit.sourceRefs[0].id) ||
        (!refs(card).length && comparable(explicit.title) === comparable(card.title)))) return explicit;
    const first = refs(card)[0];
    if (!first) return undefined;
    const anchored = available.filter(old => old.sourceRefs[0].id === first.id);
    if (anchored.length === 1) return anchored[0];
    const sameQuote = anchored.filter(old => overlap(old.sourceRefs[0], first));
    return sameQuote.length === 1 ? sameQuote[0] : undefined;
  }

  function append(card, change) {
    const old = change ? prior.find(card => card.id === change.cardId) : previousCard(card);
    const topic = topics.get(old?.topicId) || topics.find(card.category) ||
      knownTopics.get(card.topicId) || topics.add(card.category, card.topicScope);

    const sources = uniqueSources(refs(old || {}), refs(card));
    const duplicate = sources.length && cards.find(existing => existing.topicId === topic.id && refs(existing).length &&
      overlap(refs(existing)[0], sources[0]) && comparable(existing.title) === comparable(card.title));
    if (duplicate) {
      Object.assign(duplicate, mergeCardIdeas(duplicate, card), {
        sourceRefs: uniqueSources(duplicate.sourceRefs, sources),
        detail: duplicate.detail.includes(card.detail) ? duplicate.detail : card.detail.includes(duplicate.detail) ? card.detail :
          `${duplicate.detail} ${card.detail}`,
        transitionToNext: card.transitionToNext ?? duplicate.transitionToNext,
      });
      mergeEvidence(duplicate, card, duplicate);
      if (old) updated.add(old.id);
      return;
    }

    let id = old?.id;
    if (id) updated.add(id);
    else {
      do { id = `card-${nextCard++}`; } while (reserved.has(id));
      reserved.add(id);
    }
    const ideas = change && old ? mergeCardIdeas(old, card, hasLaterUserEvidence(old, card, change.newEvidenceStart)) :
      uniqueIdeas(card.retained, card.discarded);
    const detail = change && old && !card.detail.includes(old.detail) ?
      old.detail.includes(card.detail) ? old.detail : `${old.detail} ${card.detail}` : card.detail;
    const result = { ...card, ...ideas, detail, id, topicId: topic.id, topicSlot: topic.slot,
      category: topic.name, ...(sources.length ? { sourceRefs: sources } : {}) };
    cards.push(mergeEvidence(result, card, old));
    if (change?.fromPrevious && !old && prior.length) newLinks.set(id, { from: prior.at(-1).id, text: change.fromPrevious });
    return result;
  }

  function finish() {
    const expectedNext = new Map(cards.map((card, i) => [card.id, cards[i + 1]?.id]));
    const priorLinks = new Map(prior.map((card, i) => [card.id, { text: card.transitionToNext, next: prior[i + 1]?.id }]));
    let combined = [...cards];
    if (appendOnly) {
      for (const [i, old] of prior.entries()) {
        if ((!preserveUnanchored && !old.sourceRefs.length) || updated.has(old.id)) continue;
        if (cards.some(card => card.topicId === old.topicId && refs(card).some(ref => overlap(ref, old.sourceRefs[0])))) continue;
        expectedNext.set(old.id, prior[i + 1]?.id);
        combined.push(old);
      }
    }
    if (preserveUnanchored) {
      const byId = new Map(combined.map(card => [card.id, card]));
      const oldOrder = prior.flatMap(card => byId.has(card.id) ? [byId.get(card.id)] : []);
      const priorIds = new Set(prior.map(card => card.id));
      combined = [...oldOrder, ...cards.filter(card => !priorIds.has(card.id))];
    }
    // Keep the positions of cards without verified sources in the model's order.
    const chronological = combined.filter(card => refs(card).length).sort((a, b) => refs(a)[0].index - refs(b)[0].index);
    let next = 0;
    const ordered = combined.map(card => refs(card).length ? chronological[next++] : card);
    return {
      cards: ordered.map((card, i) => {
        const successor = ordered[i + 1]?.id;
        const newLink = newLinks.get(successor);
        if (newLink?.from === card.id) return { ...card, transitionToNext: newLink.text };
        if (card.transitionToNext === "" || (successor && successor === expectedNext.get(card.id) && card.transitionToNext)) return card;
        const oldLink = priorLinks.get(card.id);
        const transitionToNext = appendOnly && successor && successor === oldLink?.next ? oldLink.text : "";
        return { ...card, transitionToNext };
      }),
      categories: [...new Set(ordered.map(card => card.category))],
      topics: topics.list(),
      nextCardId: nextCard,
    };
  }

  return { append, finish };
}
