// pi-shell bridge · bind address resolution (loopback / tailscale dual-stack / LAN guard)
import os from "node:os";
import { execFileSync } from "node:child_process";

export const DEFAULT_BIND = "127.0.0.1";
export const TAILSCALE_KEYWORD = "tailscale";
export const WILDCARD_HOSTS = ["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", "[::]", "*"];

const text = (v) => String(v ?? "").trim();
export const isWildcardHost = (v) => WILDCARD_HOSTS.includes(text(v).toLowerCase());
export const isLoopbackHost = (v) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(text(v).toLowerCase());
export const resolveAllowLan = (v) => /^(1|true|yes|on)$/i.test(text(v));

export function isIpv4(value) {
  const parts = text(value).split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

export function isIpv6(value) {
  const host = text(value).replace(/^\[|\]$/g, "");
  return host.includes(":") && /^[0-9a-fA-F:.]+$/.test(host) && !host.includes(":::") && host.split(":").length >= 3;
}

export const isIpHost = (v) => isIpv4(v) || isIpv6(v);

export function isTailscaleIpv4(value) {
  if (!isIpv4(value)) return false;
  const [a, b] = text(value).split(".").map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

export function parseTailscaleIpv4(stdout) {
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim().split("%")[0].trim();
    if (isIpv4(line)) return line;
  }
  return null;
}

function scanInterfaces(note) {
  for (const [name, addresses] of Object.entries(os.networkInterfaces() || {})) {
    for (const addr of addresses || []) {
      if (addr?.family !== "IPv4" && addr?.family !== 4) continue;
      const candidate = text(addr.address);
      if (isTailscaleIpv4(candidate) || /tailscale/i.test(name)) return { ip: candidate, source: "interface", reason: null };
    }
  }
  return { ip: null, source: "none", reason: `${note}，网卡里也没有 100.64.0.0/10 地址` };
}

export function detectTailscaleIpv4(options = {}) {
  const tryExec = options.execFileSync ?? execFileSync;
  try {
    const stdout = tryExec("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 3000, windowsHide: true });
    const ip = parseTailscaleIpv4(stdout);
    return ip ? { ip, source: "tailscale-cli", reason: null } : scanInterfaces("tailscale ip -4 输出里没有 IPv4 地址");
  } catch (err) {
    return scanInterfaces(`tailscale 命令不可用（${err?.code || err?.message || "unknown"}）`);
  }
}

export function resolveBind(input = {}) {
  const requested = text(input.value), allowLan = resolveAllowLan(input.allowLan);
  const base = { requested, tailscaleIp: null, allowLan, reason: null, message: null };
  const loopback = (reason, message) => ({ ...base, ok: true, host: DEFAULT_BIND, kind: "loopback", reason, message });
  if (!requested) return { ...base, ok: true, host: DEFAULT_BIND, kind: "loopback" };

  if (requested.toLowerCase() === TAILSCALE_KEYWORD) {
    let found;
    try { found = (input.detect ?? detectTailscaleIpv4)() || {}; } catch (err) { found = { ip: null, reason: err?.message || "探测失败" }; }
    const ip = text(found.ip);
    if (!ip) {
      return loopback(
        "tailscale_not_found",
        `PI_SHELL_BIND=tailscale 但没拿到 Tailscale IPv4（${found.reason || "未知原因"}）→ 已回落 ${DEFAULT_BIND}。 检查：tailscale status 是否已登录（详见 docs/RUNBOOK.md「手机访问（Tailscale）」）。`,
      );
    }
    const legacy = isIpv4(ip) && !isTailscaleIpv4(ip);
    return {
      ...base, ok: true, host: ip, hosts: [DEFAULT_BIND, ip], kind: "tailscale", tailscaleIp: ip,
      reason: legacy ? "tailscale_ip_outside_cgnat" : null,
      message: legacy ? `Tailscale 返回的 ${ip} 不在 100.64.0.0/10 段内，请确认这是预期的地址。` : null,
    };
  }

  if (isWildcardHost(requested)) {
    if (!allowLan) {
      return {
        ...base, ok: false, host: DEFAULT_BIND, kind: "refused", reason: "wildcard_bind_refused",
        message: `拒绝启动：PI_SHELL_BIND=${requested} 会让桥监听所有网卡（含局域网/公网）。 默认不允许。手机远程访问请用 PI_SHELL_BIND=tailscale（自动取 100.x 地址，不经过公网）； 确实要暴露到局域网，请显式设置 PI_SHELL_ALLOW_LAN=1（自担风险，见 docs/RUNBOOK.md）。`,
      };
    }
    return {
      ...base, ok: true, host: requested, kind: "lan", reason: "wildcard_allowed_by_env",
      message: `PI_SHELL_ALLOW_LAN=1：绑定 ${requested}（所有网卡），任何能连到本机端口的人都能操作 pi。`,
    };
  }

  if (isLoopbackHost(requested)) return { ...base, ok: true, host: requested, kind: "loopback" };
  if (isIpHost(requested)) return { ...base, ok: true, host: requested, kind: "explicit" };
  return loopback("invalid_bind", `PI_SHELL_BIND=${requested} 既不是合法 IP 也不是 tailscale → 已回落 ${DEFAULT_BIND}。`);
}

export const bindUrl = (host, port) => `http://${String(host).includes(":") ? `[${host}]` : host}:${port}`;

export function bindHosts(bind) {
  if (!bind) return [DEFAULT_BIND];
  const hosts = Array.isArray(bind.hosts) ? bind.hosts.filter(Boolean) : [];
  return hosts.length ? [...new Set(hosts)] : [bind.host];
}

export function bindBannerLines(bind, port) {
  if (!bind || bind.kind === "loopback") return [];
  const hosts = bindHosts(bind);
  if (bind.kind === "tailscale") {
    const mobile = hosts.find((h) => !isLoopbackHost(h)) || bind.host;
    return [
      `desktop ${bindUrl(DEFAULT_BIND, port)}`,
      `mobile  ${bindUrl(mobile, port)}   （同一 tailnet，已登录 Tailscale）`,
      "同一会话勿在手机与 PC 双开（会互相抢占引擎）；关闭窗口 / Ctrl+C 即恢复不对外监听。",
      "详见 docs/RUNBOOK.md「手机访问（Tailscale）」。",
    ];
  }
  const url = bindUrl(bind.host, port);
  return [
    `bind = ${bind.host} (${bind.kind}) → ${url}`,
    `手机访问（同一 tailnet，已登录 Tailscale）: ${url}`,
    "注意：绑非回环且非 tailscale 时 127.0.0.1 不再可用；同一会话勿在手机与 PC 双开（会互相抢占引擎）。",
    "关闭窗口 / Ctrl+C 即恢复不对外监听；详见 docs/RUNBOOK.md「手机访问（Tailscale）」。",
  ];
}
