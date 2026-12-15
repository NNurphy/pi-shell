// pi-shell bridge · on-demand MCP config, glob rules & temporary agentDir shim
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteJsonSync } from "./json-store.mjs";

export const SHELL_MCP_CONFIG_FILE = "pi-shell-mcp.json";
export const emptyShellMcpConfig = () => ({ default: [], rules: [] });

export function shellMcpConfigPath(agentDir, env = process.env) {
  const raw = String(env.PI_SHELL_MCP_CONFIG || "").trim();
  return raw ? path.resolve(raw) : path.join(agentDir, SHELL_MCP_CONFIG_FILE);
}

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isServerName = (v) => typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v);

export function validateShellMcpConfig(input) {
  if (!isRecord(input)) return { ok: false, error: "配置必须是对象（{default, rules}）" };
  const out = emptyShellMcpConfig();
  if (input.default !== undefined) {
    if (!Array.isArray(input.default)) return { ok: false, error: "default 必须是 server 名数组" };
    for (const name of input.default) if (!isServerName(name)) return { ok: false, error: `default 含非法 server 名：${JSON.stringify(name)}` };
    out.default = [...new Set(input.default)];
  }
  if (input.rules !== undefined) {
    if (!Array.isArray(input.rules)) return { ok: false, error: "rules 必须是数组" };
    out.rules = [];
    for (let i = 0; i < input.rules.length; i++) {
      const rule = input.rules[i];
      if (!isRecord(rule)) return { ok: false, error: `rules[${i}] 必须是对象（{cwd, servers}）` };
      if (typeof rule.cwd !== "string" || !rule.cwd.trim()) return { ok: false, error: `rules[${i}].cwd 必须是非空字符串` };
      if (!Array.isArray(rule.servers)) return { ok: false, error: `rules[${i}].servers 必须是 server 名数组` };
      for (const name of rule.servers) if (!isServerName(name)) return { ok: false, error: `rules[${i}].servers 含非法 server 名：${JSON.stringify(name)}` };
      out.rules.push({ cwd: rule.cwd, servers: [...new Set(rule.servers)] });
    }
  }
  if (input.servers !== undefined) {
    if (!isRecord(input.servers)) return { ok: false, error: "servers 必须是对象" };
    out.servers = input.servers;
  }
  return { ok: true, config: out };
}

export function loadShellMcpConfig(filePath) {
  if (!fs.existsSync(filePath)) return { config: emptyShellMcpConfig(), path: filePath, exists: false, error: null };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(filePath, "utf8")); } catch (err) {
    return { config: emptyShellMcpConfig(), path: filePath, exists: true, error: `JSON 解析失败：${err.message}` };
  }
  try {
    const checked = validateShellMcpConfig(parsed);
    return checked.ok
      ? { config: checked.config, path: filePath, exists: true, error: null }
      : { config: emptyShellMcpConfig(), path: filePath, exists: true, error: checked.error };
  } catch (err) {
    return { config: emptyShellMcpConfig(), path: filePath, exists: true, error: err.message };
  }
}

export function writeShellMcpConfig(filePath, config) {
  const checked = validateShellMcpConfig(config);
  if (!checked.ok) throw new Error(checked.error);
  atomicWriteJsonSync(filePath, checked.config);
  return checked.config;
}

export function globToRegExp(pattern) {
  let re = "";
  for (const ch of String(pattern ?? "").replace(/\\/g, "/")) {
    if (ch === "*") re += "[\\s\\S]*";
    else if (ch === "?") re += "[\\s\\S]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

export const matchGlob = (pattern, value) => globToRegExp(pattern).test(String(value ?? "").replace(/\\/g, "/"));

export function matchRule(cwd, rules = []) {
  const target = String(cwd ?? "");
  if (!target) return null;
  return rules.find((r) => r && typeof r.cwd === "string" && matchGlob(r.cwd, target)) ?? null;
}

export function resolveMcpServers({ cwd, config, override = null, project = null } = {}) {
  const cfg = config ?? emptyShellMcpConfig();
  if (Array.isArray(override)) return { servers: [...new Set(override)], source: "override" };
  if (Array.isArray(project)) return { servers: [...new Set(project)], source: "project" };
  const rule = matchRule(cwd, cfg.rules);
  if (rule) return { servers: [...new Set(rule.servers)], source: "rule" };
  return { servers: [...new Set(cfg.default ?? [])], source: "default" };
}

export function listAvailableServers(agentDir) {
  const file = path.join(agentDir, "mcp.json");
  if (!fs.existsSync(file)) return { servers: [], error: null, path: file };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); } catch (err) {
    return { servers: [], error: `mcp.json 解析失败：${err.message}`, path: file };
  }
  const map = isRecord(parsed?.mcpServers) ? parsed.mcpServers : {};
  const servers = Object.entries(map).filter(([n]) => isServerName(n)).map(([name, e]) => ({
    name,
    description: typeof e?.description === "string" ? e.description : "",
    enabledByDefault: e?.enabled !== false,
    transport: e?.url ? "http" : "stdio",
  }));
  return { servers, error: null, path: file };
}

const safeClientTag = (client) => String(client || "engine").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);

export function createMcpShim({ agentDir, servers, client = "engine", tmpRoot = null, log = () => {} }) {
  const wanted = [...new Set(servers ?? [])];
  const byName = new Map(listAvailableServers(agentDir).servers.map((s) => [s.name, s]));
  const kept = wanted.filter((n) => byName.has(n)), unknown = wanted.filter((n) => !byName.has(n));
  if (unknown.length) log("warn", "mcp_shim_unknown_server", { client, unknown });
  const root = tmpRoot || path.join(os.tmpdir(), "pi-shell-mcp");
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, `${safeClientTag(client)}-`));
  for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
    if (entry.name === "mcp.json") continue;
    const target = path.join(agentDir, entry.name), link = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) fs.symlinkSync(target, link, "junction");
      else if (entry.isFile()) fs.copyFileSync(target, link);
      else log("warn", "mcp_shim_skip_entry", { client, name: entry.name });
    } catch (err) {
      log("warn", "mcp_shim_link_failed", { client, name: entry.name, reason: err?.code || err?.message });
    }
  }
  const realMcp = JSON.parse(fs.readFileSync(path.join(agentDir, "mcp.json"), "utf8"));
  const all = isRecord(realMcp?.mcpServers) ? realMcp.mcpServers : {};
  const mcpServers = {};
  for (const name of kept) {
    if (!isRecord(all[name])) continue;
    const entry = { ...all[name] };
    delete entry.enabled;
    mcpServers[name] = entry;
  }
  const generated = { ...(realMcp.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: realMcp.autoEnableCodemode }), mcpServers };
  fs.writeFileSync(path.join(dir, "mcp.json"), `${JSON.stringify(generated, null, 2)}\n`, "utf8");
  const cleanup = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) {
      log("warn", "mcp_shim_cleanup_failed", { client, dir, reason: err?.code || err?.message });
    }
  };
  return { dir, servers: kept, cleanup };
}
