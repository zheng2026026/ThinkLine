import { categoryKey } from "./cards.mjs";

const CATEGORY_PALETTE = ["#E7F2FB", "#EFE9F8", "#F9F0E8", "#E8F5E4", "#F9F5E2"];
const CATEGORY_DOTS = ["#8AC5F5", "#C6ADF2", "#FFBF96", "#A5DA99", "#F9DB80"];
const CATEGORY_ACCENTS = ["#245C83", "#65458C", "#8A5028", "#356D3F", "#79651D"];

export function themeColors(slot) {
  if (slot < CATEGORY_PALETTE.length) {
    return { color: CATEGORY_PALETTE[slot], dot: CATEGORY_DOTS[slot], accent: CATEGORY_ACCENTS[slot] };
  }
  // Continue with evenly spaced hues without cycling the original five themes.
  const extra = slot - CATEGORY_PALETTE.length;
  const hue = (190 + extra * 137.507764) % 360;
  const shade = Math.floor(extra / 12) % 3;
  return { color: `hsl(${hue} 54% ${93 - shade * 2}%)`, dot: `hsl(${hue} 66% ${69 - shade * 4}%)`,
    accent: `hsl(${hue} 51% 30%)` };
}

export function createTopicPool(saved) {
  const byId = new Map();
  const byName = new Map();
  let nextSlot = 0;

  function remember(id, name, slot, scope) {
    const topic = { id, name, slot, scope: scope || name, color: themeColors(slot).color };
    byId.set(id, topic);
    byName.set(categoryKey(name), topic);
    nextSlot = Math.max(nextSlot, slot + 1);
    return topic;
  }

  for (const topic of Array.isArray(saved) ? saved : []) {
    if (Number.isSafeInteger(topic?.slot) && topic.slot >= 0 && topic.id === `topic-${topic.slot + 1}` &&
        typeof topic.name === "string" && topic.name.trim() && !byId.has(topic.id) && !byName.has(categoryKey(topic.name))) {
      const scope = typeof topic.scope === "string" ? topic.scope.trim() : "";
      remember(topic.id, topic.name, topic.slot, scope);
    }
  }

  return {
    get: id => byId.get(id),
    find: name => byName.get(categoryKey(name)),
    add: (name, scope) => remember(`topic-${nextSlot + 1}`, name, nextSlot, scope),
    list: () => [...byId.values()],
  };
}
