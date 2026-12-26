// Streaming event → transcript state (pure data, zero DOM; O(1) text_delta fast path).

export function createTranscript() {
  const items = [];
  let counter = 0;
  let current = null;
  const textBlocks = new Map();
  const textOrder = [];
  let thinkingItem = null;
  let compactingItem = null;
  const toolsById = new Map();
  const toolItems = new Map();
  const touch = new Set();

  const add = (kind, text = "", extra = {}) => {
    const item = { key: `i${++counter}`, kind, text, ...extra };
    items.push(item);
    touch.add(item);
    return item;
  };
  const resetBlocks = () => { textBlocks.clear(); textOrder.length = 0; };
  const cover = (item, text) => { if (item) { item.text = text; touch.add(item); } };

  function ensureBlockIndex(ci) {
    if (textBlocks.has(ci)) return;
    textBlocks.set(ci, "");
    let pos = textOrder.length;
    while (pos > 0 && textOrder[pos - 1] > ci) pos -= 1;
    textOrder.splice(pos, 0, ci);
  }

  function joinTextBlocks() {
    if (textOrder.length === 1) return textBlocks.get(textOrder[0]) || "";
    let out = "";
    for (let i = 0; i < textOrder.length; i += 1) out += textBlocks.get(textOrder[i]) || "";
    return out;
  }

  return {
    items,

    dropThinking(msgKey) {
      if (!msgKey) return [];
      const dropped = items.filter((it) => it.kind === "thinking" && it.msgKey === msgKey);
      for (const it of dropped) { const idx = items.indexOf(it); if (idx >= 0) items.splice(idx, 1); }
      return dropped;
    },

    addUser: (text) => add("user", text, { local: true, timestamp: Date.now() }),
    addNotice: (text) => add("notice", text),

    apply(event) {
      touch.clear();
      if (!event || typeof event !== "object") return { changed: [] };
      const type = event.type;

      if (type === "message_start") {
        const role = event.message?.role;
        const rawTs = event.message?.timestamp ?? event.timestamp;
        const ts = rawTs ?? Date.now();
        if (role === "assistant") {
          current = add("assistant", "", { startedAt: performance.now(), timestamp: ts });
          resetBlocks();
          thinkingItem = null;
        } else if (role === "user") {
          const text = messageText(event.message);
          const last = items[items.length - 1];
          if (last?.kind === "user" && last.local && last.text === text) {
            last.local = false;
            if (rawTs != null) last.timestamp = rawTs;
          } else if (text) add("user", text, { timestamp: ts });
        }
      } else if (type === "message_update") {
        const aev = event.assistantMessageEvent;
        if (!aev) return { changed: [] };
        const ci = aev.contentIndex ?? 0;
        if (aev.type === "text_start") {
          ensureBlockIndex(ci);
          textBlocks.set(ci, "");
        } else if (aev.type === "text_delta") {
          const delta = aev.delta ?? "";
          if (textOrder.length === 1 && textOrder[0] === ci) {
            const next = (textBlocks.get(ci) || "") + delta;
            textBlocks.set(ci, next);
            cover(current, next);
          } else {
            ensureBlockIndex(ci);
            textBlocks.set(ci, (textBlocks.get(ci) || "") + delta);
            cover(current, joinTextBlocks());
          }
        } else if (aev.type === "text_end") {
          ensureBlockIndex(ci);
          textBlocks.set(ci, aev.content ?? "");
          cover(current, joinTextBlocks());
        } else if (aev.type === "thinking_start") {
          thinkingItem = add("thinking", "", { msgKey: current?.key ?? null });
        } else if (aev.type === "thinking_delta" || aev.type === "thinking_end") {
          if (!thinkingItem) thinkingItem = add("thinking", "", { msgKey: current?.key ?? null });
          thinkingItem.text = aev.type === "thinking_delta" ? thinkingItem.text + (aev.delta ?? "") : (aev.content ?? thinkingItem.text);
          touch.add(thinkingItem);
        } else if (aev.type === "toolcall_start") {
          const id = aev.id ?? null;
          if (!id || !toolsById.has(id)) {
            const item = add("tool", "", { toolName: aev.toolName ?? "tool", toolCallId: id, status: "调用中", startedAt: performance.now(), depth: 0, childCount: 0 });
            if (id) { toolsById.set(id, item); toolItems.set(id, item); }
          }
        } else if (aev.type === "toolcall_end") {
          const tc = aev.toolCall;
          const item = tc?.id ? toolsById.get(tc.id) : null;
          if (item && tc.name) { item.toolName = tc.name; item.args = tc.arguments ?? item.args; touch.add(item); }
        }
      } else if (type === "message_end") {
        if (event.message?.role === "assistant") {
          if (!current) current = add("assistant", "");
          cover(current, messageText(event.message));
          resetBlocks();
          thinkingItem = null;
        }
      } else if (type === "tool_execution_start") {
        const id = event.toolCallId ?? null;
        let item = id ? toolsById.get(id) : null;
        if (!item) {
          item = add("tool", "", { toolName: event.toolName ?? "tool", toolCallId: id, depth: 0, childCount: 0 });
          if (id) { toolsById.set(id, item); toolItems.set(id, item); }
        }
        item.toolName = event.toolName ?? item.toolName ?? "tool";
        item.args = event.args ?? item.args;
        item.status = "运行中";
        if (item.startedAt == null) item.startedAt = performance.now();
        item.durationMs = null;
        const parentId = event.parentToolCallId ?? null;
        item.parentToolCallId = parentId;
        if (parentId) {
          const parent = toolItems.get(parentId) ?? toolsById.get(parentId) ?? null;
          item.depth = Math.min(2, (parent?.depth ?? 0) + 1);
          item.parentKey = parent?.key ?? null;
          if (parent) { parent.childCount = (parent.childCount ?? 0) + (item.countedChild ? 0 : 1); item.countedChild = true; touch.add(parent); }
        } else item.depth = 0;
        touch.add(item);
      } else if (type === "tool_execution_end") {
        const id = event.toolCallId ?? null;
        const item = id ? (toolsById.get(id) ?? toolItems.get(id)) : null;
        if (item?.kind === "tool") {
          const hasEvtMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs);
          Object.assign(item, {
            status: event.isError ? "失败" : "完成",
            isError: event.isError === true,
            text: summarizeToolResult(event.result),
            durationMs: hasEvtMs ? event.durationMs : item.startedAt != null ? performance.now() - item.startedAt : null,
            durationSource: hasEvtMs ? "event" : "local",
            finishedAt: performance.now(),
          });
          touch.add(item);
          if (id) toolsById.delete(id);
        }
      } else if (type === "compaction_start") {
        const reason = String(event.reason || "auto");
        const text = reason === "manual"
          ? "正在手动压缩上下文…"
          : reason === "overflow"
            ? "上下文溢出，正在自动压缩…"
            : "正在自动压缩上下文…";
        if (compactingItem && items.includes(compactingItem)) {
          compactingItem.text = text;
          compactingItem.compacting = true;
          if (compactingItem.startedAt == null) compactingItem.startedAt = performance.now();
          touch.add(compactingItem);
        } else {
          compactingItem = add("notice", text, { compacting: true, startedAt: performance.now() });
        }
      } else if (type === "compaction_end") {
        const text = event.aborted === true
          ? "已中止上下文压缩"
          : event.errorMessage
            ? `上下文压缩失败：${event.errorMessage}`
            : "上下文压缩完成";
        if (compactingItem && items.includes(compactingItem)) {
          compactingItem.text = text;
          compactingItem.compacting = false;
          touch.add(compactingItem);
        } else {
          add("notice", text, { compacting: false });
        }
        compactingItem = null;
      }
      return { changed: [...touch] };
    },
  };
}

export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const b of content) if (b?.type === "text" && typeof b.text === "string") out += b.text;
  return out;
}

function summarizeToolResult(result) {
  const content = result?.content;
  if (!Array.isArray(content)) return "";
  const text = content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
