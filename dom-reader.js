(() => {
  if (globalThis.thinkLineDomReader) return;

  const userMarker = '[class~="group/user-message"], [data-user-message-bubble], [data-markdown-text-tone="user-message"], [data-testid^="user-message"]';
  const assistantMarker = '[data-virtualized-turn-content] .assistant-message, [data-chatgpt-selection-message-id], [data-markdown-text-style="assistant-message"], [data-testid^="assistant-message"]';
  const searchUnit = '[data-chatgpt-search-unit-key], [data-content-search-unit-key]';
  const explicitRoles = ["data-message-author-role", "data-conversation-role", "data-author-role"];
  const roles = [...explicitRoles.flatMap(attribute => ["user", "assistant"].map(role => `[${attribute}="${role}"]`)),
    userMarker, assistantMarker, searchUnit].join(", ");
  const shells = '[data-turn-id], [data-turn-key], [data-turn-id-container], [data-testid^="conversation-turn-"]';
  const virtualTurn = '[data-virtualized-turn], [data-virtualized-turn-content]';
  const outside = '[hidden], [aria-hidden="true"], [inert], [data-app-shell-active-page="false"], nav, aside, dialog, [role="dialog"], details:not([open]), [contenteditable="true"], .turn-action-controls, [role="complementary"]';
  const controls = 'button, [role="button"], [role="toolbar"], menu, input, textarea, form, svg, script, style, .sr-only, [data-testid*="copy" i]';
  const attachments = '[data-testid*="file-attachment" i], [data-testid*="file-pill" i], [data-attachment-type="file"]';
  const tools = '[data-testid*="tool-call" i], [data-testid*="tool-result" i], [data-message-content-type="tool"]';
  const internal = ['[data-message-content-type="thoughts"]', '[data-message-content-type="reasoning_recap"]', '[data-message-content-type="reasoning"]',
    '[data-message-content-type="analysis"]', '[data-channel="analysis"]', '[data-message-channel="analysis"]',
    '[data-testid*="thought" i]', '[data-testid*="reasoning" i]', '[data-message-recipient]:not([data-message-recipient="all"])',
    ...explicitRoles.map(attribute => `[${attribute}]:not([${attribute}="user"], [${attribute}="assistant"])`)].join(", ");
  const pending = '[data-testid="message-skeleton"], [data-state="loading"], [aria-busy="true"]';
  const streaming = '[data-is-streaming="true"], .result-streaming, [data-message-status="streaming"]';
  const stopped = ["stopped", "interrupted", "incomplete", "cancelled", "canceled", "aborted"].flatMap(value =>
    ["data-message-status", "data-generation-status", "data-state"].map(attribute => `[${attribute}="${value}"]`))
    .concat('[data-testid="generation-stopped"], [data-testid="response-interrupted"]', '[data-generation-stopped="true"]').join(", ");
  const BRANCH = '[data-active-branch-id]';
  const identityAttributes = ["data-active-user-id", "data-user-id", "data-active-account-id", "data-account-id", "data-active-workspace-id"];
  const validRole = role => role === "user" || role === "assistant";
  const unitKey = node => node?.dataset.chatgptSearchUnitKey || node?.dataset.contentSearchUnitKey;
  const explicitRole = node => explicitRoles.map(attribute => node?.getAttribute(attribute)).find(Boolean);
  function roleOf(node) {
    if (!node) return undefined;
    return explicitRole(node) || node.dataset.turn || unitKey(node)?.match(/:(user|assistant)$/)?.[1] ||
      (node.matches(userMarker) ? "user" : node.matches(assistantMarker) ? "assistant" : undefined);
  }
  function allowed(node) {
    if (node.closest(`${outside}, ${internal}`)) return false;
    const style = getComputedStyle(node);
    if (style.display === "contents") {
      return style.visibility === "visible" && [...node.children].some(child => child.getClientRects().length);
    }
    return node.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ??
      (style.visibility === "visible" && node.getClientRects().length > 0);
  }
  const ordinal = value => /^\d{1,7}$/.test(value ?? "") ? Number(value) : undefined;
  const turnId = shell => shell?.dataset.turnId || shell?.dataset.turnKey || shell?.dataset.turnIdContainer || shell?.dataset.testid;
  const turnNumber = shell => ordinal(shell?.dataset.testid?.match(/^conversation-turn-(\d+)$/)?.[1]);
  // ChatMap virtualizedOrderFromElement(), adapted from Capture Lab. See DOM-UPSTREAM-NOTICES.md.
  function virtualOrder(element) {
    const attributes = ["aria-posinset", "data-turn-index", "data-virtualized-index", "data-item-index", "data-index"];
    for (let node = element.closest(virtualTurn), depth = 0; node && depth <= 3; node = node.parentElement, depth++) {
      const order = attributes.map(attribute => ordinal(node.getAttribute(attribute))).find(Number.isSafeInteger);
      if (order !== undefined) return order;
    }
  }

  function scope(documentId) {
    const path = location.pathname.replace(/\/$/, "");
    const conversation = path.match(/\/c\/([\w-]+)$/)?.[1];
    const markers = [...document.querySelectorAll("[data-chatgpt-conversation-selection-target]")]
      .filter(node => node.closest('#thread, main, [role="main"]') && allowed(node));
    const matches = markers.filter(node => node.dataset.chatgptConversationSelectionTarget === conversation);
    const selected = matches.find(node => node.matches('[data-rail-chat-transcript]')) || matches[0];
    const threads = [...document.querySelectorAll('#thread')].filter(allowed);
    const mains = [...document.querySelectorAll('main, [role="main"]')].filter(allowed);
    const roots = threads.length ? threads : mains.filter(node => !mains.some(parent => parent !== node && parent.contains(node)));
    const root = selected?.matches('[data-rail-chat-transcript]') || selected?.querySelector(roles) ? selected :
      selected?.closest('#thread, main, [role="main"]') || roots[0];
    const identityNodes = [root, document.body, document.documentElement,
      ...[...document.querySelectorAll('[data-testid="profile-button"], [data-app-shell-active-page="true"]')].filter(allowed)];
    const identity = attribute => identityNodes.map(node => node?.getAttribute(attribute))
      .find(value => /^[\w:.-]{1,160}$/.test(value ?? ""));
    const user = identity("data-active-user-id") || identity("data-user-id");
    const workspace = identity("data-active-workspace-id") || identity("data-active-account-id") || identity("data-account-id");
    const account = user || workspace ? JSON.stringify([user ?? "", workspace ?? ""]) : "";
    return { root, account, key: conversation ? `/c/${conversation}` : `${path}:${documentId}`,
      mismatch: !root || (!selected && roots.length !== 1) || Boolean(conversation && markers.length && !selected) ||
        matches.some(node => node !== selected && !selected.contains(node) && !node.contains(selected)) };
  }

  function branchReader(documentId) {
    let key;
    let observedPager = false;
    const choices = new Map();
    return function identity() {
      const current = scope(documentId);
      const selected = JSON.stringify([current.account, current.key]);
      if (key !== selected) { choices.clear(); observedPager = false; key = selected; }
      if (current.mismatch) return { ...current, branch: JSON.stringify([...choices].sort()), branchObserved: false };
      const marker = current.root.closest(BRANCH) || current.root.querySelector(BRANCH);
      if (marker?.dataset.activeBranchId) return { ...current, branch: `branch:${marker.dataset.activeBranchId}`, branchObserved: true };
      for (const button of current.root.querySelectorAll('button[aria-label], button[data-testid]')) {
        if (!/previous response|prev(?:ious)? branch|上一个回复|上一条回复|上一个分支/i.test(
          `${button.getAttribute("aria-label")} ${button.dataset.testid ?? ""}`) || !allowed(button)) continue;
        const shell = button.closest(shells);
        const anchor = turnId(shell);
        const count = button.parentElement?.textContent.match(/\b(\d+)\s*\/\s*(\d+)\b/);
        // The first alternative is the implicit branch before a pager appears.
        if (anchor && count) {
          observedPager = true;
          if (count[1] === "1") choices.delete(anchor);
          else choices.set(anchor, count[1]);
        }
      }
      return { ...current, branch: JSON.stringify([...choices].sort()), branchObserved: observedPager };
    };
  }

  const breaks = 'p, pre, blockquote, li, tr, h1, h2, h3, h4, h5, h6, div, section, article';

  function bodyStyle(node, role) {
    if (node.nodeType !== Node.ELEMENT_NODE || node.matches(`${outside}, ${internal}, ${controls}, ${attachments}, ${tools}, [data-testid="message-skeleton"]`)) return;
    const ownRole = roleOf(node);
    if (ownRole && ownRole !== role) return;
    const style = getComputedStyle(node);
    if (style.display !== "none" && style.visibility === "visible" && style.opacity !== "0" && style.contentVisibility !== "hidden") return style;
  }

  function bodyText(parts, role) {
    const chunks = [];
    function visit(node, preserve = false) {
      if (node.nodeType === Node.TEXT_NODE) {
        chunks.push(preserve ? node.nodeValue : node.nodeValue.replace(/\s+/g, " "));
        return;
      }
      const style = bodyStyle(node, role);
      if (!style) return;
      if (node.matches("br")) { chunks.push("\n"); return; }
      if (node.matches("pre")) {
        // Code viewers can use HTML line elements. Preserve rendered code lines
        // but do not include the copy or language controls around the code.
        const code = node.querySelector("code");
        if (code && !code.querySelector(`${controls}, ${outside}, ${internal}, [style], .hidden, .invisible`)) chunks.push({ code: code.innerText });
        else {
          const start = chunks.length;
          for (const child of node.childNodes) visit(child, true);
          chunks.push({ code: chunks.splice(start).join("") });
        }
        return;
      }
      const block = !preserve && node.matches(breaks);
      const whitespace = preserve || style.whiteSpace.startsWith("pre");
      if (block) chunks.push("\n");
      for (const child of node.childNodes) visit(child, whitespace);
      if (block) chunks.push("\n");
    }
    for (const part of parts) visit(part);
    const sections = [];
    let prose = "";
    for (const chunk of chunks) {
      if (typeof chunk === "string") prose += chunk;
      else {
        if (prose.trim()) sections.push(prose.trim());
        sections.push(chunk.code);
        prose = "";
      }
    }
    if (prose.trim()) sections.push(prose.trim());
    return sections.join("\n\n");
  }

  function statementRange(parts, role, quote) {
    let text = "";
    const spans = [];
    const space = () => { if (text && !text.endsWith(" ")) text += " "; };
    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        for (const token of node.data.matchAll(/\s+|\S+/gu)) {
          if (/^\s/u.test(token[0])) space();
          else {
            const start = text.length;
            text += token[0];
            spans.push({ start, end: text.length, node, offset: token.index });
          }
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (!bodyStyle(node, role)) { text += "\0"; return; }
      if (node.matches("br")) { space(); return; }
      const block = node.matches(breaks);
      if (block) space();
      for (const child of node.childNodes) visit(child);
      if (block) space();
    }
    for (const part of parts) visit(part);
    const start = text.indexOf(quote);
    if (start < 0 || start !== text.lastIndexOf(quote)) return;
    const end = start + quote.length;
    const first = spans.find(span => span.start <= start && span.end > start);
    const last = spans.find(span => span.start < end && span.end >= end);
    if (!first || !last) return;
    const range = new Range();
    range.setStart(first.node, first.offset + start - first.start);
    range.setEnd(last.node, last.offset + end - last.start);
    return range;
  }

  const matching = (parts, selector) => parts.some(part => part.matches(selector) || Boolean(part.querySelector(selector)));
  const visibleMatch = (parts, selector) => parts.some(part =>
    (part.matches(selector) && allowed(part)) || [...part.querySelectorAll(selector)].some(allowed));
  const validId = value => typeof value === "string" && /^[\w:.-]{1,200}$/.test(value);
  function entry(shell, marker, role, parts) {
    const element = parts[0] || marker || shell;
    const idSelector = '[data-message-id], [data-chatgpt-selection-message-id]';
    const owned = node => allowed(node) && (!roleOf(node) || roleOf(node) === role);
    const resolved = parts.flatMap(node => [node, ...node.querySelectorAll(idSelector)])
      .filter(node => node.matches(idSelector) && owned(node));
    const unit = marker?.closest(searchUnit) || parts.flatMap(node => [...node.querySelectorAll(searchUnit)]).find(owned);
    const ids = (unit?.dataset.chatgptSearchMessageIds || unit?.dataset.contentSearchMessageIds || "").trim().split(/\s+/).filter(Boolean);
    const direct = [marker?.dataset.messageId, marker?.dataset.chatgptSelectionMessageId].find(validId);
    const candidates = new Set([...ids, ...resolved.flatMap(node => [node.dataset.messageId, node.dataset.chatgptSelectionMessageId])].filter(validId));
    const messageId = direct || (candidates.size === 1 ? candidates.values().next().value : undefined);
    const body = messageId && resolved.find(node => node.dataset.messageId === messageId || node.dataset.chatgptSelectionMessageId === messageId);
    const slot = turnId(shell) && `turn:${turnId(shell)}:${role}`;
    const index = ordinal(marker?.dataset.messageIndex ?? body?.dataset.messageIndex);
    let loading;
    let text;
    let annotation;
    return {
      id: messageId ? `message:${messageId}` : undefined, messageId, slot, index, turnId: turnId(shell),
      turn: turnNumber(shell) ?? virtualOrder(element), role, element,
      get text() { return text ??= bodyText(parts, role); },
      rangeFor(quote) { return statementRange(parts, role, quote); },
      get annotation() {
        if (annotation) return annotation;
        annotation = [];
        if (visibleMatch(parts, 'img, [data-message-content-type="image"]')) annotation.push(role === "user" ? "[用户上传图片]" : "[AI 生成图片]");
        if (visibleMatch(parts, attachments)) annotation.push("[文件附件]");
        if (visibleMatch(parts, tools)) annotation.push("[工具调用或结果]");
        return annotation;
      },
      get loading() { return loading ??= Boolean(shell?.matches(pending)) || matching(parts, pending); },
      get pending() { return !this.text && !this.annotation.length || this.loading; },
      get replyStatus() {
        if (role !== "assistant") return undefined;
        if (shell?.matches(stopped) || matching(parts, stopped)) return "stopped";
        if (shell?.matches(streaming) || matching(parts, streaming)) return "streaming";
        if (this.pending && this.text) return "incomplete";
      },
    };
  }

  function scan({ root, mismatch }) {
    const entries = [];
    const visited = new Set();
    if (!mismatch) {
      const markers = root.matches(roles) ? [root, ...root.querySelectorAll(roles)] : root.querySelectorAll(roles);
      for (const marker of markers) {
        const role = roleOf(marker);
        if (!validRole(role) || !allowed(marker) || marker.closest(controls) && !marker.matches('.sr-only')) continue;
        const parent = marker.parentElement?.closest(roles);
        if (roleOf(parent) === role && allowed(parent)) continue;
        const label = marker.matches('[data-conversation-role]:is(h1,h2,h3,h4,h5,h6,.sr-only)');
        const shell = marker.closest(shells);
        let parts = [marker];
        if (label) {
          parts = [];
          for (let node = marker.nextElementSibling; node && !node.matches(roles); node = node.nextElementSibling) {
            if (node.querySelector(roles)) break;
            if (!node.matches(controls) && allowed(node)) parts.push(node);
          }
          // A role heading can label a sibling or nested message with its own
          // marker. Without a body of its own, the heading is not a message.
          if (!parts.length) continue;
        }
        if (shell) visited.add(shell);
        entries.push(entry(shell, marker, role, parts));
      }
      for (const shell of root.querySelectorAll(shells)) {
        if (visited.has(shell) || shell.querySelector(shells) || shell.parentElement?.closest(roles) || !allowed(shell)) continue;
        const role = roleOf(shell);
        if (!validRole(role)) continue;
        const parts = [...shell.children].filter(node => allowed(node) && !node.matches(controls));
        entries.push(entry(shell, null, role, parts));
      }
    }
    const indexed = entries.every(item => item.index !== undefined) && new Set(entries.map(item => item.index)).size === entries.length;
    if (indexed) return entries.sort((a, b) => a.index - b.index);
    const top = new Map(entries.map(item => [item, item.element.getBoundingClientRect().top]));
    entries.sort((a, b) => top.get(a) - top.get(b) ||
      (a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return entries;
  }

  const scrollMarker = '[data-app-action-timeline-scroll], [data-scroll-root], [data-testid="conversation-scroll-container"]';
  const canScroll = node => node?.isConnected && node.clientHeight > 0 &&
    /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY);

  function scrollRoot(entries, root) {
    if (!root?.isConnected) return undefined;
    const first = entries.find(({ element }) => root.contains(element))?.element;
    let marked;
    for (let node = first?.parentElement || root; node; node = node.parentElement) {
      if (!canScroll(node)) continue;
      if (node.scrollHeight > node.clientHeight + 3) return node;
      if (!marked && node.matches(scrollMarker)) marked = node;
    }
    if (!first) {
      const candidates = [...root.querySelectorAll(scrollMarker)].filter(node => allowed(node) && canScroll(node));
      const live = candidates.filter(node => node.scrollHeight > node.clientHeight + 3);
      if (live.length === 1) return live[0];
      if (!live.length && candidates.length === 1) return candidates[0];
    }
    return marked || document.scrollingElement;
  }

  function releaseOnUserScroll(host, controller, reason) {
    const options = { capture: true, passive: true, signal: controller.signal };
    const release = event => { if (event.isTrusted) controller.abort(reason); };
    document.addEventListener("wheel", release, options);
    document.addEventListener("touchmove", release, options);
    document.addEventListener("keydown", event => {
      if (/^(Escape|PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(event.key) &&
          !event.target?.closest?.('input, textarea, select, button, [contenteditable="true"]')) release(event);
    }, options);
    document.addEventListener("pointerdown", event => {
      const page = host === document.scrollingElement;
      const box = page ? { top: 0, bottom: innerHeight, left: 0, right: innerWidth } : host.getBoundingClientRect();
      const gutter = page ? innerWidth - host.clientWidth : host.offsetWidth - host.clientWidth;
      if (gutter > 0 && event.clientY >= box.top && event.clientY <= box.bottom &&
          event.clientX >= box.left && event.clientX <= box.right &&
          (event.clientX >= box.right - gutter || (getComputedStyle(host).direction === "rtl" &&
            event.clientX <= box.left + gutter))) release(event);
    }, options);
    document.addEventListener("click", event => {
      const button = event.target?.closest?.('button, [role="button"]');
      if (button && /scroll[-\s]+to[-\s]+(?:the[-\s]+)?(?:bottom|latest)|jump[-\s]+to[-\s]+(?:the[-\s]+)?(?:bottom|latest)|(?:滚动|跳转|前往)(?:到|至)?(?:最底部|底部|最新)/i.test(
        [button.dataset.testid, button.getAttribute("aria-label"), button.title].join(" "))) release(event);
    }, options);
  }

  globalThis.thinkLineDomReader = { scan, scrollRoot, releaseOnUserScroll, allowed, roles, shells, virtualTurn, branchReader, identityAttributes };
})();
