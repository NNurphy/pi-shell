// Shared DOM, storage, clipboard, path, and client-scoped fetch utilities.

const PROP_ATTRS = new Set([
  "id",
  "type",
  "title",
  "href",
  "rel",
  "src",
  "alt",
  "placeholder",
  "value",
  "rows",
  "tabIndex",
  "hidden",
  "disabled",
  "wrap",
  "spellcheck",
]);

export function $(id, root = document) {
  return root.getElementById ? root.getElementById(id) : root.querySelector(`#${id}`);
}

export function el(tag, className, text, attrs) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined) continue;
      if (k === "dataset" && v && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (PROP_ATTRS.has(k)) {
        node[k] = v;
      } else if (v !== false && v !== null) {
        if (typeof node.setAttribute === "function") node.setAttribute(k, v === true ? "" : String(v));
        else node[k] = v;
      }
    }
  }
  return node;
}

export function samePath(a, b) {
  const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

export function formatModelBadge(provider, modelId) {
  const id = String(modelId ?? "").trim();
  const prov = String(provider ?? "").trim();
  if (!id && !prov) return null;
  if (id.includes("/")) {
    const parts = id.split("/");
    return { label: parts.slice(1).join("/") || id, full: id };
  }
  return { label: id || prov, full: prov && id ? `${prov}/${id}` : (id || prov) };
}

export function isAgyModel(model) {
  const text = typeof model === "string"
    ? model
    : `${model?.provider ?? ""} ${model?.id ?? ""} ${model?.api ?? ""}`;
  return /(?:^|[\s/])ext-provider(?:-acp)?(?:$|[\s/:-])/i.test(text);
}

export function apiFetch(clientId, url, init = {}) {
  const headers = new Headers(init.headers || undefined);
  if (clientId) headers.set("X-Pi-Shell-Client", clientId);
  return fetch(url, { ...init, headers });
}

export async function copyText(text) {
  const value = String(text ?? "");
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function readStorage(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function writeStorage(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}
