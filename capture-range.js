(() => {
  const dom = globalThis.thinkLineDomReader;
  if (!dom || globalThis.thinkLineRangeReader) return;
  const maxSteps = 180;
  const maxTime = 55000;
  const maxBytes = 3500000;
  const adaptiveWaiting = true;
  const normal = { ratio: 0.6, min: 80, quiet: 55 };
  const steady = { ratio: 0.75, min: 55, quiet: 45 };
  const fast = { ratio: 0.90, min: 34, quiet: 32 };
  const virtualSteady = { ratio: 0.90, min: 34, quiet: 32 };
  const cautious = { ratio: 0.6, min: 150, quiet: 55 };
  const hasBody = item => Boolean(item?.text || item?.annotation.length);
  const visibleStop = '[data-testid="stop-button"]';
  const viewOf = host => host === document.scrollingElement ? { top: 0, bottom: innerHeight } : host.getBoundingClientRect();
  const numbered = item => Number.isSafeInteger(item?.index);

  function declaredCount(scope, entries) {
    const raw = scope.root?.getAttribute("data-message-count");
    if (!/^[1-9]\d{0,6}$/.test(raw ?? "")) return undefined;
    const count = Number(raw);
    const indices = Array.from(entries).filter(numbered).map(item => item.index);
    return indices.length && indices.every(index => index >= 0 && index < count) &&
      new Set(indices).size === indices.length ? count : undefined;
  }

  function viewport(scope) {
    const entries = dom.scan(scope);
    const host = scope.mismatch ? undefined : dom.scrollRoot(entries, scope.root);
    const bounds = host && viewOf(host);
    const visible = !bounds ? [] : entries.filter(({ element }) => {
      const rect = element.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > Math.max(0, bounds.top) + 1 && rect.top < Math.min(innerHeight, bounds.bottom) - 1;
    });
    const height = bounds ? Math.max(0, Math.min(innerHeight, bounds.bottom) - Math.max(0, bounds.top)) : 0;
    return { entries, visible, host, height };
  }

  function inspect(scope, view = viewport(scope)) {
    const { entries, visible, host } = view;
    const chosen = visible.filter(hasBody).sort((a, b) =>
      a.element.getBoundingClientRect().top - b.element.getBoundingClientRect().top)[0];
    if (!chosen) return undefined;
    const previous = entries[entries.indexOf(chosen) - 1];
    const paired = chosen.role === "assistant" && previous?.role === "user" && hasBody(previous) &&
      ((chosen.turnId && previous.turnId === chosen.turnId) ||
        (numbered(previous) && numbered(chosen) && previous.index + 1 === chosen.index));
    const first = paired ? previous : chosen;
    return { first, chosen, start: { id: first.id, index: first.index, role: first.role, text: first.text.slice(0, 120),
      paired, top: host.scrollTop, stable: Boolean(first.id) } };
  }

  function position(host) {
    const reverse = getComputedStyle(host).flexDirection === "column-reverse";
    return { current: host.scrollTop, end: reverse ? 0 : Math.max(0, host.scrollHeight - host.clientHeight) };
  }

  function waitForWindow(root, signal, min = 95, max = 370, quietMs = 55, requirePaint = false) {
    return new Promise(resolve => {
      if (signal.aborted) return resolve(false);
      const start = performance.now();
      let lastChange = start;
      let quiet;
      let frame;
      let painted = !requirePaint;
      const observer = new MutationObserver(() => {
        lastChange = performance.now();
        schedule();
      });
      const timer = setTimeout(() => finish(false), max);
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
      signal.addEventListener("abort", abort, { once: true });
      if (requirePaint) frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => { painted = true; schedule(); });
      });
      schedule();
      function schedule() {
        clearTimeout(quiet);
        const remaining = Math.max(0, min - (performance.now() - start), quietMs - (performance.now() - lastChange));
        quiet = setTimeout(() => { if (painted) finish(true); }, remaining);
      }
      function abort() { finish(false); }
      function finish(settled) {
        clearTimeout(quiet);
        clearTimeout(timer);
        if (frame !== undefined) cancelAnimationFrame(frame);
        observer.disconnect();
        signal.removeEventListener("abort", abort);
        resolve(settled);
      }
    });
  }

  function windowEvidence(previous, next, tailId) {
    const before = new Map(previous.visible.filter(item => item.id).map(item => [item.id, item]));
    const ids = new Set();
    let overlap = 0;
    let previousRow;
    let ordered = true;
    let ready = next.visible.length > 0;
    let virtual = false;
    for (const row of next.visible) {
      virtual ||= Boolean(row.element.closest(dom.virtualTurn) || row.element.style.position === "absolute");
      if (!row.id || ids.has(row.id) || row.pending || ["streaming", "incomplete"].includes(row.replyStatus)) ready = false;
      ids.add(row.id);
      if (previousRow) {
        if (numbered(previousRow) && numbered(row)) {
          if (row.index !== previousRow.index + 1) ready = false;
        } else {
          ordered = false;
        }
      }
      const old = before.get(row.id);
      if (old) {
        if (old.element !== row.element || old.role !== row.role || old.index !== row.index ||
            old.text !== row.text || old.pending !== row.pending) ready = false;
        else overlap++;
      }
      previousRow = row;
    }
    // With no authoritative ordinal, require two unchanged overlapping messages.
    return { virtual, continuous: ready && ids.has(tailId) && overlap >= (ordered ? 1 : 2) };
  }

  function shortVirtualWindow(view) {
    const last = view.visible.at(-1)?.element;
    if (!last) return true;
    const shell = last.closest(dom.virtualTurn) || last;
    const bottom = Math.min(innerHeight, viewOf(view.host).bottom);
    return bottom - shell.getBoundingClientRect().bottom > view.height / 3;
  }

  function latestEvidence(scope, view, row) {
    const { host, entries } = view;
    if (!row?.id || entries.at(-1)?.id !== row.id || Math.abs(position(host).end - host.scrollTop) > 3) return false;
    const last = entries.at(-1);
    if (!hasBody(row) || last.pending || ["streaming", "incomplete"].includes(row.replyStatus)) return false;
    const count = declaredCount(scope, entries);
    if (count && numbered(row)) return row.index === count - 1;
    const virtual = last?.element.closest(dom.virtualTurn);
    if (virtual) {
      const track = virtual.parentElement?.parentElement;
      return Boolean(scope.root.matches("[data-rail-chat-transcript]") && track?.clientHeight &&
        Math.abs(virtual.getBoundingClientRect().bottom - track.getBoundingClientRect().bottom) <= 24);
    }
    // A normal, mounted transcript needs an actual last message in view and no pending turn.
    const virtualized = entries.some(item => item.element.closest(dom.virtualTurn) || item.element.style.position === "absolute");
    return !virtualized && view.visible.at(-1)?.id === row.id &&
      !scope.root.querySelector('[data-testid="message-skeleton"], [data-state="loading"]');
  }

  async function collect({ scope, selection, resume, supplement, controller, active, record, anchor, stopped, progress }) {
    const started = performance.now();
    const deadline = started + maxTime;
    const { signal } = controller;
    const rows = new Map();
    const ordered = [];
    const weak = new WeakMap();
    const salt = crypto.randomUUID();
    let anonymous = 0;
    let verified = false;
    let unlinked = false;
    let steps = 0;
    let scans = 0;
    let duplicates = 0;
    let count = 0;
    let bytes = 0;
    let stalled = 0;
    let stableSteps = 0;
    let stableVirtual = false;
    let slowSteps = 0;
    let stop;
    let joinAt;
    const encoder = new TextEncoder();
    const start = supplement?.start || resume?.start || selection?.start;
    let view = viewport(scope);
    let host = view.host;
    const target = supplement?.target ?? declaredTarget();
    const atTarget = row => Boolean(row && target && (target.id ? row.id === target.id : row.index === target.index) &&
      (!numbered(target) || !numbered(row) || row.index === target.index));

    function declaredTarget() {
      const count = declaredCount(scope, view.entries);
      if (!count) return undefined;
      const index = count - 1;
      return { index, id: view.entries.find(item => item.index === index)?.id, exact: true };
    }

    function supplementEnd(tail) {
      if (!atTarget(tail) || !hasBody(tail) || tail.pending ||
          ["streaming", "incomplete"].includes(tail.replyStatus)) return false;
      // A fresh proof can promote the original, previously provisional end.
      // It cannot promote a different ID after the conversation has grown.
      return target.exact || Boolean(target.id && latestEvidence(scope, view, tail));
    }

    function sample(items) {
      scans++;
      if (host) record(host, items);
      const activeReply = view.visible.at(-1)?.role === "assistant" && host &&
        Math.abs(position(host).end - host.scrollTop) <= 3 && scope.root.querySelector(visibleStop);
      const unique = new Map();
      // An explicit retry must stay inside the original upper boundary even
      // when the user has since appended more messages.
      const end = supplement ? items.findIndex(atTarget) : -1;
      const window = end >= 0 ? items.slice(0, end + 1) : supplement && numbered(target) ?
        items.filter(item => numbered(item) && item.index < target.index) : items;
      for (const item of window) {
        let id = item.id;
        if (!id) {
          const old = weak.get(item.element);
          id = old?.text === item.text && old.role === item.role && old.index === item.index ? old.id : `observed:${salt}:${++anonymous}`;
          weak.set(item.element, { id, text: item.text, role: item.role, index: item.index });
        }
        const replyStatus = stopped(item.id) ? "stopped" : item.replyStatus ||
          (activeReply && view.visible.at(-1) === item ? "streaming" : undefined);
        const value = { id, role: item.role, text: item.text, annotation: item.annotation, replyStatus,
          index: item.index, turnId: item.turnId, pending: item.pending, loading: item.loading };
        if (unique.has(id)) {
          duplicates++;
          const earlier = unique.get(id);
          if (hasBody(earlier) && (earlier.role !== value.role || earlier.text !== value.text || earlier.index !== value.index)) unlinked = true;
          if (hasBody(earlier)) continue;
        }
        unique.set(id, value);
      }
      return [...unique.values()];
    }

    function merge(window) {
      const existingTail = ordered.at(-1);
      const tail = rows.get(existingTail);
      let offset = window.findIndex(item => item.id === existingTail);
      if (!tail) offset = -1;
      else if (offset < 0 && !(numbered(tail) && numbered(window[0]) && window[0].index === tail.index + 1)) {
        if (window.every(item => rows.has(item.id))) return false;
        return undefined;
      }
      let added = false;
      const patch = [];
      for (const [i, item] of window.entries()) {
        const prior = rows.get(item.id);
        if (prior) duplicates++;
        if (i <= offset && !prior) { unlinked = true; continue; }
        if (prior && (prior.role !== item.role || (numbered(prior) && numbered(item) && prior.index !== item.index))) {
          unlinked = true;
          continue;
        }
        const shouldSave = !prior || hasBody(item) && (prior.text !== item.text || prior.replyStatus !== item.replyStatus || prior.pending !== item.pending);
        if (!shouldSave) continue;
        const beforeSize = prior?.bytes ?? 0;
        item.bytes = encoder.encode(item.text).length + 180;
        bytes += item.bytes - beforeSize;
        if (bytes > maxBytes) { stop = "size"; break; }
        if (hasBody(item) && !hasBody(prior)) count++;
        if (!prior) { ordered.push(item.id); added = true; }
        rows.set(item.id, item);
        if (hasBody(item)) patch.push(output(item));
      }
      progress({ count, steps, scans, patch, start, target, joinAt });
      return added;
    }

    function output(item) {
      const source = anchor(item.id);
      return { id: item.id, role: item.role, text: item.text, index: item.index, turnId: item.turnId,
        ...(item.annotation.length ? { annotation: item.annotation } : {}),
        ...(item.replyStatus ? { replyStatus: item.replyStatus } : {}), ...(source ? { anchor: source } : {}) };
    }

    function result() {
      let prev;
      const messages = [];
      const count = declaredCount(scope, rows.values());
      const selectedEnd = stop === "selected-end";
      const end = selectedEnd ? ordered.findLastIndex(id => {
        const item = rows.get(id);
        return hasBody(item) && !item.pending && !item.loading && !["streaming", "incomplete"].includes(item.replyStatus);
      }) + 1 : ordered.length;
      const tailRow = rows.get(ordered.at(-1));
      const nextVisible = view.visible.find(item => numbered(item) && numbered(tailRow) && item.index > tailRow.index);
      let missingOrdinal = Boolean(count && numbered(tailRow) && (
        (stop === "gap" && numbered(nextVisible) && nextVisible.index < count && nextVisible.index > tailRow.index + 1) ||
        (!supplement && stop === "latest-unverified" && tailRow.index < count - 1 &&
          Math.abs(position(host).end - host.scrollTop) <= 3)));
      let missingBody = false;
      let gapBefore = false;
      for (let i = 0; i < end; i++) {
        const id = ordered[i];
        const item = rows.get(id);
        if (!hasBody(item)) {
          if (id.startsWith("message:") || (count && numbered(item)) || item.loading) missingBody = gapBefore = true;
          else unlinked = true;
          continue;
        }
        const skipsIndex = count && numbered(prev) && numbered(item) && item.index > prev.index + 1;
        missingOrdinal ||= Boolean(skipsIndex);
        const missing = skipsIndex || gapBefore;
        unlinked ||= !id.startsWith("message:");
        messages.push({ ...output(item), ...(missing ? { gapBefore: true } : {}) });
        prev = item;
        gapBefore = false;
      }
      const missing = missingBody || missingOrdinal;
      const tail = messages.at(-1);
      const observedEnd = tail?.id.startsWith("message:") ? { id: tail.id, index: tail.index, exact: selectedEnd || verified } : undefined;
      const upper = selectedEnd ? observedEnd :
        (supplement ? (verified ? { ...target, exact: true } : target) : declaredTarget() ?? target) ?? observedEnd;
      const bounded = selectedEnd ? Boolean(upper) : !supplement || atTarget(tail) || numbered(target);
      const complete = !missing && !unlinked && verified && !stop && bounded;
      const range = { start, target: upper, verified: complete, bounded, stable: !unlinked && !missing,
        coverage: complete ? "complete" : missing ? "gap" : "unknown",
        evidence: { endVerified: verified, missingBody, missingOrdinal }, stop: stop || "latest", joinAt };
      return { messages, range, steps, scans, duplicates, elapsed: Math.round(performance.now() - started) };
    }

    if (!host || scope.mismatch) { stop = "layout"; return result(); }
    dom.releaseOnUserScroll(host, controller, "user");
    if (supplement) {
      if (!start?.id?.startsWith("message:") || (!numbered(target) && !target?.id?.startsWith("message:"))) {
        stop = "original-range";
        return result();
      }
      const original = () => view.entries.find(item => item.id === start.id && item.role === start.role && hasBody(item));
      if (!original() && Number.isFinite(start.top)) {
        host.scrollTo({ top: start.top, behavior: "instant" });
        await waitForWindow(scope.root, signal, 220);
        view = viewport(scope);
      }
      const first = original();
      if (!first || view.host !== host || signal.aborted || !active()) { stop = "original-range"; return result(); }
      if (!view.visible.includes(first)) {
        host.scrollTo({ top: host.scrollTop + first.element.getBoundingClientRect().top - viewOf(host).top, behavior: "instant" });
        await waitForWindow(scope.root, signal, 150);
        view = viewport(scope);
      }
      const from = view.entries.indexOf(original());
      const last = view.entries.indexOf(view.visible.at(-1));
      if (from < 0 || last < from || view.host !== host || signal.aborted || !active()) { stop = "original-range"; return result(); }
      merge(sample(view.entries.slice(from, last + 1)));
    } else if (resume) {
      for (let attempt = 0; attempt < 2 && !signal.aborted && active(); attempt++) {
        const matched = view.entries.slice(-70).filter(({ id }) => id && resume.ids.includes(id));
        const candidate = matched.at(-1);
        if (candidate) {
          // Read the mounted suffix only. If it does not reach the newest edge,
          // the forward sweep below checks further windows from this position.
          joinAt = candidate.id;
          const from = view.entries.indexOf(candidate);
          merge(sample(view.entries.slice(from)));
          const declared = declaredCount(scope, view.entries);
          const last = rows.get(ordered.at(-1));
          if (!stop && declared && last?.index === declared - 1 && hasBody(last) && !last.pending &&
              !["streaming", "incomplete"].includes(last.replyStatus)) {
            verified = true;
            return result();
          }
          if (!view.visible.some(item => item.id === candidate.id) && position(host).end > host.scrollTop + 3) {
            host.scrollTo({ top: position(host).end, behavior: "instant" });
            steps++;
            await waitForWindow(scope.root, signal, 150);
          }
          break;
        }
        const { current, end } = position(host);
        if (attempt || end <= current + 3) break;
        host.scrollTo({ top: end, behavior: "instant" });
        steps++;
        await waitForWindow(scope.root, signal, 135);
        if (signal.aborted || !active()) break;
        view = viewport(scope);
        if (view.host !== host) { stop = "layout"; break; }
      }
      if (!joinAt) { stop ||= signal.reason || "checkpoint"; return result(); }
    } else {
      const fresh = inspect(scope, view);
      const same = fresh && fresh.first.role === selection.first.role && fresh.first.text === selection.first.text &&
        (selection.first.id ? fresh.first.id === selection.first.id : fresh.first.element === selection.first.element);
      if (!same) { stop = "start-changed"; return result(); }
      const from = view.entries.findIndex(item => item.element === fresh.first.element);
      const last = view.entries.findIndex(item => item.element === view.visible.at(-1)?.element);
      if (from < 0 || last < from) { stop = "start-changed"; return result(); }
      merge(sample(view.entries.slice(from, last + 1)));
    }

    while (!stop && active() && !signal.aborted && steps < maxSteps && performance.now() < deadline) {
      if (supplement) {
        const tail = rows.get(ordered.at(-1));
        if (atTarget(tail)) {
          verified = supplementEnd(tail);
          if (!verified) stop = "latest-unverified";
          break;
        }
      }
      const { current, end } = position(host);
      if (end <= current + 3) {
        await waitForWindow(scope.root, signal, 150);
        if (signal.aborted || !active()) break;
        view = viewport(scope);
        if (view.host !== host) { stop = "layout"; break; }
        const joined = merge(sample(view.visible));
        if (joined === undefined) { stop = "gap"; break; }
        if (position(host).end > host.scrollTop + 3) continue;
        const tail = rows.get(ordered.at(-1));
        verified = supplement ? supplementEnd(tail) : latestEvidence(scope, view, tail);
        if (!verified) stop = "latest-unverified";
        break;
      }
      const previous = view;
      const tailId = ordered.at(-1);
      const sequential = previous.visible.every(numbered);
      const height = Math.min(host.clientHeight, innerHeight);
      let virtualStep;
      let mode = slowSteps ? cautious : stableSteps >= 5 && sequential ? fast : stableSteps >= 2 ? steady : normal;
      if (stableVirtual && !slowSteps) {
        const overlapEdge = previous.visible.at(sequential ? -1 : -2)?.element.getBoundingClientRect().bottom ?? 0;
        const surface = Math.min(height, previous.height);
        const room = Math.floor(overlapEdge - Math.max(0, viewOf(host).top) - 4);
        const bounded = Math.min(Math.floor(surface * virtualSteady.ratio), room);
        mode = stableSteps >= 3 && bounded >= surface * steady.ratio ? virtualSteady : normal;
        if (mode === virtualSteady) virtualStep = bounded;
      }
      const expanded = mode.ratio > normal.ratio;
      const visibleHeight = expanded ? Math.min(height, previous.height) : height;
      const step = Math.max(12, virtualStep ?? Math.floor(visibleHeight * mode.ratio));
      const goal = Math.min(end, current + step);
      host.scrollTo({ top: goal, behavior: "instant" });
      steps++;
      const settled = adaptiveWaiting ?
        await waitForWindow(scope.root, signal, mode.min, 370, mode.quiet, expanded) :
        await waitForWindow(scope.root, signal);
      if (signal.aborted || !active()) break;
      view = viewport(scope);
      if (view.host !== host || !host.isConnected) { stop = "layout"; break; }
      let evidence = windowEvidence(previous, view, tailId);
      const geometryStable = () => Math.abs(position(host).end - end) <= 3 &&
        Math.abs(host.scrollTop - goal) <= 3 && Math.abs(view.height - previous.height) <= 1;
      const missingFrontier = () => (stableVirtual || evidence.virtual) && position(host).end > host.scrollTop + 3 &&
        shortVirtualWindow(view);
      let recovered = false;
      // Do not merge a fast window until its overlap, render and geometry are checked.
      if (missingFrontier() || (expanded && (!settled || !evidence.continuous || evidence.virtual !== stableVirtual || !geometryStable()))) {
        recovered = true;
        await waitForWindow(scope.root, signal, 220);
        if (signal.aborted || !active()) break;
        view = viewport(scope);
        if (view.host !== host || !host.isConnected) { stop = "layout"; break; }
        evidence = windowEvidence(previous, view, tailId);
        // The old coordinate is safe to use only when the scroll range and viewport still agree.
        if ((missingFrontier() || (expanded && (!evidence.continuous || evidence.virtual !== stableVirtual || !geometryStable()))) &&
            steps + 1 < maxSteps &&
            performance.now() < deadline && Math.abs(position(host).end - end) <= 3 &&
            Math.abs(view.height - previous.height) <= 1) {
          host.scrollTo({ top: current, behavior: "instant" });
          steps++;
          await waitForWindow(scope.root, signal, 150);
          if (signal.aborted || !active()) break;
          view = viewport(scope);
          if (view.host !== host || !host.isConnected) { stop = "layout"; break; }
          // Prove the old edge is back before another forward step.
          if (!view.visible.some(row => row.id === tailId && hasBody(row)) || Math.abs(host.scrollTop - current) > 3) {
            stop = "gap";
            break;
          }
          const smaller = Math.max(12, Math.floor(height * 0.45));
          host.scrollTo({ top: Math.min(end, current + smaller), behavior: "instant" });
          steps++;
          await waitForWindow(scope.root, signal, 220);
          if (signal.aborted || !active()) break;
          view = viewport(scope);
          if (view.host !== host || !host.isConnected) { stop = "layout"; break; }
          evidence = windowEvidence(previous, view, tailId);
        }
      }
      let joined = merge(sample(view.visible));
      if (joined === undefined) {
        recovered = true;
        await waitForWindow(scope.root, signal, 220);
        if (signal.aborted || !active()) break;
        view = viewport(scope);
        if (view.host !== host) { stop = "layout"; break; }
        joined = merge(sample(view.visible));
        if (joined === undefined) { stop = "gap"; break; }
      }
      if (joined && settled && evidence.continuous && geometryStable() && !recovered) {
        stableSteps = evidence.virtual === stableVirtual ? stableSteps + 1 : 1;
        slowSteps = Math.max(0, slowSteps - 1);
      } else {
        stableSteps = 0;
        slowSteps = recovered || !settled ? 2 : Math.max(0, slowSteps - 1);
      }
      stableVirtual = evidence.virtual;
      stalled = host.scrollTop <= current + 2 && !joined ? stalled + 1 : 0;
      if (stalled >= 3) stop = "stalled";
    }
    if (signal.aborted) stop = signal.reason;
    else if (!active()) stop = "scope-changed";
    else if (!verified && !stop) stop = "budget";
    return result();
  }

  globalThis.thinkLineRangeReader = { inspect, collect, viewport };
})();
