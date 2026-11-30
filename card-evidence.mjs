const fields = ["title", "detail", "retained", "discarded"];
const key = text => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "").replace(/[。.!！?？；;，,、…]+$/u, "");

function matches(ref, field, text) {
  if (ref.field !== field || !text || !ref.label) return false;
  return field === "detail" ? text.includes(ref.label) : key(text) === key(ref.label);
}

export function evidenceFor(card, field, text) {
  return (card.evidence ?? []).filter(ref => matches(ref, field, text));
}

export function mergeEvidence(card, ...versions) {
  const values = { title: [card.title], detail: [card.detail], retained: card.retained, discarded: card.discarded.map(item => item.idea) };
  const all = versions.flatMap(version => version?.evidence ?? []);
  const evidence = [];
  const seen = new Set();
  for (const field of fields) for (const text of values[field]) {
    let count = 0;
    for (const ref of all) {
      if (!matches(ref, field, text)) continue;
      const id = JSON.stringify([field, text, ref.id, ref.quote]);
      if (seen.has(id)) continue;
      seen.add(id);
      evidence.push(ref);
      if (++count === 3) break;
    }
  }
  if (evidence.length) card.evidence = evidence;
  else delete card.evidence;
  return card;
}
