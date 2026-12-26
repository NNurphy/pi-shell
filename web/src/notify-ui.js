// Settings 3-tab controller: appearance prefs, webhook notifications, and mobile PWA.
import { $, copyText } from "./dom.js";

const VALID_TABS = new Set(["prefs", "notify", "pwa"]);
const TAILSCALE_CMD = "tailscale serve --bg 7788";

function fmtDeliveryTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function clampNum(raw, fallback, min = 0, max = 3600) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

async function defaultFetchJson(url, init = {}) {
  const res = await fetch(url, { cache: "no-store", ...init });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

export function createSettingsModal({
  root = $("settings"),
  toast = () => {},
  fetchJson = defaultFetchJson,
  onClose = null,
  onConfigChange = null,
} = {}) {
  if (!root) {
    return {
      open: () => {},
      close: () => {},
      setTab: () => {},
      isOpen: () => false,
      getConfig: () => null,
      refreshConfig: async () => null,
    };
  }

  let activeTab = "prefs";
  let loadedOnce = false;
  let loading = false;
  let saving = false;
  let testing = false;
  let currentConfig = null;
  let deferredInstallPrompt = null;

  const tabButtons = [...root.querySelectorAll("[data-settings-tab]")];
  const panes = [...root.querySelectorAll("[data-settings-pane]")];

  const notifyEnabled = $("notify-enabled", root);
  const notifyProvider = $("notify-provider", root);
  const notifyUrl = $("notify-url", root);
  const notifyBaseUrl = $("notify-base-url", root);
  const notifyUseOrigin = $("notify-use-origin", root);
  const notifyEvComplete = $("notify-ev-complete", root);
  const notifyEvInput = $("notify-ev-input", root);
  const notifyEvError = $("notify-ev-error", root);
  const notifyMinSec = $("notify-min-sec", root);
  const notifyCooldownSec = $("notify-cooldown-sec", root);
  const notifyStatus = $("notify-status", root);
  const notifyTestBtn = $("notify-test", root);
  const notifySaveBtn = $("notify-save", root);

  const pwaStatus = $("pwa-status", root);
  const pwaInstallBtn = $("pwa-install-btn", root);
  const pwaCopyCmdBtn = $("pwa-copy-cmd", root);

  function setNotifyStatus(text, kind = "info") {
    if (!notifyStatus) return;
    notifyStatus.textContent = text || "";
    notifyStatus.dataset.kind = kind;
    notifyStatus.hidden = !text;
  }

  function renderLastDelivery(delivery) {
    if (!delivery) {
      setNotifyStatus("", "info");
      return;
    }
    const when = fmtDeliveryTime(delivery.at);
    const provider = delivery.provider ? ` · ${delivery.provider}` : "";
    if (delivery.ok) {
      setNotifyStatus(`最近推送成功（${when}${provider}）`, "ok");
    } else {
      const reason = delivery.error || (delivery.status ? `HTTP ${delivery.status}` : "未知错误");
      setNotifyStatus(`最近推送失败（${when}${provider}）：${reason}`, "error");
    }
  }

  function applyConfigToForm(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    currentConfig = cfg;
    if (notifyEnabled) notifyEnabled.checked = Boolean(cfg.enabled);
    if (notifyProvider) notifyProvider.value = cfg.provider || "auto";
    if (notifyUrl) notifyUrl.value = cfg.webhookUrl || "";
    if (notifyBaseUrl) notifyBaseUrl.value = cfg.publicBaseUrl || "";
    if (notifyEvComplete) notifyEvComplete.checked = cfg.events?.turnComplete !== false;
    if (notifyEvInput) notifyEvInput.checked = cfg.events?.needsInput !== false;
    if (notifyEvError) notifyEvError.checked = cfg.events?.error !== false;
    if (notifyMinSec) notifyMinSec.value = String(cfg.minDurationSec ?? 10);
    if (notifyCooldownSec) notifyCooldownSec.value = String(cfg.cooldownSec ?? 15);
    onConfigChange?.(cfg);
  }

  function readFormConfig() {
    return {
      enabled: Boolean(notifyEnabled?.checked),
      provider: String(notifyProvider?.value || "auto"),
      webhookUrl: String(notifyUrl?.value || "").trim(),
      publicBaseUrl: String(notifyBaseUrl?.value || "").trim(),
      events: {
        turnComplete: notifyEvComplete ? Boolean(notifyEvComplete.checked) : true,
        needsInput: notifyEvInput ? Boolean(notifyEvInput.checked) : true,
        error: notifyEvError ? Boolean(notifyEvError.checked) : true,
      },
      minDurationSec: clampNum(notifyMinSec?.value, 10, 0, 3600),
      cooldownSec: clampNum(notifyCooldownSec?.value, 15, 0, 3600),
    };
  }

  function validateClientUrl(raw, label) {
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return `${label}必须是 http:// 或 https:// 地址`;
      }
      return null;
    } catch {
      return `${label}格式不正确，请粘贴完整的 http:// 或 https:// 地址`;
    }
  }

  async function requestJson(url, init) {
    const res = await fetchJson(url, init);
    if (res && typeof res === "object" && "ok" in res && "data" in res && "status" in res) {
      return res;
    }
    return { ok: true, status: 200, data: res };
  }

  async function refreshConfig({ silent = false } = {}) {
    if (loading) return currentConfig;
    loading = true;
    try {
      const { ok, status, data } = await requestJson("/api/notifications/config", { method: "GET" });
      if (!ok) {
        const msg = data?.error?.message || `读取推送配置失败（HTTP ${status}）`;
        if (!silent) setNotifyStatus(msg, "error");
        return null;
      }
      loadedOnce = true;
      if (data?.config) applyConfigToForm(data.config);
      if (!silent) renderLastDelivery(data?.lastDelivery ?? null);
      return data?.config ?? null;
    } catch (err) {
      if (!silent) setNotifyStatus(`读取推送配置失败：${err?.message || err}`, "error");
      return null;
    } finally {
      loading = false;
    }
  }

  async function saveConfig() {
    if (saving) return;
    const payload = readFormConfig();
    if (payload.enabled && !payload.webhookUrl) {
      setNotifyStatus("启用推送时请先填写 Webhook 地址", "error");
      toast("启用推送时请先填写 Webhook 地址", "warning");
      notifyUrl?.focus();
      return;
    }
    const urlErr = validateClientUrl(payload.webhookUrl, "Webhook 地址");
    if (urlErr) {
      setNotifyStatus(urlErr, "error");
      toast(urlErr, "warning");
      return;
    }
    const baseErr = validateClientUrl(payload.publicBaseUrl, "外部访问地址");
    if (baseErr) {
      setNotifyStatus(baseErr, "error");
      toast(baseErr, "warning");
      return;
    }

    saving = true;
    if (notifySaveBtn) notifySaveBtn.disabled = true;
    setNotifyStatus("正在保存…", "info");
    try {
      const { ok, status, data } = await requestJson("/api/notifications/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!ok) {
        const msg = data?.error?.message || `保存失败（HTTP ${status}）`;
        setNotifyStatus(msg, "error");
        toast(`保存推送设置失败：${msg}`, "error");
        return;
      }
      if (data?.config) applyConfigToForm(data.config);
      setNotifyStatus(payload.enabled ? "已保存并启用 Webhook 推送" : "已保存（当前未启用推送）", "ok");
      toast("推送设置已保存", "info");
    } catch (err) {
      const msg = err?.message || String(err);
      setNotifyStatus(`保存失败：${msg}`, "error");
      toast(`保存推送设置失败：${msg}`, "error");
    } finally {
      saving = false;
      if (notifySaveBtn) notifySaveBtn.disabled = false;
    }
  }

  async function sendTest() {
    if (testing) return;
    const payload = readFormConfig();
    if (!payload.webhookUrl) {
      setNotifyStatus("请先填写 Webhook 地址再发送测试", "error");
      toast("请先填写 Webhook 地址再发送测试", "warning");
      notifyUrl?.focus();
      return;
    }
    const urlErr = validateClientUrl(payload.webhookUrl, "Webhook 地址");
    if (urlErr) {
      setNotifyStatus(urlErr, "error");
      toast(urlErr, "warning");
      return;
    }

    testing = true;
    if (notifyTestBtn) notifyTestBtn.disabled = true;
    setNotifyStatus("正在发送测试消息…", "info");
    try {
      const { ok, status, data } = await requestJson("/api/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (ok && data?.ok) {
        const dur = Number.isFinite(Number(data.durationMs)) ? ` · ${data.durationMs}ms` : "";
        setNotifyStatus(`测试推送成功（${data.provider || "webhook"}${dur}）`, "ok");
        toast("测试推送已发送", "info");
      } else {
        const reason = data?.error?.message || data?.error || `HTTP ${status}`;
        setNotifyStatus(`测试推送失败：${reason}`, "error");
        toast(`测试推送失败：${reason}`, "error");
      }
    } catch (err) {
      const msg = err?.message || String(err);
      setNotifyStatus(`测试推送失败：${msg}`, "error");
      toast(`测试推送失败：${msg}`, "error");
    } finally {
      testing = false;
      if (notifyTestBtn) notifyTestBtn.disabled = false;
    }
  }

  function updatePwaStatus() {
    if (pwaStatus) {
      const standalone = window.matchMedia?.("(display-mode: standalone)")?.matches === true || window.navigator?.standalone === true;
      const isHttps = location.protocol === "https:";
      const isLocal = location.hostname === "localhost" || location.hostname === "127.0.0.1";
      if (standalone) {
        pwaStatus.dataset.kind = "ok";
        pwaStatus.textContent = "已作为独立全屏应用运行";
      } else if (isHttps && !deferredInstallPrompt) {
        pwaStatus.dataset.kind = "ok";
        pwaStatus.textContent = "HTTPS 已就绪；若下方按钮未亮或菜单无「安装应用」，请使用 Android Chrome 或 Microsoft Edge 打开本页，点右上角 ⋮ → 安装应用";
      } else if (isHttps || isLocal) {
        pwaStatus.dataset.kind = "ok";
        pwaStatus.textContent = "HTTPS 已就绪，支持 Android 无框全屏安装";
      } else {
        pwaStatus.dataset.kind = "warning";
        pwaStatus.textContent = "当前为 HTTP 连接：手机浏览器会保留地址栏；配置 HTTPS（推荐 Tailscale Serve）后即可无框全屏安装";
      }
    }
    if (pwaInstallBtn) {
      const canPrompt = Boolean(deferredInstallPrompt);
      pwaInstallBtn.disabled = !canPrompt;
      pwaInstallBtn.title = canPrompt ? "点击将 pi-shell 安装到主屏幕" : "当前环境暂未触发浏览器安装提示（需 HTTPS 且未安装）";
    }
  }

  function setTab(tab) {
    const next = VALID_TABS.has(tab) ? tab : "prefs";
    activeTab = next;
    for (const btn of tabButtons) {
      const on = btn.dataset.settingsTab === next;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }
    for (const pane of panes) {
      const on = pane.dataset.settingsPane === next;
      pane.hidden = !on;
    }
    if (next === "notify") {
      void refreshConfig({ silent: loadedOnce && !notifyStatus?.textContent });
    } else if (next === "pwa") {
      updatePwaStatus();
    }
  }

  function open(tab = "prefs") {
    root.hidden = false;
    setTab(tab);
    if (tab !== "notify") {
      void refreshConfig({ silent: true });
    }
  }

  function close() {
    if (root.hidden) return false;
    root.hidden = true;
    onClose?.();
    return true;
  }

  for (const btn of tabButtons) {
    btn.addEventListener("click", () => setTab(btn.dataset.settingsTab));
  }

  notifyUseOrigin?.addEventListener("click", () => {
    if (location.protocol === "http:" || location.protocol === "https:") {
      if (notifyBaseUrl) notifyBaseUrl.value = location.origin;
      toast(`已填入当前地址：${location.origin}`, "info");
    } else {
      toast("当前页面不是 HTTP/HTTPS 地址", "warning");
    }
  });

  notifySaveBtn?.addEventListener("click", () => void saveConfig());
  notifyTestBtn?.addEventListener("click", () => void sendTest());

  window.addEventListener("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev;
    updatePwaStatus();
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    updatePwaStatus();
    toast("pi-shell 已安装到主屏幕", "info");
  });

  pwaInstallBtn?.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    try {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice?.outcome === "accepted") {
        toast("正在安装到主屏幕…", "info");
      }
    } catch {}
    deferredInstallPrompt = null;
    updatePwaStatus();
  });

  pwaCopyCmdBtn?.addEventListener("click", async () => {
    const ok = await copyText(TAILSCALE_CMD);
    toast(ok ? `已复制命令：${TAILSCALE_CMD}` : "复制失败，请手动复制", ok ? "info" : "warning");
  });

  // Ensure initial DOM matches default tab & PWA status.
  setTab("prefs");
  updatePwaStatus();

  return {
    open,
    close,
    setTab,
    isOpen: () => !root.hidden,
    getConfig: () => (currentConfig ? { ...currentConfig } : null),
    refreshConfig,
  };
}
