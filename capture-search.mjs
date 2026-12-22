const limit = 30;
const tidy = text => text.replace(/\s+/gu, " ").trim();

export function createCaptureSearch({ input, summary, results, onSource }) {
  const rows = new Map();
  let timer;

  function render() {
    timer = undefined;
    const query = tidy(input.value);
    results.replaceChildren();
    results.hidden = true;
    if (!query) {
      summary.textContent = "";
      return;
    }
    if (!rows.size) {
      summary.textContent = "还没有可搜索的原文。请先采集对话。";
      return;
    }
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
    let count = 0;
    const fragment = document.createDocumentFragment();
    for (const row of rows.values()) {
      const match = pattern.exec(row.searchText ??= tidy(row.text));
      if (!match || ++count > limit) continue;
      const { searchText, role, id, anchor } = row;
      const start = Math.max(0, match.index - 32);
      const end = Math.min(searchText.length, match.index + match[0].length + 48);
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.disabled = !id.startsWith("message:");
      const label = document.createElement("span");
      label.className = "search-role";
      label.textContent = role === "user" ? "用户" : "AI";
      const mark = document.createElement("mark");
      mark.textContent = match[0];
      button.append(label, start ? "…" : "", searchText.slice(start, match.index), mark,
        searchText.slice(match.index + match[0].length, end), end < searchText.length ? "…" : "");
      button.addEventListener("click", () => onSource({ id, role, anchor, quote: match[0], exact: true }));
      item.append(button);
      fragment.append(item);
    }
    results.append(fragment);
    results.hidden = count === 0;
    summary.textContent = count > limit ? `找到 ${count} 条消息，显示前 ${limit} 条` :
      count ? `找到 ${count} 条消息` : "已采集的对话中没有匹配内容。";
  }

  function schedule() {
    if (!input.value || timer !== undefined) return;
    timer = setTimeout(render, 100);
  }

  function append(messages) {
    for (const { id, role, text, anchor } of messages) {
      if (id && text && ["user", "assistant"].includes(role)) rows.set(id, { id, role, text, anchor });
    }
    schedule();
  }

  input.addEventListener("input", () => {
    clearTimeout(timer);
    render();
  });
  return {
    get hasMessages() { return rows.size > 0; },
    append,
    replace(messages) {
      rows.clear();
      append(messages);
    },
    reset() {
      rows.clear();
      input.value = "";
      clearTimeout(timer);
      render();
    },
  };
}
