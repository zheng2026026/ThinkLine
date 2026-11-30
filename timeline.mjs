import { categoryKey } from "./cards.mjs";
import { evidenceFor } from "./card-evidence.mjs";
import { themeColors } from "./topics.mjs";

export const transitionText = value => typeof value === "string" ? value.trim() : "";

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function icon(name) {
  const img = node("img");
  img.src = `icons/${name}.svg`;
  img.width = 16;
  img.height = 16;
  img.alt = "";
  return img;
}

function sourceButton(text, className, locate) {
  const button = node("button", className, text);
  button.type = "button";
  button.setAttribute("aria-label", `定位原文：${text}`);
  button.addEventListener("click", locate);
  return button;
}

function chips(values, state, locate) {
  const list = node("ul", `chips chips-${state}`);
  list.setAttribute("aria-label", state === "retained" ? "保留与继承" : "舍弃");
  for (const value of values) {
    const key = state === "retained" ? value : value.idea;
    const text = state === "retained" ? value : `${value.idea}（${value.reason}）`;
    const item = node("li", "chip");
    const dot = node("span", `light light-${state}`);
    const label = node("span", "chip-text", text);
    if (locate) {
      const button = sourceButton(text, "text-source chip-source", () => locate(state, key));
      button.replaceChildren(dot, label);
      item.append(button);
    } else item.append(dot, label);
    list.append(item);
  }
  return list;
}

function cardItem(card, index, { label, color, accent, dot }, { onSource, exportMode }) {
  const item = node("li", "timeline-item");
  const key = categoryKey(card.category);
  item.dataset.category = key;
  const article = node("article", "card");
  article.dataset.cardId = card.id;
  article.style.setProperty("--category-color", color);
  article.style.setProperty("--category-accent", accent);
  const navigableSources = card.sourceRefs?.filter(source => source.id?.startsWith("message:")) ?? [];
  const hasDetail = Boolean(card.detail?.trim());
  const showSources = Boolean(!exportMode && onSource && navigableSources.length);
  const heading = node("div", "card-heading");
  const toggle = node("button", "expand");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  const plus = icon("expand");
  const minus = node("span", "minus", "−");
  minus.hidden = true;
  minus.setAttribute("aria-hidden", "true");
  toggle.append(plus, minus);
  heading.append(node("span", "card-meta", `${String(index + 1).padStart(2, "0")} / ${label}`));
  if (!exportMode && (hasDetail || showSources)) heading.append(toggle);
  const title = node("h2", "card-title");
  const locate = onSource && (navigableSources.length || card.evidence?.length) ? (field, text) => {
    const [source, ...additional] = evidenceFor(card, field, text);
    onSource(source ?? navigableSources[0], { color: dot, additional });
  } : undefined;
  if (locate) {
    title.append(sourceButton(card.title, "card-source", () => locate("title", card.title)));
    article.classList.add("card-linked");
    article.addEventListener("click", event => {
      if (event.target.closest("button, a, input, textarea, select") || window.getSelection()?.type === "Range") return;
      locate("title", card.title);
    });
  } else title.textContent = card.title;
  article.append(heading, title);
  if (card.retained.length) article.append(chips(card.retained, "retained", locate));
  if (card.discarded.length) article.append(chips(card.discarded, "discarded", locate));
  if (!hasDetail && !showSources) {
    item.append(article);
    return item;
  }
  const detail = node("section", hasDetail ? "card-detail" : undefined);
  detail.id = `card-detail-${index}`;
  detail.hidden = !exportMode;
  if (hasDetail) {
    const detailHeading = node("h3", undefined, "思考依据");
    const detailText = node("p", undefined, card.detail);
    if (locate) {
      const jump = () => locate("detail", card.detail);
      detailHeading.replaceChildren(sourceButton("思考依据", "text-source", jump));
      detailText.replaceChildren(sourceButton(card.detail, "text-source", jump));
    }
    detail.append(detailHeading, detailText);
  }
  if (showSources) {
    const sources = node("ul", "card-sources");
    for (const source of navigableSources) {
      const row = node("li");
      const button = node("button", "source-reference", `第 ${source.index + 1} 条 · ${source.quote}`);
      button.type = "button";
      button.addEventListener("click", () => onSource(source, { color: dot }));
      row.append(button);
      sources.append(row);
    }
    detail.append(sources);
  }
  toggle.setAttribute("aria-controls", detail.id);
  const labelToggle = action => toggle.setAttribute("aria-label", `${action}${hasDetail ? "思考依据" : "原文来源"}：${card.title}`);
  labelToggle("展开");
  toggle.addEventListener("click", () => {
    const open = detail.hidden;
    detail.hidden = !open;
    plus.hidden = open;
    minus.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    labelToggle(open ? "折叠" : "展开");
  });
  article.append(detail);
  item.append(article);
  return item;
}

export function createTimeline(filterBar, list, legend, options = {}) {
  let selected = "";
  let cards = [];
  const colors = new Map();
  const slots = new Set();

  function filter() {
    for (const button of filterBar.children) {
      button.setAttribute("aria-pressed", String(button.dataset.category === selected));
    }
    for (const item of list.children) {
      item.hidden = Boolean(selected && item.dataset.category !== selected);
      // A transition belongs to two originally adjacent cards. Filtering
      // must never make a connection between cards that were separated.
      const transition = item.querySelector(".transition");
      if (transition) transition.hidden = Boolean(selected && transition.dataset.nextCategory !== selected);
    }
  }

  filterBar.addEventListener("click", event => {
    const button = event.target.closest("button[data-category]");
    if (!button || !filterBar.contains(button)) return;
    selected = button.dataset.category;
    filter();
  });

  function addCategory(key, label, color, dot) {
    const button = node("button", "category-filter");
    button.type = "button";
    button.dataset.category = key;
    button.setAttribute("aria-pressed", String(selected === key));
    if (key) {
      button.style.setProperty("--category-color", color);
      button.style.setProperty("--category-dot-color", dot);
      button.append(node("span", "category-dot"));
    }
    button.append(node("span", undefined, label));
    filterBar.append(button);
  }

  function append(card) {
    const key = categoryKey(card.category);
    if (!colors.has(key)) {
      let slot = Number.isSafeInteger(card.topicSlot) && card.topicSlot >= 0 ? card.topicSlot : colors.size;
      while (slots.has(slot)) slot++;
      slots.add(slot);
      const theme = { ...themeColors(slot), label: card.category };
      colors.set(key, theme);
      addCategory(key, theme.label, theme.color, theme.dot);
    }
    const previous = cards.at(-1);
    const text = transitionText(previous?.transitionToNext);
    if (text) {
      const transition = node("p", "transition");
      transition.dataset.nextCategory = key;
      transition.hidden = Boolean(selected && selected !== key);
      transition.append(icon("transition"), node("span", undefined, text));
      list.lastElementChild.append(transition);
    }
    const item = cardItem(card, cards.length, colors.get(key), options);
    item.hidden = Boolean(selected && selected !== key);
    list.append(item);
    cards.push(card);
    filterBar.hidden = false;
    if (legend) legend.hidden = false;
  }

  function render(timeline = { cards: [] }, reset = false, keepExpanded = false) {
    const expanded = new Set(keepExpanded ? [...list.querySelectorAll('.expand[aria-expanded="true"]')].map(button =>
      button.closest(".card").dataset.cardId) : []);
    const categories = new Set(timeline.cards.map(card => categoryKey(card.category)));
    if (reset || !categories.has(selected)) selected = "";
    cards = [];
    colors.clear();
    slots.clear();
    filterBar.replaceChildren();
    addCategory("", "全部");
    list.replaceChildren();
    filterBar.hidden = true;
    if (legend) legend.hidden = true;
    for (const card of timeline.cards) {
      append(card);
      if (expanded.has(card.id)) list.lastElementChild.querySelector(".expand")?.click();
    }
    filter();
  }

  render();
  return {
    render,
    append,
    get hasCards() { return cards.length > 0; },
    // This is the complete chronological data model. Category filters only
    // change DOM visibility and must never narrow exports.
    get document() { return { cards: [...cards] }; },
  };
}
