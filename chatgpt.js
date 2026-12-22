(() => {
  const dom = globalThis.thinkLineDomReader;
  const reader = globalThis.thinkLineRangeReader;
  if (location.origin !== "https://chatgpt.com" || globalThis.thinkLineInstalled || !dom || !reader) return;
  globalThis.thinkLineInstalled = true;

  const documentId = crypto.randomUUID();
  const route = ({ account, key, branch }) => JSON.stringify([account, key, branch]);
  const sourceNavigation = globalThis.thinkLineCreateSourceNavigation?.({ ...dom, documentId });

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== "think-line-page") return;
    const identity = dom.branchReader(documentId);
    const listeners = new AbortController();
    const stopped = new Set();
    let current = identity();
    let preview;
    let baseline;
    let collection;
    let locating;
    let closed = false;
    const details = ({ account, key, branch, branchObserved, mismatch }) => ({
      account, key, branch, branchObserved, mismatch, documentId, title: document.title,
    });
    const emit = value => { if (!closed) port.postMessage(value); };
    const reportScope = type => emit({ type, ...details(current) });
    function check() {
      const next = identity();
      const changed = route(next) !== route(current) || next.mismatch !== current.mismatch || next.root !== current.root ||
        next.branchObserved !== current.branchObserved;
      current = next;
      if (!changed) return true;
      preview = undefined;
      baseline = undefined;
      stopped.clear();
      collection?.controller.abort("scope-changed");
      locating?.controller.abort("scope-changed");
      sourceNavigation?.clearHighlight();
      reportScope("changed");
      return false;
    }
    function verify(recovery) {
      if (!check() || current.mismatch || (recovery && route(recovery) !== route(current)) || (!baseline && !recovery)) return false;
      const { entries, visible } = reader.viewport(current);
      if (recovery) {
        let matched = false;
        for (const reference of recovery.boundaries) {
          const found = entries.filter(item => item.id === reference.id);
          if (found.length > 1) return false;
          const item = found[0];
          if (!item?.text) continue;
          if (item.role !== reference.role || !item.text.startsWith(reference.quote)) return false;
          matched = true;
        }
        if (!baseline && !current.branchObserved && !matched) return false;
      }
      for (const item of visible) {
        const old = baseline?.get(item.id);
        if (!old || !item.text) continue;
        if (old.role !== item.role || (old.text !== item.text &&
            !(old.replyStatus === "streaming" && item.text.startsWith(old.text)))) {
          baseline = undefined;
          reportScope("updated");
          return false;
        }
      }
      return true;
    }
    const observer = new MutationObserver(changes => {
      if (current.mismatch || !current.root?.isConnected || changes.some(change => change.type === "attributes" ||
          !current.branchObserved && [...change.addedNodes].some(node => node.nodeType === Node.ELEMENT_NODE &&
            (node.matches("button[aria-label], button[data-testid]") || node.querySelector("button[aria-label], button[data-testid]"))))) check();
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true,
      attributeFilter: ["data-active-branch-id", ...dom.identityAttributes] });
    const navigate = () => queueMicrotask(() => { if (!closed) check(); });
    globalThis.navigation?.addEventListener("currententrychange", navigate, { signal: listeners.signal });
    document.addEventListener("click", event => {
      if (!event.isTrusted || !check()) return;
      const button = event.target?.closest?.('button, [role="button"]');
      if (!button) return;
      if (button.matches('[data-testid="stop-button"]')) {
        const { visible, host } = reader.viewport(current);
        const tail = visible.at(-1);
        const end = host && (getComputedStyle(host).flexDirection === "column-reverse" ? 0 : host.scrollHeight - host.clientHeight);
        if (tail?.id && tail.role === "assistant" && Math.abs(host.scrollTop - end) <= 3) stopped.add(tail.id);
      }
      if (!/previous response|next response|prev(?:ious)? branch|next branch|[上下]一个回复|[上下]一条回复|[上下]一个分支|regenerate|try again|重新生成/i.test(
        `${button.getAttribute("aria-label") || ""} ${button.dataset.testid || ""}`)) return;
      preview = undefined;
      baseline = undefined;
      collection?.controller.abort("scope-changed");
      locating?.controller.abort("scope-changed");
      sourceNavigation?.clearHighlight();
      reportScope("updated");
    }, { capture: true, signal: listeners.signal });
    port.onDisconnect.addListener(() => {
      closed = true;
      collection?.controller.abort("disconnected");
      locating?.controller.abort("cancelled");
      sourceNavigation?.clearHighlight();
      observer.disconnect();
      listeners.abort();
    });

    port.onMessage.addListener(message => {
      if (message.type === "verify") {
        emit({ type: "verified", request: message.request, ok: verify(message.recovery) });
        return;
      }
      if (message.type === "cancel-locate") {
        if (locating?.request === message.request) locating.controller.abort("cancelled");
        return;
      }
      if (message.type === "locate") {
        if (collection) return emit({ type: "located", request: message.request, found: false, reason: "cancelled" });
        locating?.controller.abort("superseded");
        const controller = new AbortController();
        const operation = locating = { request: message.request, controller };
        const started = performance.now();
        void (async () => {
          let result;
          try { result = await sourceNavigation?.jumpToMessage(identity, message, controller) ?? { reason: "unsupported" }; }
          catch { result = { reason: "unsupported" }; }
          finally { controller.abort(); }
          if (locating !== operation || controller.signal.reason === "superseded" || closed) return;
          locating = undefined;
          const elapsed = Math.round(performance.now() - started);
          const found = Boolean(result.method && !result.reason);
          console.debug("Think Line source jump", { elapsed, ...result, found });
          emit({ type: "located", request: message.request, found, elapsed, ...result });
        })();
        return;
      }
      if (message.type === "finish-capture") {
        if (collection?.id === message.request) collection.controller.abort("selected-end");
        return;
      }
      if (!["preview", "capture", "update", "supplement"].includes(message.type) || collection) return;
      check();
      const scope = current;
      if (message.type === "preview") {
        preview = reader.inspect(scope);
        emit({ type: "preview", request: message.request, ...details(scope), start: preview?.start });
        return;
      }
      if (message.type === "capture" && !preview || message.type === "update" &&
        (!message.resume?.start || !Array.isArray(message.resume.ids) || !message.resume.ids.length)) {
        emit({ type: "error", request: message.request, ...details(scope), reason: "请先确认采集起点。" });
        return;
      }
      if (message.type === "supplement" && (message.account !== scope.account || message.key !== scope.key || message.branch !== scope.branch ||
          !message.supplement?.start || !message.supplement?.target)) {
        emit({ type: "error", request: message.request, ...details(scope), reason: "无法核对原采集范围。" });
        return;
      }
      const controller = new AbortController();
      const id = message.request;
      const operation = { id, controller };
      const selection = preview;
      collection = operation;
      preview = undefined;
      baseline = undefined;
      locating?.controller.abort("superseded");
      // identity() returns a fresh record, so match its route and transcript root.
      const sameScope = () => !closed && collection === operation && check() && route(current) === route(scope) && current.root === scope.root;
      void (async () => {
        let response;
        try {
          const result = await reader.collect({ scope, selection, resume: message.type === "update" ? message.resume : undefined,
            supplement: message.type === "supplement" ? message.supplement : undefined,
            controller, active: sameScope, stopped: id => stopped.has(id),
            record: (host, items) => sourceNavigation?.record(scope, host, items),
            anchor: id => sourceNavigation?.anchor(scope, id),
            progress: patch => emit({ type: "progress", request: id, ...details(scope), ...patch }) });
          if (sameScope() && controller.signal.reason !== "scope-changed" && result.messages.length) {
            baseline = new Map(result.messages.filter(row => row.id.startsWith("message:")).map(row => [row.id, row]));
          }
          response = { type: "done", request: id, ...details(scope), ...result };
        } catch {
          response = { type: "error", request: id, ...details(scope), reason: "页面采集失败。可保留已读取部分。" };
        } finally {
          if (collection === operation) collection = undefined;
          controller.abort();
        }
        emit(response);
      })();
    });
    reportScope("connected");
  });
})();
