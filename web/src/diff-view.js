// pi-shell · 轻量只读 Git Diff 解析与渲染（零外部依赖，支持 unified diff 与未跟踪新文件预览）

const DIFF_MAX_RENDER_LINES = 1500;

export function parseUnifiedPatch(patchText) {
  const files = [];
  const lines = String(patchText ?? "").replace(/\r\n/g, "\n").split("\n");
  let cur = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      cur = {
        path: m ? m[2] : line.slice(11),
        kind: "M",
        additions: 0,
        deletions: 0,
        rows: [],
      };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("new file mode ")) { cur.kind = "A"; continue; }
    if (line.startsWith("deleted file mode ")) { cur.kind = "D"; continue; }
    if (line.startsWith("rename to ")) { cur.path = line.slice(10); continue; }
    if (line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("old mode ") || line.startsWith("new mode ") || line.startsWith("rename from ") || line.startsWith("similarity index ")) continue;
    if (line.startsWith("Binary files ")) {
      cur.binary = true;
      cur.rows.push({ type: "hunk", oldNo: "", newNo: "", sig: "", text: line });
      continue;
    }
    if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldLine = m ? Number(m[1]) : 1;
      newLine = m ? Number(m[2]) : 1;
      cur.rows.push({ type: "hunk", oldNo: "…", newNo: "…", sig: "", text: line });
      continue;
    }
    if (!cur.rows.length && line === "") continue;
    if (line.startsWith("+")) {
      cur.additions += 1;
      cur.rows.push({ type: "add", oldNo: "", newNo: newLine++, sig: "+", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      cur.deletions += 1;
      cur.rows.push({ type: "del", oldNo: oldLine++, newNo: "", sig: "−", text: line.slice(1) });
    } else if (line.startsWith("\\")) {
      cur.rows.push({ type: "hunk", oldNo: "", newNo: "", sig: "", text: line });
    } else {
      cur.rows.push({ type: "ctx", oldNo: oldLine++, newNo: newLine++, sig: " ", text: line.startsWith(" ") ? line.slice(1) : line });
    }
  }
  return files;
}

export function buildDiffEntries(data) {
  const byPath = new Map();
  for (const f of parseUnifiedPatch(data?.patch)) {
    byPath.set(f.path, f);
  }
  for (const u of data?.untracked ?? []) {
    if (!u?.path || byPath.has(u.path)) continue;
    const rawLines = u.content ? String(u.content).replace(/\r\n/g, "\n").split("\n") : [];
    const clipped = rawLines.length > DIFF_MAX_RENDER_LINES ? rawLines.slice(0, DIFF_MAX_RENDER_LINES) : rawLines;
    const rows = u.binary
      ? [{ type: "hunk", oldNo: "", newNo: "", sig: "", text: "二进制新文件（不支持文本预览）" }]
      : u.truncated
        ? [{ type: "hunk", oldNo: "", newNo: "", sig: "", text: `新文件较大（${u.bytes} 字节），已跳过全文预览` }]
        : [
            { type: "hunk", oldNo: "", newNo: "", sig: "", text: "新文件（未跟踪，支持预览）" },
            ...clipped.map((text, idx) => ({ type: "add", oldNo: "", newNo: idx + 1, sig: "+", text })),
            ...(rawLines.length > DIFF_MAX_RENDER_LINES ? [{ type: "hunk", oldNo: "", newNo: "", sig: "", text: `… 已截断（共 ${rawLines.length} 行）` }] : []),
          ];
    byPath.set(u.path, {
      path: u.path,
      kind: "U",
      additions: u.binary || u.truncated ? null : rawLines.length,
      deletions: 0,
      rows,
      untracked: true,
    });
  }
  for (const st of data?.status ?? []) {
    const p = String(st?.path || "").replace(/^"|"$/g, "").split(" -> ").pop();
    if (!p || byPath.has(p)) continue;
    const code = String(st?.code || "").trim();
    const kind = code === "??" ? "U" : code.includes("A") ? "A" : code.includes("D") ? "D" : "M";
    byPath.set(p, { path: p, kind, additions: null, deletions: null, rows: [] });
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

const KIND_META = {
  M: { label: "修改", cls: "is-m" },
  A: { label: "新增", cls: "is-a" },
  D: { label: "删除", cls: "is-d" },
  U: { label: "新文件", cls: "is-a" },
};

export function renderDiffView(container, data, el) {
  if (data?.available === false) {
    container.appendChild(el("div", "panel-error", `当前目录不是 Git 仓库：${data.cwd || "—"}`, { "data-role": "git-diff-unavailable" }));
    return;
  }
  const entries = buildDiffEntries(data);
  if (!entries.length) {
    container.appendChild(el("div", "changes-empty", "工作区干净，没有未提交改动", { "data-role": "git-diff-clean" }));
    return;
  }

  let totalAdd = 0, totalDel = 0;
  for (const f of entries) {
    if (Number.isFinite(f.additions)) totalAdd += f.additions;
    if (Number.isFinite(f.deletions)) totalDel += f.deletions;
  }

  const toolbar = el("div", "diff-toolbar", null, { "data-role": "git-diff-toolbar" });
  const stats = el("div", "diff-stats");
  stats.append(
    el("span", "", `${entries.length} 个文件`),
    el("span", "stat-add", `+${totalAdd}`),
    el("span", "stat-del", `−${totalDel}`),
  );
  const toggleAllBtn = el("button", "diff-toggle-all", "全部折叠", { type: "button", "data-role": "diff-toggle-all" });
  toolbar.append(stats, el("span", "grow"), toggleAllBtn);
  container.appendChild(toolbar);

  if (data.truncated) {
    container.appendChild(el("div", "panel-note", "改动体积较大（>2MiB），部分 patch 已截断。", { "data-role": "git-diff-truncated" }));
  }

  const cards = [];
  const syncToggleLabel = () => {
    const anyOpen = cards.some((c) => c.classList.contains("is-open"));
    toggleAllBtn.textContent = anyOpen ? "全部折叠" : "全部展开";
  };

  const renderTable = (wrap, rows) => {
    if (!rows.length) {
      wrap.appendChild(el("div", "panel-note diff-empty-note", "暂无行级文本改动（可能是暂存区改动、目录或二进制文件）"));
      return;
    }
    const table = el("table", "diff-table");
    const tbody = el("tbody");
    const clipped = rows.length > DIFF_MAX_RENDER_LINES ? rows.slice(0, DIFF_MAX_RENDER_LINES) : rows;
    for (const r of clipped) {
      const tr = el("tr", `diff-row is-${r.type}`);
      tr.append(
        el("td", "diff-ln", String(r.oldNo ?? "")),
        el("td", "diff-ln", String(r.newNo ?? "")),
        el("td", "diff-sig", r.sig || ""),
        el("td", "diff-code", r.text ?? ""),
      );
      tbody.appendChild(tr);
    }
    if (rows.length > DIFF_MAX_RENDER_LINES) {
      const tr = el("tr", "diff-row is-hunk");
      tr.append(el("td", "diff-ln", ""), el("td", "diff-ln", ""), el("td", "diff-sig", ""), el("td", "diff-code", `… 已截断，仅显示前 ${DIFF_MAX_RENDER_LINES} 行（共 ${rows.length} 行）`));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
  };

  entries.forEach((file, idx) => {
    const meta = KIND_META[file.kind] || KIND_META.M;
    const defaultOpen = idx < 2;
    const card = el("div", `diff-file${defaultOpen ? " is-open" : ""}`, null, {
      "data-role": "git-status-row",
      "data-path": file.path,
      "data-kind": file.kind,
    });
    const head = el("button", "diff-file-head", null, { type: "button", "aria-expanded": defaultOpen ? "true" : "false" });
    const caret = el("span", "diff-caret", "›", { "aria-hidden": "true" });
    const badge = el("span", `diff-badge ${meta.cls}`, meta.label);
    const pathEl = el("span", "diff-path", file.path, { title: file.path });
    const nums = el("span", "diff-nums");
    if (file.additions != null) nums.appendChild(el("span", "stat-add", `+${file.additions}`));
    if (file.deletions != null && file.deletions > 0) nums.appendChild(el("span", "stat-del", `−${file.deletions}`));
    head.append(caret, badge, pathEl, nums);

    const wrap = el("div", "diff-table-wrap", null, { hidden: !defaultOpen });
    if (defaultOpen) { wrap.dataset.rendered = "1"; renderTable(wrap, file.rows); }

    head.addEventListener("click", () => {
      const open = !card.classList.contains("is-open");
      card.classList.toggle("is-open", open);
      head.setAttribute("aria-expanded", open ? "true" : "false");
      wrap.hidden = !open;
      if (open && !wrap.dataset.rendered) {
        wrap.dataset.rendered = "1";
        renderTable(wrap, file.rows);
      }
      syncToggleLabel();
    });

    card.append(head, wrap);
    cards.push(card);
    container.appendChild(card);
  });

  toggleAllBtn.addEventListener("click", () => {
    const openAll = cards.some((c) => !c.classList.contains("is-open"));
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const head = card.firstChild;
      const wrap = card.lastChild;
      card.classList.toggle("is-open", openAll);
      head.setAttribute("aria-expanded", openAll ? "true" : "false");
      wrap.hidden = !openAll;
      if (openAll && !wrap.dataset.rendered) {
        wrap.dataset.rendered = "1";
        renderTable(wrap, entries[i].rows);
      }
    }
    syncToggleLabel();
  });
  syncToggleLabel();
}
