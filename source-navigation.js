(() => {
  if (globalThis.thinkLineCreateSourceNavigation) return;

  const stableTurnAttributes = ["data-turn-key", "data-turn-id", "data-turn-id-container"];
  const shellAttributes = [...stableTurnAttributes, "data-testid"];
  const nativeControls = 'button[data-toc-active], nav button[aria-label], aside button[aria-label], [role="navigation"] button[aria-label], .no-scrollbar button[aria-label]';
  const validId = value => typeof value === "string" && /^[\w:.-]{1,200}$/.test(value);
  const tidy = text => text.replace(/\s+/gu, " ").trim();
  const selector = (name, value, operator = "=") => `[${name}${operator}"${CSS.escape(value)}"]`;
  const center = element => element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const highlightName = "think-line-source";
  const textBox = range => [...range.getClientRects()].find(rect => rect.width > 0 && rect.height > 0);

  function waitForChange(root, signal, ms) {
    return new Promise(resolve => {
      if (signal.aborted) return resolve();
      const observer = new MutationObserver(done);
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      function done() {
        clearTimeout(timer);
        observer.disconnect();
        signal.removeEventListener("abort", done);
        resolve();
      }
    });
  }

  function confirmFrame(signal) {
    return new Promise(resolve => {
      const timer = setTimeout(done, 35);
      const frame = requestAnimationFrame(done);
      signal.addEventListener("abort", done, { once: true });
      function done() {
        cancelAnimationFrame(frame);
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
    });
  }

  function waitForWindow(root, signal) {
    return new Promise(resolve => {
      if (signal.aborted) return resolve();
      const started = performance.now();
      let quiet;
      const observer = new MutationObserver(settle);
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
      const timer = setTimeout(done, 260);
      signal.addEventListener("abort", done, { once: true });
      settle();
      function settle() {
        clearTimeout(quiet);
        quiet = setTimeout(done, Math.max(75, 145 - (performance.now() - started)));
      }
      function done() {
        clearTimeout(timer);
        clearTimeout(quiet);
        observer.disconnect();
        signal.removeEventListener("abort", done);
        resolve();
      }
    });
  }

  globalThis.thinkLineCreateSourceNavigation = ({ scan, scrollRoot, releaseOnUserScroll, allowed, shells, virtualTurn }) => {
    // Each transcript root keeps the index of the last branch read, including rows
    // that the virtualizer subsequently removes. The panel caches anchors only for cited sources.
    const indexes = new WeakMap();
    let flash;
    let highlightRule;
    const identityKey = ({ account, key, branch }) => JSON.stringify([account, key, branch]);

    function clearHighlight() {
      flash?.cancel();
      flash = undefined;
      CSS.highlights?.delete(highlightName);
    }

    function showRanges(ranges, color) {
      if (!CSS.highlights || typeof Highlight !== "function") return false;
      try {
        if (!highlightRule) {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(`::highlight(${highlightName}) { background-color: #a5da99; }`);
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
          highlightRule = sheet.cssRules[0];
        }
        const theme = typeof color === "string" && CSS.supports("color", color) ? color : "#a5da99";
        highlightRule.style.backgroundColor = `color-mix(in srgb, ${theme} 55%, transparent)`;
        CSS.highlights.set(highlightName, new Highlight(...ranges));
        return true;
      } catch { return false; }
    }

    function shellReference(element) {
      if (!element) return undefined;
      for (const attribute of shellAttributes) {
        const value = element.getAttribute(attribute);
        if (validId(value)) return { attribute, value };
      }
    }

    function record(scope, scroller, items) {
      const key = identityKey(scope);
      if (indexes.get(scope.root)?.key !== key) indexes.set(scope.root, { key, messages: new Map() });
      const index = indexes.get(scope.root).messages;
      const offsets = new Map();
      const rolesPerShell = new Map();
      const origin = scroller.scrollTop - scroller.getBoundingClientRect().top;
      const width = scroller.clientWidth;
      for (const item of items) {
        const shell = item.element.closest(shells);
        if (shell) {
          const byRole = rolesPerShell.get(shell) ?? new Map();
          byRole.set(item.role, (byRole.get(item.role) ?? 0) + 1);
          rolesPerShell.set(shell, byRole);
        }
      }
      for (const item of items) {
        if (!validId(item.messageId) || item.pending) continue;
        const shell = item.element.closest(shells);
        const row = item.element.closest(virtualTurn) || shell || item.element;
        const ref = shellReference(shell);
        const anchor = { messageId: item.messageId, role: item.role };
        if (ref) {
          anchor.shell = ref;
          anchor.uniqueRole = rolesPerShell.get(shell)?.get(item.role) === 1;
        }
        if (shell?.id && validId(shell.id)) anchor.domId = shell.id;
        if (Number.isSafeInteger(item.index)) anchor.messageIndex = item.index;
        if (Number.isSafeInteger(item.turn)) anchor.turnIndex = item.turn;
        if (!offsets.has(row)) offsets.set(row, origin + row.getBoundingClientRect().top);
        anchor.geometry = { top: offsets.get(row), width };
        index.set(item.id, anchor);
      }
    }

    function anchor(scope, id) {
      const index = indexes.get(scope.root);
      return index?.key === identityKey(scope) ? index.messages.get(id) : undefined;
    }

    function lookupShell(root, ref) {
      if (!shellAttributes.includes(ref?.attribute) || !validId(ref.value)) return undefined;
      const matches = [...root.querySelectorAll(selector(ref.attribute, ref.value))].filter(allowed);
      return matches.length === 1 ? matches[0] : undefined;
    }

    function nativeButton(root, id, metadata) {
      const area = root.closest('main, [role="main"]') || root;
      const candidates = [...area.querySelectorAll(nativeControls)].filter(button => {
        if (button.disabled || !button.getClientRects().length || button.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const transcript = button.closest("[data-chatgpt-conversation-selection-target]");
        if (transcript && !transcript.contains(root) && !root.contains(transcript)) return false;
        if (!button.hasAttribute("data-toc-active") && !/^(?:Prompt|提示词|提问)\s*\d+$/i.test(button.getAttribute("aria-label")?.trim() || "")) return false;
        // A prompt number or caption alone cannot identify an active branch or
        // distinguish repeated prompts. Require a DOM binding seen at capture.
        const ref = metadata?.shell;
        return button.dataset.messageId === id ||
          (validId(metadata?.domId) && button.getAttribute("aria-controls") === metadata.domId) ||
          (stableTurnAttributes.includes(ref?.attribute) && validId(ref.value) && button.getAttribute(ref.attribute) === ref.value);
      });
      return candidates.length === 1 ? candidates[0] : undefined;
    }

    function displayBox(element) {
      if (element.getBoundingClientRect().height > 0) return element;
      return [...element.children].find(child => allowed(child) && child.getBoundingClientRect().height > 0) || element.closest(shells);
    }

    function viewport(scroller) {
      return scroller === document.scrollingElement ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
    }

    function inView(element, scroller) {
      return rectInView(element.getBoundingClientRect(), scroller);
    }

    function rectInView(bounds, scroller) {
      const view = viewport(scroller);
      return bounds?.height > 0 && bounds.top < Math.min(innerHeight, view.bottom) && bounds.bottom > Math.max(0, view.top);
    }

    // Only compare ordinals read from the page, never the relative index in a model payload.
    function directionHint(items, metadata, scroller) {
      for (const [value, property] of [[metadata?.messageIndex, "index"], [metadata?.turnIndex, "turn"]]) {
        if (!Number.isSafeInteger(value)) continue;
        const visible = items.filter(item => Number.isSafeInteger(item[property]) && inView(item.element, scroller))
          .map(item => ({ order: item[property], top: item.element.getBoundingClientRect().top, item }))
          .sort((a, b) => a.top - b.top);
        if (!visible.length || visible.some((row, i) => i && row.order < visible[i - 1].order)) continue;
        const first = visible[0], last = visible.at(-1);
        const delta = last.order - first.order;
        const direction = value < first.order ? -1 : value > last.order ? 1 : 0;
        if (!direction) return { element: visible.find(row => row.order === value)?.item.element };
        const average = delta > 0 ? (last.top - first.top) / delta : 0;
        const estimate = average > 0 ? scroller.scrollTop + first.top - viewport(scroller).top +
          average * (value - first.order) - scroller.clientHeight / 3 : undefined;
        return { direction, estimate };
      }
      return undefined;
    }

    async function jumpToMessage(identity, request, controller) {
      const { signal } = controller;
      clearHighlight();
      const source = request.source;
      const id = typeof source?.id === "string" && source.id.startsWith("message:") ? source.id.slice(8) : undefined;
      if (!validId(id) || !["user", "assistant"].includes(source.role) ||
          typeof source.quote !== "string" || !source.quote.trim() || source.quote.length > 200 ||
          Array.from(source.quote).length > 100) return { reason: "invalid-anchor" };
      const start = identity();
      if (start.mismatch || identityKey(request) !== identityKey(start)) return { reason: "scope-changed" };
      const { root } = start;
      const current = anchor(start, source.id);
      const saved = source.anchor?.messageId === id && source.anchor.role === source.role ? source.anchor : undefined;
      const metadata = current?.role === source.role ? current : saved;
      const mounted = scan(start);
      const scroller = scrollRoot(mounted, root);
      if (!scroller) return { reason: "scroll-host-unavailable" };
      const quote = tidy(source.quote);
      const deadline = performance.now() + 2550;
      const initialTop = scroller.scrollTop;
      const reverse = getComputedStyle(scroller).flexDirection === "column-reverse";
      let method;
      let movement = 0;
      let centered = 0;
      let found = false;
      let shellTried;
      let controlTried = false;
      let geometryTried = false;
      const initialWindowDeadline = performance.now() + 440;
      let lower, upper, extent;
      const visited = new Set();
      releaseOnUserScroll?.(scroller, controller, "cancelled");

      function sameScope() {
        const next = identity();
        return !next.mismatch && next.root === root && identityKey(next) === identityKey(start) && root.isConnected;
      }

      function state(mountedItems) {
        if (signal.aborted) return { reason: signal.reason };
        if (!sameScope()) return { reason: "scope-changed" };
        const items = mountedItems ?? scan(start);
        if (scrollRoot(items, root) !== scroller) return { reason: "scroll-host-changed" };
        const exact = items.filter(item => item.messageId === id);
        if (exact.length > 1) return { reason: "ambiguous-id" };
        if (exact.length && !exact[0].pending) {
          const item = exact[0];
          return item.role === source.role && (source.exact === true || tidy(item.text).includes(quote)) ?
            { item, matched: "message-id", items } : { reason: "source-changed" };
        }
        const shell = lookupShell(root, metadata?.shell);
        const stableShell = shell && metadata.uniqueRole && stableTurnAttributes.includes(metadata.shell.attribute);
        if (stableShell && !exact.length) {
          const inShell = items.filter(item => shell.contains(item.element) && item.role === source.role && !item.pending);
          if (inShell.length === 1) {
            const item = inShell[0];
            if (item.messageId) return { reason: "source-changed" };
            const text = tidy(item.text);
            // A lost message ID is recoverable only in its uniquely bound turn.
            if ((quote.length >= 12 || quote === text) && text.includes(quote) &&
                items.filter(row => row.role === source.role && !row.pending && tidy(row.text).includes(quote)).length === 1) {
              return { item, matched: "anchored-quote" };
            }
          }
        }
        return { shell, pending: Boolean(exact.length), items };
      }

      function exactRange(item, ref) {
        if (!CSS.highlights || ref?.exact !== true || ref.id !== item.id || ref.role !== item.role || typeof ref.quote !== "string") return;
        const text = tidy(ref.quote);
        if (!text || text.length > 200 || !tidy(item.text).includes(text)) return;
        const range = item.rangeFor?.(text);
        if (range && textBox(range)) return range;
      }

      function otherRanges(items) {
        const ranges = [];
        const additional = Array.isArray(request.additional) ? request.additional.slice(0, 2) : [];
        for (const ref of additional) {
          const candidates = items.filter(item => `message:${item.messageId}` === ref?.id && !item.pending);
          if (candidates.length !== 1) continue;
          const range = exactRange(candidates[0], ref);
          if (range) ranges.push(range);
        }
        return ranges;
      }

      function seek(result) {
        const hint = directionHint(result.items, metadata, scroller);
        const height = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const min = reverse ? -height : 0;
        const max = reverse ? 0 : height;
        if (height !== extent) { extent = height; lower = upper = undefined; }
        const top = scroller.scrollTop;
        if (hint?.direction > 0) lower = Math.max(lower ?? min, top);
        if (hint?.direction < 0) upper = Math.min(upper ?? max, top);
        const geometry = metadata?.geometry;
        let next, nextMethod;
        if (!geometryTried && Number.isFinite(geometry?.top) && Math.abs(scroller.clientWidth - geometry.width) <= 64) {
          geometryTried = true;
          next = geometry.top - scroller.clientHeight / 3;
          nextMethod = "indexed-neighborhood";
        } else if (hint?.direction) {
          next = hint.estimate ?? top + hint.direction * scroller.clientHeight * .85;
          if (lower !== undefined && upper !== undefined && (next <= lower + 4 || next >= upper - 4)) next = (lower + upper) / 2;
          nextMethod = "message-order";
        } else if (hint?.element && shellTried !== hint.element) {
          shellTried = hint.element;
          center(hint.element);
          return "ordered-turn";
        } else return undefined;
        next = Math.max(lower ?? min, Math.min(upper ?? max, next));
        const point = Math.round(next);
        if (visited.has(point) || Math.abs(point - top) < 2) return geometryTried && nextMethod === "indexed-neighborhood" ?
          seek(result) : undefined;
        visited.add(point);
        scroller.scrollTo({ top: point, behavior: "instant" });
        return nextMethod;
      }

      try {
        let result = state(mounted);
        while (performance.now() < deadline && movement <= 9) {
          if (result.reason) return { ...result, method, steps: movement };
          if (result.item) {
            const element = displayBox(result.item.element);
            if (!element) return { reason: "source-not-visible", method, steps: movement };
            const targetHost = scrollRoot([{ element }], root);
            const targetInView = () => inView(element, targetHost);
            const range = exactRange(result.item, source);
            if (!centered || !targetInView()) {
              if (centered++ >= 2) return { reason: "source-not-visible", method, steps: movement };
              if (range && CSS.highlights) {
                const { top, height } = textBox(range);
                const view = viewport(targetHost);
                const middle = (Math.max(view.top, 0) + Math.min(view.bottom, innerHeight)) / 2;
                targetHost.scrollBy({ top: top + height / 2 - middle, behavior: "instant" });
                if (!targetInView()) center(element);
              } else center(element);
              await confirmFrame(signal);
            }
            const settle = targetInView();
            await waitForChange(root, signal, settle ? 70 : 100);
            const confirmed = state();
            if (confirmed.item?.element === result.item.element && targetInView()) {
              const precise = exactRange(confirmed.item, source);
              if (precise && rectInView(textBox(precise), targetHost) &&
                  showRanges([precise, ...otherRanges(confirmed.items)], request.color)) {
                found = true;
                return { method: method ?? confirmed.matched, matched: confirmed.matched, steps: movement, precision: "statement" };
              }
              flash = element.animate([
                { boxShadow: "0 0 0 3px #83cb9780" },
                { boxShadow: "0 0 0 3px #83cb9780", offset: .7 },
                { boxShadow: "0 0 0 3px #83cb9700" },
              ], { duration: 1700 });
              found = true;
              return { method: method ?? confirmed.matched, matched: confirmed.matched, steps: movement };
            }
            result = confirmed;
            continue;
          }

          let attempt;
          if (result.shell && shellTried !== result.shell) {
            shellTried = result.shell;
            center(result.shell);
            attempt = "turn-shell";
          } else if (!controlTried) {
            controlTried = true;
            const control = nativeButton(root, id, metadata);
            if (control) { control.click(); attempt = "native-index"; }
          }
          attempt ??= seek(result);
          if (!attempt && !result.pending && !method) {
            if (performance.now() >= initialWindowDeadline || result.items.some(item => inView(item.element, scroller))) {
              return { reason: "unloaded-no-anchor", steps: movement };
            }
            // A superseded jump can move the host before the new window mounts.
          }
          if (attempt) {
            method = attempt;
            movement++;
            await waitForWindow(root, signal);
          } else {
            // Settled scrolling does not prove that the virtual window has finished mounting.
            await waitForChange(root, signal, Math.min(85, deadline - performance.now()));
          }
          result = state();
        }
        return { reason: result.reason || (movement > 9 ? "step-limit" : "timeout"), method, steps: movement };
      } finally {
        if (!found && movement && !signal.aborted && sameScope() && scrollRoot(scan(start), root) === scroller &&
            Math.abs(scroller.scrollTop - initialTop) > 1) {
          scroller.scrollTo({ top: initialTop, behavior: "instant" });
        }
        controller.abort();
      }
    }

    return { record, anchor, jumpToMessage, clearHighlight };
  };
})();
