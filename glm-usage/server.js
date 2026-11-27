#!/usr/bin/env node
/**
 * GLM Coding Plan 用量看板 v2.2 — 本地服务
 *
 * 数据来源（逆向自 ZCode 桌面版，非公开 API）：
 *   Coding Plan： GET https://open.bigmodel.cn/api/monitor/usage/quota/limit
 *                 Authorization: <API Key（用户配置，优先）或 ZCode 内嵌浏览器的网页登录令牌>
 *   免费套餐：   GET https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=…&device_mid=…
 *                 Authorization: Bearer <zcodejwttoken>（~/.zcode/v2/credentials.json 就地解密）
 *
 * 仅监听 127.0.0.1；令牌只在内存中用于向上游请求，不会外泄。
 * 配置（config.json）：coding_plan_key / refresh_seconds / sample_seconds
 * 用法：node server.js [端口]   （默认 8791）
 */
"use strict";

const crypto = require("node:crypto");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");

const HOME = os.homedir();
const CRED_FILE = path.join(HOME, ".zcode/v2/credentials.json");
const TELEMETRY_FILE = path.join(HOME, ".zcode/v2/telemetry-state.json");
const EMBEDDED_COOKIE_DB = path.join(HOME, "Library/Application Support/ZCode/session/Partitions/zcode-embedded-browser/Cookies");
const CONFIG_FILE = path.join(__dirname, "config.json");   // 用户配置（权限 600）
const HISTORY_FILE = path.join(__dirname, "history.json"); // 用量历史采样（48 小时）
const PORT = Number(process.argv[2] || process.env.PORT || 8791);
const APP_VERSION = "3.18.2";

// 出网白名单：只允许这两个公网主机（http/https 且拒绝内网/环回地址）
const ALLOWED_HOSTS = new Set(["zcode.z.ai", "open.bigmodel.cn"]);

const DEFAULTS = { refresh_seconds: 30, sample_seconds: 60 };

/* ---------- 配置 ---------- */

function loadConfig() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) }; } catch { return { ...DEFAULTS }; }
}
function saveConfig(cfg) {
  // 原子写（对齐 plugin/mcp/view-store.mjs）：避免轮询读到写了一半的 JSON
  const tmp = CONFIG_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}
function configuredApiKey() {
  return String(process.env.GLM_CODING_PLAN_API_KEY || loadConfig().coding_plan_key || "").trim();
}

/* ---------- 凭据解密（与 zcode.cjs 的 enc:v1 方案一致） ---------- */

function legacyKeyCandidates() {
  const fallback = `zcode-credential-fallback:${os.platform()}:${HOME}:${os.userInfo().username}`;
  const secret = process.env.ZCODE_CREDENTIAL_SECRET;
  return [...new Set([secret || fallback, (secret || "").trim() || fallback, fallback])]
    .map((s) => crypto.createHash("sha256").update(s).digest());
}

function decryptV1(value) {
  if (!value || !value.startsWith("enc:v1:")) return value;
  const [iv, tag, ct] = value.slice("enc:v1:".length).split(".").map((x) => Buffer.from(x, "base64url"));
  for (const key of legacyKeyCandidates()) {
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
    } catch { /* 尝试下一个候选密钥 */ }
  }
  throw new Error("无法解密 credentials.json（enc:v1）");
}

function loadToken() {
  const cred = JSON.parse(fs.readFileSync(CRED_FILE, "utf8"));
  const token = decryptV1(cred["zcodejwttoken"]);
  if (!token || token.startsWith("enc:")) throw new Error("zcodejwttoken 缺失或无法解密");
  return token;
}

function loadDeviceMid() {
  return JSON.parse(fs.readFileSync(TELEMETRY_FILE, "utf8")).deviceMid;
}

// 从 ZCode 内嵌浏览器的 Cookie 库读取 bigmodel.cn 登录令牌（该库中此值为明文）。
// 进程内缓存（对齐 plugin/mcp/server.mjs 的 F1 模式）：面板按 refresh_seconds 轮询，若每次都
// 整库拷贝 Chromium Cookie DB，既浪费磁盘 I/O 也可能拷出撕裂副本。成功缓存 10 分钟、
// 失败（未登录）缓存 60 秒；上游判定令牌失效时由 fetchCodingPlan 调 invalidateCodingPlanToken() 清除。
let _codingPlanTokenMemo = null; // { at, ok, value | error }
const TOKEN_MEMO_OK_MS = 10 * 60 * 1000;
const TOKEN_MEMO_ERR_MS = 60 * 1000;
function invalidateCodingPlanToken() { _codingPlanTokenMemo = null; }
function loadCodingPlanToken() {
  if (_codingPlanTokenMemo) {
    const age = Date.now() - _codingPlanTokenMemo.at;
    if (_codingPlanTokenMemo.ok && age < TOKEN_MEMO_OK_MS) return _codingPlanTokenMemo.value;
    if (!_codingPlanTokenMemo.ok && age < TOKEN_MEMO_ERR_MS) throw new Error(_codingPlanTokenMemo.error);
  }
  try {
    const value = readCodingPlanTokenFromCookieDb();
    _codingPlanTokenMemo = { at: Date.now(), ok: true, value };
    return value;
  } catch (e) {
    _codingPlanTokenMemo = { at: Date.now(), ok: false, error: e.message };
    throw e;
  }
}
function readCodingPlanTokenFromCookieDb() {
  const { execFileSync } = require("node:child_process");
  const tmp = path.join(os.tmpdir(), `zcode-cookies-${process.pid}.db`);
  fs.copyFileSync(EMBEDDED_COOKIE_DB, tmp);
  try {
    const out = execFileSync("/usr/bin/sqlite3", [tmp,
      "select value from cookies where name='bigmodel_token_production' and host_key like '%bigmodel.cn' limit 1;",
    ], { encoding: "utf8", timeout: 5000 }).trim();
    if (!out) throw new Error("未找到网页登录令牌");
    return out;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
  }
}

/* ---------- 上游请求 ---------- */

function assertAllowedUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("仅允许 http/https");
  const h = u.hostname.toLowerCase();
  const blocked = h === "localhost" || h === "0.0.0.0" || h.endsWith(".local") ||
    /^(127\.|10\.|192\.168\.|169\.254\.|::1|fc|fd|fe80)/.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h === "";
  if (blocked || !ALLOWED_HOSTS.has(h)) throw new Error(`主机不在白名单: ${h}`);
}

function httpsGetJson(url, headers) {
  assertAllowedUrl(url);
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: "GET", timeout: 15000, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch { reject(new Error("上游响应不是合法 JSON")); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("上游请求超时")));
    req.on("error", reject);
    req.end();
  });
}

const CREDIT_WINDOW_LABELS = { "3x5": "5 小时窗口", "6x1": "每周额度" }; // unit=3(小时)×5 / unit=6(周)×1

async function fetchCodingPlan() {
  const apiKey = configuredApiKey(); // Key 优先，回退到内嵌浏览器网页登录态
  const token = apiKey || loadCodingPlanToken();
  const noCredHint = apiKey
    ? "API Key 无效或已失效（官网控制台可重新生成），请在设置里更新"
    : "未配置 API Key —— 在设置里填入 bigmodel.cn 的 API Key，或在 ZCode 内嵌浏览器登录 bigmodel.cn";
  const json = await httpsGetJson("https://open.bigmodel.cn/api/monitor/usage/quota/limit", { Authorization: token });
  if (!json.success) {
    const authRejected = json.code === 1001 || /身份验证|鉴权|令牌/.test(json.msg || "");
    if (authRejected && !apiKey) invalidateCodingPlanToken(); // 登录态可能已轮换，下次轮询重读 Cookie
    throw new Error(authRejected ? noCredHint : json.msg || `接口返回 code=${json.code}`);
  }
  const limits = (json.data?.limits || []).map((l, i) => ({
    id: "cp:" + i,
    label: CREDIT_WINDOW_LABELS[`${l.unit}x${l.number}`] || `额度窗口(${l.unit}×${l.number})`,
    total: l.usage, used: l.currentValue, remaining: l.remaining,
    percent: typeof l.percentage === "number" ? l.percentage
      : (l.usage ? Math.round((l.currentValue / l.usage) * 1000) / 10 : 0),
    reset_at: l.nextResetTime ? Math.floor(l.nextResetTime / 1000) : null,
  }));
  return { level: json.data?.level || "unknown", limits };
}

/* ZCode 按「提供方家族」分账号：balance 只返回凭据所属账号的记录（bigmodel 侧套餐在 zai 凭据下不可见），
 * 因此逐个 zai/bigmodel 家族凭据查询后按 id 合并（与 plugin/mcp/server.mjs 同口径）。 */
function loadProviderApiKeys() {
  const out = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(HOME, ".zcode/v2/config.json"), "utf8"));
    for (const [id, p] of Object.entries(cfg.provider || {})) {
      if (!/bigmodel|zai/i.test(id)) continue; // 非 zai/bigmodel 家族凭据不外送
      const key = String(p?.options?.apiKey || "").trim();
      if (!key || p?.enabled === false) continue;
      out.push({ id, auth: /^Bearer\s/i.test(key) ? key : "Bearer " + key });
    }
  } catch { /* 配置缺失时仅用 zcodejwttoken */ }
  return out;
}

async function fetchBalance() {
  const deviceMid = loadDeviceMid();
  const url = `https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=${APP_VERSION}&device_mid=${encodeURIComponent(deviceMid)}`;
  const attempts = loadProviderApiKeys();
  try { attempts.push({ id: "oauth:active_provider", auth: "Bearer " + loadToken() }); }
  catch (e) { if (!attempts.length) throw e; }
  const plans = [], balances = [], seen = new Set();
  let serverTime = 0, lastError = null, okCount = 0;
  for (const a of attempts) {
    let json;
    try { json = await httpsGetJson(url, { Authorization: a.auth }); }
    catch (e) { lastError = e; continue; }
    if (json.code !== 0) { lastError = new Error(`接口返回 code=${json.code} ${json.msg || ""}`); continue; }
    okCount++;
    const data = json.data || {};
    if (typeof data.server_time === "number") serverTime = Math.max(serverTime, data.server_time);
    for (const p of data.plans || []) {
      const k = "p:" + (p.user_plan_id || p.plan_id || p.name);
      if (!seen.has(k)) { seen.add(k); plans.push(p); }
    }
    for (const b of data.balances || []) {
      const k = "b:" + b.plan_id + "/" + b.show_name;
      if (!seen.has(k)) { seen.add(k); balances.push(b); }
    }
  }
  if (!okCount && lastError) throw lastError;
  return { server_time: serverTime || Math.floor(Date.now() / 1000), plans, balances };
}

/* ZCode MCP 额度（官方「剩余额度」卡第三列）：GET zcode.z.ai/api/v1/mcp/usage，
 * Authorization = 账号 JWT，X-Bigmodel-Authorization = 同家族编程套餐凭据，Bigmodel-Target-Type = PERSONAL。
 * 身份与套餐凭据必须同属一侧账号，逐个组合尝试、命中后记住组合（10 分钟内每次刷新只发一次请求）。 */
const MCP_USAGE_URL = "https://zcode.z.ai/api/v1/mcp/usage";
const MCP_STRATEGY_OK_MS = 10 * 60 * 1000, MCP_AUTH_FAIL_MS = 60 * 1000, MCP_NET_FAIL_MS = 10 * 1000, MCP_TIMEOUT_MS = 4000;
let _mcpStrategy = null, _mcpFailMemo = null;

function parseMcpUsage(json) {
  const d = json && json.data;
  if (!json || json.code !== 0 || !d || !d.total_usage) return null;
  const limit = Math.max(0, Number(d.total_usage.limit) || 0);
  if (limit <= 0) return null;
  const remaining = Math.min(Math.max(0, Number(d.total_usage.remaining) || 0), limit);
  const next = Number(d.next_refresh_at);
  return {
    id: "cp:mcp", label: "ZCode MCP", total: limit, used: Math.max(0, Number(d.total_usage.used) || 0), remaining,
    percent: Math.max(0, Math.min(100, 100 - remaining / limit * 100)),
    reset_at: Number.isFinite(next) && next > 0 ? Math.floor(next) : null,
  };
}
function loadOAuthAccessToken(family) {
  try {
    const cred = JSON.parse(fs.readFileSync(CRED_FILE, "utf8"));
    const linked = family === "bigmodel" ? JSON.parse(decryptV1(cred["oauth:linked_bigmodel"] || "null")) : null;
    return String(linked?.accessToken || decryptV1(cred[`oauth:${family}:access_token`] || "")).trim() || null;
  } catch { return null; }
}
function mcpHeaders(identityAuth, planAuth) {
  return { Authorization: identityAuth, "X-Bigmodel-Authorization": planAuth, "Bigmodel-Target-Type": "PERSONAL" };
}
function mcpCandidates() {
  const identities = loadProviderApiKeys();
  try { identities.push({ id: "oauth:active_provider", auth: "Bearer " + loadToken() }); } catch { /* 未登录 z.ai 账号 */ }
  const planTokens = [];
  for (const family of ["bigmodel", "zai"]) {
    const token = loadOAuthAccessToken(family);
    if (token && !planTokens.includes(token)) planTokens.push(token);
  }
  const out = [];
  for (const a of identities) {
    out.push({ identity: a.id, plan: "self", headers: mcpHeaders(a.auth, a.auth) });
    planTokens.forEach((token, i) => { if (a.auth !== "Bearer " + token) out.push({ identity: a.id, plan: "oauth:" + i, headers: mcpHeaders(a.auth, "Bearer " + token) }); });
  }
  return out;
}
function withTimeout(promise, ms) {
  let timer;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ZCode MCP 额度请求超时")), ms); });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}
async function fetchMcpQuota({ candidates = mcpCandidates, now = Date.now } = {}) {
  if (_mcpFailMemo && now() - _mcpFailMemo.at < _mcpFailMemo.ms) return null;
  const list = candidates();
  const ordered = [];
  if (_mcpStrategy && now() - _mcpStrategy.at < MCP_STRATEGY_OK_MS) {
    const hit = list.find((c) => c.identity === _mcpStrategy.identity && c.plan === _mcpStrategy.plan);
    if (hit) ordered.push(hit);
  }
  for (const c of list) if (!ordered.includes(c)) ordered.push(c);
  let networkFailed = false;
  for (const c of ordered) {
    let json;
    try { json = await withTimeout(httpsGetJson(MCP_USAGE_URL, c.headers), MCP_TIMEOUT_MS); }
    catch { networkFailed = true; break; } // 超时/断网：其余组合同样发不出去，直接退避
    const limit = parseMcpUsage(json);
    if (limit) {
      _mcpStrategy = { at: now(), identity: c.identity, plan: c.plan };
      _mcpFailMemo = null;
      return limit;
    }
    if (c === ordered[0] && _mcpStrategy) _mcpStrategy = null; // 原组合失效（如凭据轮换）：本轮继续试其余组合
  }
  _mcpFailMemo = { at: now(), ms: networkFailed ? MCP_NET_FAIL_MS : MCP_AUTH_FAIL_MS };
  return null;
}

/* ---------- 官方使用详情（token-usage/usage-detail，模型+工具） ---------- */

function fmtLocalDayHour(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

let detailCache = { at: 0, days: 0, data: null, degraded: false }; // 服务端缓存：正常 5 分钟，含错误腿 30 秒
async function fetchUsageDetail(days = 7) {
  days = [1, 7, 30].includes(days) ? days : 7;
  // 命中 TTL 按 degraded 分档（对齐 fetchHealth 口径）：任一腿含 error 30 秒，正常 5 分钟，
  // 避免上游故障期间把错误腿缓存 5 分钟
  const ttl = detailCache.degraded ? 30 * 1000 : 5 * 60 * 1000;
  if (detailCache.data && detailCache.days === days && Date.now() - detailCache.at < ttl) {
    return detailCache.data;
  }
  const apiKey = configuredApiKey();
  const token = apiKey || loadCodingPlanToken();
  const end = new Date();
  const start = new Date(Date.now() - days * 86400 * 1000);
  const base = { startTime: fmtLocalDayHour(start), endTime: fmtLocalDayHour(end), type: 1 };

  async function one(usageType) {
    const url = "https://open.bigmodel.cn/api/monitor/token-usage/usage-detail?" +
      new URLSearchParams({ ...base, usageType }).toString();
    const json = await httpsGetJson(url, { Authorization: token });
    if (!json.success) throw new Error(json.msg || `usage-detail(${usageType}) code=${json.code}`);
    const d = json.data || {};
    const block = d.modelUsage || d.mcpUsage || null;
    if (!block) return null;
    // 按小时桶汇总各序列（uncached/cached/output 等）
    const n = (block.xTime || []).length;
    const totals = new Array(n).fill(0);
    for (const m of block.modelDataList || []) {
      for (const [k, arr] of Object.entries(m)) {
        if (k.endsWith("Usage") && Array.isArray(arr)) {
          for (let i = 0; i < n && i < arr.length; i++) totals[i] += arr[i] || 0;
        }
      }
    }
    const items = (block.modelSummaryList || (block.toolSummaryList || [])).map((x) => ({
      name: x.modelName || x.toolName || x.modelCode || x.toolCode || "?",
      total: x.totalTokens ?? x.totalCalls ?? 0,
    })).sort((a, b) => b.total - a.total);
    return {
      granularity: d.granularity || "HOUR",
      xTime: block.xTime || [],
      periodTypes: block.periodTypes || [],
      totals,
      items,
      summary: {
        total: Number(d.summary?.totalTokens?.value || block.totalUsage?.totalTokens || 0),
        daily: Number(d.summary?.averageDailyTokens?.value || 0),
        cacheHit: Number(d.summary?.cacheHitRate?.value || 0),
        peakRate: 1 - Number(d.summary?.offPeakUsageRate?.value || 0),
      },
    };
  }
  const [model, mcp] = await Promise.allSettled([one("MODEL"), one("MCP")]);
  const data = {
    model: model.status === "fulfilled" ? model.value : { error: model.reason?.message },
    mcp: mcp.status === "fulfilled" ? mcp.value : { error: mcp.reason?.message },
  };
  detailCache = { at: Date.now(), days, data, degraded: !!(data.model?.error || data.mcp?.error) };
  return data;
}

/* ---------- 官方系统健康度（model-performance-day：Decode 速度 + 成功率） ---------- */

let healthCache = { at: 0, days: 0, data: null }; // 成功缓存 5 分钟
let healthErrCache = { at: 0, days: 0, msg: null }; // 失败负缓存 30 秒（对齐 server.mjs officialHealth 口径，避免故障期每轮询都打上游）
async function fetchHealth(days = 7) {
  days = [1, 7, 30].includes(days) ? days : 7;
  if (healthCache.data && healthCache.days === days && Date.now() - healthCache.at < 5 * 60 * 1000) {
    return healthCache.data;
  }
  if (healthErrCache.msg && healthErrCache.days === days && Date.now() - healthErrCache.at < 30 * 1000) {
    throw new Error(healthErrCache.msg);
  }
  const apiKey = configuredApiKey();
  const token = apiKey || loadCodingPlanToken();
  const url = "https://open.bigmodel.cn/api/monitor/usage/model-performance-day?" +
    new URLSearchParams({
      startTime: fmtLocalDayHour(new Date(Date.now() - days * 86400 * 1000)),
      endTime: fmtLocalDayHour(new Date()),
    }).toString();
  try {
    const json = await httpsGetJson(url, { Authorization: token });
    if (!json.success) throw new Error(json.msg || `health code=${json.code}`);
    const d = json.data || {};
    const data = {
      xTime: d.x_time || [],
      lite: d.liteDecodeSpeed || [],
      proMax: d.proMaxDecodeSpeed || [],
      liteOk: d.liteSuccessRate || [],
      proMaxOk: d.proMaxSuccessRate || [],
    };
    healthCache = { at: Date.now(), days, data };
    healthErrCache = { at: 0, days: 0, msg: null };
    return data;
  } catch (e) {
    healthErrCache = { at: Date.now(), days, msg: e.message };
    throw e;
  }
}

/* ---------- 历史采样与速率 ---------- */

function readHistory() {
  // history.json 为合法 JSON 但不是数组（如被误写成对象）时返回 []：
  // 否则 /api/usage 的 then 内 throw 无 catch，响应会悬挂
  try {
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

function appendHistory(values) { // values: {id: used}
  const t = Math.floor(Date.now() / 1000);
  const minGap = Math.max(10, Number(loadConfig().sample_seconds) || 60);
  const h = readHistory();
  const last = h[h.length - 1];
  let changed = true;
  if (last && t - last.t < minGap) {
    // 合并语义对齐 plugin/mcp/history.mjs：balance 失败周期缺桶 ids 时不再抹掉末条先前记录
    const merged = { ...last.values, ...values };
    changed = JSON.stringify(last.values) !== JSON.stringify(merged);
    last.values = merged;
  } else h.push({ t, values });
  if (!changed) return; // 值未变不写盘（对齐 history.mjs：避免轮询稳定期每周期重写文件）
  const cutoff = t - 48 * 3600;
  const pruned = h.filter((x) => x.t >= cutoff);
  try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(pruned), { mode: 0o600 }); } catch { /* 忽略 */ }
}

// 依据历史样本计算燃烧速率（单位/小时）：取 5 分钟 ~ 6 小时前最久的样本作基线
function computeRates(current) { // current: Map<id, used>
  const h = readHistory();
  const now = Math.floor(Date.now() / 1000);
  const out = {};
  for (const [id, used] of current) {
    let base = null;
    for (let i = h.length - 1; i >= 0; i--) {
      const v = h[i].values?.[id];
      const dt = now - h[i].t;
      if (typeof v !== "number") continue;
      if (dt >= 300 && dt <= 6 * 3600) base = { t: h[i].t, v };
      if (dt > 6 * 3600) break;
    }
    if (base) {
      const delta = used - base.v;
      if (delta >= 0) {
        const rate = delta / ((now - base.t) / 3600);
        if (rate > 0) out[id] = { per_hour: Math.round(rate * 10) / 10, span_min: Math.round((now - base.t) / 60) };
      }
    }
  }
  return out;
}

function historySeries() { // 供前端画走势：{id: [[t, used], ...]}
  const h = readHistory();
  const out = {};
  for (const s of h) for (const [id, v] of Object.entries(s.values || {})) {
    (out[id] = out[id] || []).push([s.t, v]);
  }
  return out;
}

/* ---------- 前端页面（设计语言参考 CPAMC：纸感暖色 / 透明分层 / 等宽数字 / 语义色计量条） ---------- */

const HTML = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GLM 套餐用量看板</title>
<script>
/* 首帧前应用主题，避免闪变（?theme= 参数 > localStorage > 系统） */
(function(){ try {
  var q = new URLSearchParams(location.search).get("theme");
  var t = localStorage.getItem("glm-theme");
  if (q === "light" || q === "dark") { t = q; localStorage.setItem("glm-theme", t); }
  if (!t) t = (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", t);
} catch(e){} })();
</script>
<style>
  /* ---------- 主题：纸感暖色（亮）/ 暖炭（暗），语义色计量 ---------- */
  :root {
    --mono:ui-monospace,"SF Mono","Cascadia Mono","JetBrains Mono",Menlo,Consolas,monospace;
    --ease:cubic-bezier(0.23,1,0.32,1);
    --radius-card:14px; --radius-inner:10px; --radius-full:9999px;
  }
  [data-theme="light"] {
    --bg:#faf9f5; --bg2:#f0eee8; --card:color-mix(in srgb,#f0eee8 82%,transparent); --card2:#e9e6df;
    --bd:#e3e1db; --bd2:#d5d2cb;
    --fg:#2d2a26; --sub:#6d6760; --dim:#948e87; --faint:#b5afa8;
    --prim:#8b8680; --prim2:#726d67;
    --acc:#3b7ddd; --acc2:#5a95e8;
    --ok:#10b981; --mid:#e0aa14; --bad:#c65746;
    --glow:none;
  }
  [data-theme="dark"] {
    --bg:#161513; --bg2:#1b1a17; --card:color-mix(in srgb,#f0eee8 4.5%,transparent); --card2:color-mix(in srgb,#f0eee8 8%,transparent);
    --bd:color-mix(in srgb,#e3e1db 10%,transparent); --bd2:color-mix(in srgb,#e3e1db 20%,transparent);
    --fg:#ece9e3; --sub:#b3ada5; --dim:#8a847c; --faint:#605b54;
    --prim:#b3ada5; --prim2:#d8d3cb;
    --acc:#6ea8ff; --acc2:#9cc4ff;
    --ok:#3ddc97; --mid:#e6b422; --bad:#e5735f;
    --glow:0 10px 34px rgba(0,0,0,.35);
  }
  * { box-sizing:border-box; margin:0; }
  html { background:var(--bg); }
  body { color:var(--fg); font:13.5px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; padding:30px 22px 70px; -webkit-font-smoothing:antialiased; }
  .wrap { max-width:920px; margin:0 auto; }

  /* ---------- 顶栏 ---------- */
  .top { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:4px; }
  .top h1 { font-size:18px; font-weight:650; letter-spacing:.2px; display:flex; align-items:center; gap:9px; }
  .dot { width:7px; height:7px; border-radius:50%; background:var(--ok); box-shadow:0 0 8px var(--ok); flex:none; animation:pulse 2.4s infinite; }
  .dot.bad { background:var(--bad); box-shadow:0 0 8px var(--bad); animation:none; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.4} }
  .chip { font-size:11px; color:var(--sub); border:1px solid var(--bd); background:var(--card); border-radius:var(--radius-full); padding:2px 10px; }
  .chip b { color:var(--fg); font-weight:600; }
  .topright { margin-left:auto; display:flex; align-items:center; gap:8px; font-size:12px; color:var(--sub); }
  .countdown { font-family:var(--mono); font-variant-numeric:tabular-nums; min-width:74px; text-align:right; color:var(--dim); font-size:11.5px; }
  button { background:var(--card2); color:var(--sub); border:1px solid var(--bd); border-radius:8px; padding:4px 13px; cursor:pointer; font-size:12px; font-weight:500; transition:all 150ms ease; }
  button:hover { border-color:var(--bd2); color:var(--fg); }
  button.icon { padding:4px 9px; font-size:13px; line-height:1.4; }
  .themeBtn { width:32px; height:28px; padding:0; display:inline-flex; align-items:center; justify-content:center; border-radius:99px; }
  .themeBtn svg { display:block; transition:transform .55s var(--ease); }
  .themeBtn .rays line { transition:opacity .3s ease, transform .45s var(--ease); transform-origin:12px 12px; }
  .themeBtn .maskC { transition:cx .5s var(--ease), cy .5s var(--ease); }
  [data-theme="dark"] .themeBtn .rays line { opacity:0; transform:rotate(-40deg) scale(.55); }
  [data-theme="dark"] .themeBtn .maskC { cx:17.3px; cy:2.9px; }
  [data-theme="light"] .themeBtn .rays line { opacity:1; transform:rotate(0deg) scale(1); }
  [data-theme="light"] .themeBtn .maskC { cx:30px; cy:-2px; }
  select { background:var(--bg2); border:1px solid var(--bd); color:var(--fg); border-radius:8px; padding:4px 8px; font-size:12px; }
  .subline { font-size:11.5px; color:var(--faint); margin-bottom:20px; }
  .subline a { color:var(--dim); text-decoration:none; border-bottom:1px dashed var(--faint); }
  .subline a:hover { color:var(--sub); border-color:var(--dim); }

  /* ---------- 设置 ---------- */
  details.settings { margin:-6px 0 20px; }
  details.settings summary { list-style:none; cursor:pointer; color:var(--faint); font-size:11.5px; width:fit-content; transition:color 150ms; }
  details.settings summary::-webkit-details-marker { display:none; }
  details.settings[open] summary { color:var(--dim); margin-bottom:7px; }
  .setbox { display:flex; gap:10px; align-items:center; flex-wrap:wrap; font-size:12px; color:var(--sub); background:var(--card); border:1px solid var(--bd); border-radius:var(--radius-inner); padding:11px 14px; }
  .setbox .grp { display:flex; align-items:center; gap:6px; }
  .setbox input { background:var(--bg); border:1px solid var(--bd); color:var(--fg); border-radius:8px; padding:5px 10px; width:290px; font:12px var(--mono); }
  #keystatus { color:var(--dim); }

  /* ---------- 级联入场（CPAMC cardEnter） ---------- */
  .enter { animation:card-in .22s var(--ease) both; animation-delay:var(--delay,0ms); }
  @keyframes card-in { from { opacity:0; transform:translateY(5px); } }
  @media (prefers-reduced-motion: reduce) { .enter { animation:none; } }

  /* ---------- 卡片通用（statTile 配方：14px 圆角 / 1px 边框 / 透感纸面） ---------- */
  .card { position:relative; background:var(--card); border:1px solid var(--bd); border-radius:var(--radius-card); padding:16px; transition:border-color 160ms var(--ease), transform 160ms var(--ease); }
  @media (hover:hover) and (pointer:fine) { .card:hover { border-color:var(--bd2); } }

  /* ---------- Hero：Coding Plan（剩余口径三列，卡片按列数封顶，窄时依次换行） ---------- */
  .hero { padding:18px 18px 16px; margin-bottom:14px; box-shadow:var(--glow); max-width:calc(var(--qcols,3) * 272px + (var(--qcols,3) - 1) * 12px + 30px); }
  .heroHead { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:12px; }
  .providerPill { display:inline-flex; align-items:center; gap:7px; padding:4px 12px; border-radius:12px; background:color-mix(in srgb,var(--fg) 6%,transparent); border:1px solid var(--bd); font-size:12.5px; font-weight:650; }
  .providerPill i { width:8px; height:8px; border-radius:3px; background:linear-gradient(135deg,var(--mid),var(--prim)); flex:none; }
  .levelPill { font-size:10.5px; font-weight:700; letter-spacing:1.2px; padding:2px 9px; border-radius:var(--radius-full); color:var(--prim2); background:color-mix(in srgb,var(--fg) 7%,transparent); border:1px solid var(--bd); }
  .heroStatus { font-size:11.5px; color:var(--dim); margin-left:auto; white-space:nowrap; }
  /* 额度列：auto-fit 网格，列宽下限 216px；轨道上限写 1fr（Chromium 按「上限」推算能放几列），封顶交给卡片 max-width */
  .quotaWrap { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,216px),1fr)); gap:10px 12px; }

  /* 配额区（CPAMC quotaSection：10px 圆角 / 70% 边 / 55% 底） */
  .quotaSection { display:flex; flex-direction:column; gap:5px; min-width:0; padding:9px 12px; border-radius:var(--radius-inner); border:1px solid color-mix(in srgb,var(--bd) 70%,transparent); background:color-mix(in srgb,var(--bg2) 55%,transparent); }
  .qLabel { display:flex; align-items:center; gap:5px; min-height:18px; font-size:12px; font-weight:650; color:var(--sub); }
  .qInfo { display:inline-flex; align-items:center; justify-content:center; width:13px; height:13px; flex:none; border:1px solid var(--bd2); border-radius:50%; color:var(--dim); font:600 9px/1 var(--mono); cursor:help; }
  /* 行高写死：骨架条可以比文字矮，但行框与数据期等高，加载时不跳版 */
  .qHead { display:flex; align-items:baseline; min-width:0; min-height:25px; }
  .qPct { flex:none; font-size:20px; line-height:1.15; font-weight:700; color:var(--fg); font-variant-numeric:tabular-nums; letter-spacing:-.2px; }
  .qPct.low { color:var(--mid); } .qPct.crit { color:var(--bad); }
  .qReset { min-width:0; color:var(--dim); font-family:var(--mono); font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .qReset::before { content:"·"; margin:0 6px; color:var(--faint); }
  .qReset.soon { color:var(--mid); font-weight:600; }

  /* 计量条（Meter 风 6px 轨道 / 列身份色，低量转告警色） */
  .meter { height:6px; border-radius:var(--radius-full); background:color-mix(in srgb,var(--fg) 8%,transparent); overflow:hidden; }
  .meter > i { display:block; height:100%; border-radius:var(--radius-full); background:var(--qc,var(--ok)); transition:width 360ms var(--ease); }
  .lv-ok { background:var(--ok); } .lv-mid { background:var(--mid); } .lv-bad { background:var(--bad); }

  .qLine { font-family:var(--mono); font-size:11.5px; font-variant-numeric:tabular-nums; color:var(--dim); display:flex; flex-wrap:wrap; align-items:center; gap:2px 0; min-height:17px; }
  .qLine b { color:var(--sub); font-weight:600; }
  .qLine .sep { margin:0 6px; color:var(--faint); }
  .qLine .safe { color:var(--ok); }
  .qLine .danger { color:var(--bad); font-weight:600; }
  .sparkRow { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:end; gap:8px; min-height:26px; margin-top:auto; }
  .sparkRow .sparkCap { margin-top:0; white-space:nowrap; }
  .quotaSection.noSpark .sparkRow { display:none; }

  .spark { margin-top:2px; }
  .spark svg { width:100%; height:26px; display:block; }
  .sparkCap { display:flex; justify-content:space-between; font-size:10px; color:var(--faint); margin-top:3px; font-family:inherit; }

  /* ---------- 免费套餐卡片 ---------- */
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(295px,1fr)); gap:12px; }

  /* 使用详情（官方数据） */
  .detail { margin-top:14px; }
  .detailHead { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:12px; }
  .detailHead h3 { font-size:13.5px; font-weight:650; margin-right:auto; }
  .seg { display:inline-flex; border:1px solid var(--bd); border-radius:9px; overflow:hidden; }
  .seg button { border:0; border-radius:0; padding:3px 12px; background:transparent; color:var(--dim); }
  .seg button.on { background:var(--card2); color:var(--fg); font-weight:600; }
  .metrics { display:grid; grid-template-columns:repeat(auto-fit,minmax(120px,1fr)); gap:8px; margin-bottom:12px; }
  .metric { background:color-mix(in srgb,var(--bg2) 55%,transparent); border:1px solid color-mix(in srgb,var(--bd) 70%,transparent); border-radius:var(--radius-inner); padding:8px 12px; }
  .metric .mv { font:650 15px var(--mono); font-variant-numeric:tabular-nums; }
  .metric .mk { font-size:10.5px; color:var(--dim); margin-top:1px; }
  .bars { display:flex; align-items:flex-end; gap:1px; height:88px; padding:2px 0; }
  .bars > div { flex:1; min-width:1px; border-radius:1px 1px 0 0; background:var(--acc); opacity:.75; transition:opacity .15s; }
  .bars > div.peak { background:var(--mid); }
  .bars > div:hover { opacity:1; }
  .barAxis { display:flex; justify-content:space-between; font-size:9.5px; color:var(--faint); margin-top:4px; font-family:var(--mono); }
  .legend { display:flex; gap:12px; font-size:10.5px; color:var(--dim); margin-top:6px; }
  .legend i { display:inline-block; width:8px; height:8px; border-radius:2px; margin-right:4px; vertical-align:-1px; }
  .items { margin-top:12px; display:flex; flex-direction:column; gap:6px; }
  .item { display:flex; align-items:center; gap:10px; font-size:12px; }
  .item .in { width:110px; color:var(--sub); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .item .ib { flex:1; height:5px; border-radius:99px; background:color-mix(in srgb,var(--fg) 7%,transparent); overflow:hidden; }
  .item .ib > i { display:block; height:100%; border-radius:99px; background:var(--acc); }
  .item .iv { width:90px; text-align:right; font:500 11.5px var(--mono); color:var(--sub); font-variant-numeric:tabular-nums; }
  .detail .err2 { color:var(--bad); font-size:12px; padding:8px 0; }
  .hint { font-size:10.5px; color:var(--faint); font-weight:400; }
  .lines svg { width:100%; height:110px; display:block; }
  .lines polyline { fill:none; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
  .lineLegend { display:flex; gap:16px; font-size:12px; color:var(--fg); margin-top:4px; margin-bottom:10px; align-items:center; }
  .lineLegend i { display:inline-block; width:8px; height:8px; border-radius:99px; margin-right:6px; }
  .lineBlock { margin-top:10px; }
  .lineTitle { font-size:11px; color:var(--sub); margin-bottom:4px; }
  .plan h3 { font-size:13px; font-weight:650; display:flex; align-items:center; gap:7px; flex-wrap:wrap; margin-bottom:1px; }
  .plan .life { font-size:11px; color:var(--faint); margin-bottom:10px; }
  .badge { font-size:10.5px; padding:1px 8px; border-radius:var(--radius-full); border:1px solid var(--bd); color:var(--dim); font-weight:500; }
  .badge.active { color:var(--ok); border-color:color-mix(in srgb,var(--ok) 40%,transparent); }
  .badge.expired { color:var(--bad); border-color:color-mix(in srgb,var(--bad) 40%,transparent); }

  .footer { margin-top:24px; text-align:center; font-size:11px; color:var(--faint); }
  .err { background:color-mix(in srgb,var(--bad) 9%,transparent); border:1px solid color-mix(in srgb,var(--bad) 35%,transparent); color:var(--bad); border-radius:var(--radius-inner); padding:11px 15px; margin-bottom:13px; display:none; font-size:12.5px; }
  .empty { color:var(--dim); text-align:center; padding:36px 0; grid-column:1/-1; }
</style></head><body>
<div class="wrap">
  <div class="top">
    <h1><span class="dot" id="dot"></span>GLM 套餐用量看板</h1>
    <span class="chip">数据源 <b>本地实时</b></span>
    <div class="topright">
      <span class="countdown" id="countdown">—</span>
      <button onclick="load()">刷新</button>
      <button class="icon themeBtn" id="themebtn" onclick="toggleTheme()" title="切换亮/暗主题" aria-label="切换亮/暗主题">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
          <mask id="themeMask">
            <rect x="-6" y="-6" width="36" height="36" fill="#fff"/>
            <circle class="maskC" cx="30" cy="-2" r="6.6" fill="#000"/>
          </mask>
          <g class="rays">
            <line x1="12" y1="1.6" x2="12" y2="3.6"/><line x1="12" y1="20.4" x2="12" y2="22.4"/>
            <line x1="1.6" y1="12" x2="3.6" y2="12"/><line x1="20.4" y1="12" x2="22.4" y2="12"/>
            <line x1="4.9" y1="4.9" x2="6.3" y2="6.3"/><line x1="17.7" y1="17.7" x2="19.1" y2="19.1"/>
            <line x1="4.9" y1="19.1" x2="6.3" y2="17.7"/><line x1="17.7" y1="6.3" x2="19.1" y2="4.9"/>
          </g>
          <circle cx="12" cy="12" r="5.4" mask="url(#themeMask)"/>
        </svg>
      </button>
    </div>
  </div>
  <div class="subline" id="subline">接口定时拉取 · 燃烧速率按最近 5 分钟～6 小时样本估算 · <a href="https://bigmodel.cn/coding-plan/personal/usage" target="_blank">官方用量页（含用量明细/健康度/额度重置/加油包）↗</a></div>

  <details class="settings">
    <summary>⚙ 设置（API Key · 刷新频率）</summary>
    <div class="setbox">
      <span class="grp">Key <input id="keyinput" type="password" placeholder="粘贴 bigmodel.cn 控制台的 API Key"></span>
      <button onclick="saveKey(0)">保存</button><button onclick="saveKey(1)">清除</button>
      <span class="grp">刷新 <select id="refreshsel" onchange="saveRefresh(this.value)">
        <option value="10">10 秒</option><option value="30">30 秒</option><option value="60">1 分钟</option>
        <option value="120">2 分钟</option><option value="300">5 分钟</option>
      </select></span>
      <span id="keystatus">检查中…</span>
    </div>
  </details>

  <div class="err" id="err"></div>
  <div id="hero"></div>
  <div class="cards" id="plans"></div>

  <section class="card detail enter" id="detailCard" style="--delay:180ms">
    <div class="detailHead">
      <h3>使用详情</h3>
      <div class="seg" id="detailDays">
        <button data-d="1">今天</button><button data-d="7" class="on">7 天</button><button data-d="30">30 天</button>
      </div>
      <div class="seg" id="detailTab">
        <button data-t="model" class="on">模型</button><button data-t="mcp">工具</button>
      </div>
    </div>
    <div id="detailBody"></div>
  </section>

  <section class="card detail enter" id="healthCard" style="--delay:220ms">
    <div class="detailHead">
      <h3>系统健康度 <span class="hint">官方每日快照 · 高峰期优先保障 Max/Pro 的 Decode 速度</span></h3>
      <div class="seg" id="healthDays">
        <button data-d="1">今天</button><button data-d="7" class="on">7 天</button><button data-d="30">30 天</button>
      </div>
    </div>
    <div id="healthBody"></div>
  </section>
  <div class="footer">GLM Usage Dashboard · 本地服务 127.0.0.1:8791 · 历史采样保留 48 小时 · /glm-usage 随时唤起</div>
</div>

<script>
var REFRESH = 30, tick = REFRESH, timer = null;
var fmt = function(n){ return n == null ? "—" : n.toLocaleString("zh-CN"); };
var fmtK = function(n){
  if (n == null) return "—";
  if (n >= 1e8) return (n/1e8).toFixed(2) + " 亿";
  if (n >= 1e4) return (n/1e4).toFixed(1) + " 万";
  return fmt(n);
};
var until = function(sec, short){
  if (!sec) return "长期";
  var d = sec - Math.floor(Date.now()/1000);
  if (d <= 0) return "已到期";
  var dd = Math.floor(d/86400), hh = Math.floor(d%86400/3600), mm = Math.floor(d%3600/60), ss = d%60;
  if (short) return dd ? dd + "天" + hh + "时" : (hh ? hh + "时" + mm + "分" : mm + "分" + (ss<10?"0":"") + ss + "秒");
  return (dd ? dd + " 天 " : "") + hh + " 小时 " + mm + " 分";
};
var esc = function(s){ return String(s).replace(/[&<>"]/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]; }); };

/* 额度列按「剩余」口径展示（对齐官方「剩余额度」卡，与插件面板同逻辑） */
var QUOTA_COLORS = ["var(--acc)", "var(--ok)", "var(--c-schema,#f59e0b)"];
function remainPct(b) { return b && b.total > 0 ? Math.max(0, Math.min(100, (Number(b.remaining) || 0) / b.total * 100)) : null; }
/* 剩余读数向下取整（≥10% 取整、<10% 保留一位小数）：99.6% 不四舍五入成 100%，剩余量宁可少报不多报 */
function remainTxt(p) { return p == null ? "—" : (p >= 10 ? String(Math.floor(p)) : (Math.floor(p * 10) / 10).toFixed(1)) + "%"; }
function remainClass(p) { return p == null ? "" : p <= 10 ? " crit" : p <= 30 ? " low" : ""; }
function quotaUnit(b) { return b && b.id === "cp:mcp" ? " 次" : ""; }
function qNum(n) { return n >= 1e6 ? fmtK(n) : fmt(n); }
/* 重置时间：20 小时内给倒计时（5 小时窗口看剩余多久更直观），更远给日期（每周 / 每日额度） */
function quotaResetText(b) {
  if (!b || !b.reset_at) return "";
  var left = b.reset_at - Math.floor(Date.now() / 1000);
  if (left <= 0) return "即将重置";
  if (left > 20 * 3600) { var d = new Date(b.reset_at * 1000); return (d.getMonth() + 1) + "月" + d.getDate() + "日重置"; }
  return (left >= 3600 ? Math.floor(left / 3600) + " 时 " : "") + Math.floor(left % 3600 / 60) + " 分后重置";
}

function applyTheme(t){
  document.documentElement.setAttribute("data-theme", t);
  try { localStorage.setItem("glm-theme", t); } catch(e){}
}
var themeRot = 0;
function toggleTheme(){
  themeRot += 180;
  var svg = document.querySelector("#themebtn svg");
  if (svg) svg.style.transform = "rotate(" + themeRot + "deg)";
  applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
}

/* ---- 平滑走势：降采样 + 单调三次插值（Fritsch–Carlson，同 d3 curveMonotoneX：不过冲、不回折、无交叉） ---- */
function downsample(pts, n) {
  if (!pts || pts.length <= n) return pts || [];
  var out = [], step = (pts.length - 1) / (n - 1);
  for (var i = 0; i < n; i++) out.push(pts[Math.round(i * step)]);
  return out;
}
function monotonePath(xy) {
  if (xy.length < 3) return "M" + xy.map(function(q){ return q[0].toFixed(1) + "," + q[1].toFixed(1); }).join(" L");
  var n = xy.length, m = new Array(n), d = new Array(n - 1), i;
  for (i = 0; i < n - 1; i++) d[i] = (xy[i + 1][1] - xy[i][1]) / (xy[i + 1][0] - xy[i][0]);
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (i = 1; i < n - 1; i++) m[i] = (d[i - 1] * d[i] <= 0) ? 0 : (d[i - 1] + d[i]) / 2;
  for (i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    var a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { var t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  var out = "M" + xy[0][0].toFixed(1) + "," + xy[0][1].toFixed(1);
  for (i = 0; i < n - 1; i++) {
    var h = xy[i + 1][0] - xy[i][0];
    out += " C" + (xy[i][0] + h / 3).toFixed(1) + "," + (xy[i][1] + m[i] * h / 3).toFixed(1)
         + " " + (xy[i + 1][0] - h / 3).toFixed(1) + "," + (xy[i + 1][1] - m[i + 1] * h / 3).toFixed(1)
         + " " + xy[i + 1][0].toFixed(1) + "," + xy[i + 1][1].toFixed(1);
  }
  return out;
}
function sparkline(pts, color) {
  if (!pts || pts.length < 2) return ""; // 采样不足时留空：说明文字由所在列的标题行承担
  var W = 224, H = 26, pad = 3, pp = downsample(pts, 90);
  var vs = pp.map(function(p){ return p[1]; });
  var t0 = pp[0][0], t1 = pp[pp.length - 1][0], v0 = Math.min.apply(null, vs), v1 = Math.max.apply(null, vs);
  if (v1 === v0) v1 = v0 + 1;
  if (t1 === t0) t1 = t0 + 1;
  var xy = pp.map(function(p){ return [pad + (p[0] - t0) / (t1 - t0) * (W - pad * 2), H - pad - (p[1] - v0) / (v1 - v0) * (H - pad * 2)]; });
  var line = monotonePath(xy);
  var area = line + " L" + (W - pad) + "," + (H - pad) + " L" + pad + "," + (H - pad) + " Z";
  sparkline._n = (sparkline._n || 0) + 1;
  var gid = "sg" + sparkline._n;
  return '<svg viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none" style="width:100%;height:26px;display:block;overflow:hidden">'
    + '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="' + color + '" stop-opacity=".22"/><stop offset="1" stop-color="' + color + '" stop-opacity="0"/>'
    + '</linearGradient></defs>'
    + '<path d="' + area + '" fill="url(#' + gid + ')"/>'
    + '<path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>';
}

function etaParts(b, rate){
  if (b.total - b.used <= 0) return '速率 <b>' + fmt(Math.round(rate?.per_hour || 0)) + "/时</b>"
    + '<span class="sep">·</span>预计触顶 <b class="danger">已触顶，等待重置</b>'; // 超量/触顶：不算负时长
  if (!rate) return '速率 <b>采样中…</b><span class="sep">·</span>预计触顶 —';
  var eta = (b.total - b.used) / rate.per_hour;
  var toReset = b.reset_at ? (b.reset_at - Math.floor(Date.now()/1000)) : Infinity;
  // 先整体四舍五入到分钟再拆分：否则 15 时 59.6 分会显示成「15 时 60 分后」
  var totalMin = Math.round(eta * 60), h = Math.floor(totalMin / 60), m = totalMin % 60;
  var txt = !totalMin ? "即将触顶" : h >= 24 ? Math.floor(h/24) + " 天 " + (h % 24) + " 时后" : (h + " 时 " + m + " 分后");
  var danger = eta * 3600 < toReset;
  // 紧凑列宽下一行放不下「样本时长 + 触顶 + 够用」三段：样本时长与「重置前够用」结论放进提示框
  return '速率 <b title="按最近 ' + rate.span_min + ' 分钟样本估算">' + fmt(Math.round(rate.per_hour)) + "/时</b>"
    + '<span class="sep">·</span>预计触顶 <b class="' + (danger ? "danger" : "") + '"' + (danger ? "" : ' title="重置前够用"') + '>' + txt + "</b>";
}

/* ---- 局部更新渲染：DOM 只建一次，之后按字段打补丁（刷新不闪烁）---- */
var built = { hero: false, heroErr: null, planN: -1, spark: {} };
function sectionHTML(b, i) {
  var mcp = b.id === "cp:mcp";
  return '<div class="quotaSection" style="--qc:' + QUOTA_COLORS[i % QUOTA_COLORS.length] + '">'
    + '<div class="qLabel">' + esc(b.label || b.show_name || "")
    + (mcp ? '<i class="qInfo" title="ZCode 内置插件 MCP 的聚合调用额度，每日重置">i</i>' : "") + "</div>"
    + '<div class="qHead"><span class="qPct"></span><span class="qReset"></span></div>'
    + '<div class="meter"><i style="width:0%"></i></div>'
    + '<div class="qLine l1"></div><div class="qLine l2"></div>'
    + '<div class="sparkRow"><div class="sparkBox"></div><span class="sparkCap" title="近 48 小时已用量走势 · 本机定时采样；速率与触顶时间按最近样本估算">近 48 小时已用</span></div></div>';
}
function patchSection(el, b, i, l2html, sparkHtml, sparkKey) {
  if (!el) return;
  var pct = remainPct(b), state = remainClass(pct), width = pct == null ? 0 : pct;
  var pctEl = el.querySelector(".qPct"), reset = el.querySelector(".qReset"),
      bar = el.querySelector(".meter > i"), l1 = el.querySelector(".l1"),
      l2 = el.querySelector(".l2"), sb = el.querySelector(".sparkBox"), cap = el.querySelector(".sparkCap");
  // 首次补丁：先渲染 0% 再放行过渡，让进度条有从零增长的首载动画（之后刷新为平滑过渡到新值）
  if (el.dataset.mInit !== "1" && bar) {
    el.dataset.mInit = "1";
    bar.style.transition = "none";
    bar.style.width = "0%";
    void bar.offsetWidth;
    bar.style.transition = "";
  }
  el.querySelector(".qLabel").childNodes[0].nodeValue = b.label || b.show_name || "";
  pctEl.textContent = remainTxt(pct);
  pctEl.className = "qPct" + state;
  reset.textContent = quotaResetText(b);
  reset.hidden = !reset.textContent;
  reset.className = "qReset" + (b.reset_at && b.reset_at - Math.floor(Date.now() / 1000) < 1800 ? " soon" : "");
  if (bar.dataset.pct !== String(width)) {
    bar.style.width = width + "%";
    bar.dataset.pct = String(width);
  }
  bar.style.background = state === " crit" ? "var(--bad)" : QUOTA_COLORS[i % QUOTA_COLORS.length];
  if (l1 && l1.innerHTML !== '剩余 <b>' + qNum(b.remaining) + "</b> / " + qNum(b.total) + quotaUnit(b)) l1.innerHTML = '剩余 <b>' + qNum(b.remaining) + "</b> / " + qNum(b.total) + quotaUnit(b);
  if (l2 && l2html && l2.innerHTML !== l2html) l2.innerHTML = l2html;
  var spark = sparkHtml || "";
  if (sb && built.spark[sparkKey] !== spark) {
    built.spark[sparkKey] = spark;
    sb.innerHTML = spark;
    if (cap) cap.textContent = spark ? "近 48 小时已用" : (l2html ? "走势采样中…" : "");
    el.classList.toggle("noSpark", !spark && !l2html);
  }
}

async function load() {
  var err = document.getElementById("err");
  err.style.display = "none";
  try {
    var r = await fetch("/api/usage");
    var j = await r.json();
    if (!j.ok) throw new Error(j.error || "未知错误");
    var d = j.data;
    tick = REFRESH;
    document.getElementById("dot").className = "dot";

    /* Coding Plan hero：首建卡片，之后仅打补丁 */
    var hero = document.getElementById("hero");
    var cp = d.coding_plan;
    if (cp && !cp.error) {
      var rates = d.rates || {}, hist = d.history || {};
      if (built.heroErr !== null) { hero.innerHTML = ""; built.heroErr = null; }
      if (!built.hero) {
        hero.innerHTML = '<section class="card hero enter" style="--delay:0ms">'
          + '<div class="heroHead"><span class="providerPill"><i></i>GLM Coding Plan</span>'
          + '<span class="levelPill" id="cpLevel"></span>'
          + '<span class="heroStatus">剩余额度 · 付费编程套餐 · bigmodel.cn</span></div>'
          + '<div class="quotaWrap" id="heroWrap"></div></section>';
        built.hero = true;
      }
      document.getElementById("cpLevel").textContent = esc(cp.level).toUpperCase();
      var wrap = document.getElementById("heroWrap");
      // 列数决定卡片宽度上限（每列最宽 272px）：额度列不随面板无限拉宽，变窄时按列宽下限自动换行
      wrap.parentElement.style.setProperty("--qcols", String(cp.limits.length));
      if (wrap.children.length !== cp.limits.length) { wrap.innerHTML = cp.limits.map(sectionHTML).join(""); built.spark = {}; }
      cp.limits.forEach(function (b, i) {
        patchSection(wrap.children[i], b, i, etaParts(b, rates[b.id]),
          sparkline(hist[b.id], QUOTA_COLORS[i % QUOTA_COLORS.length]), b.id);
      });
    } else if (cp && cp.error) {
      if (built.heroErr !== cp.error) {
        built.hero = false; built.heroErr = cp.error; built.spark = {};
        hero.innerHTML = '<section class="card hero enter"><div class="heroHead"><span class="providerPill"><i></i>GLM Coding Plan</span></div><div class="quotaSection"><span class="qLine">⚠ ' + esc(cp.error) + "</span></div></section>";
      }
    } else { hero.innerHTML = ""; }

    /* 免费套餐：同策略 */
    var box = document.getElementById("plans");
    if (!d.plans.length && !d.buckets.length) {
      if (!built.emptyPlans) { box.innerHTML = '<div class="empty">无其他生效套餐</div>'; built.emptyPlans = true; }
    } else {
      built.emptyPlans = false;
      if (built.planN !== d.plans.length) {
        box.innerHTML = d.plans.map(function (p, pi) {
          return '<section class="card plan enter" style="--delay:' + (60 + pi * 60) + 'ms">'
            + '<h3><span class="pname"></span> <span class="badge"></span>'
            + (p.description ? '<span class="badge pdesc">' + esc(p.description) + "</span>" : "")
            + "</h3>" + '<div class="life"></div><div class="pwrap"></div></section>';
        }).join("");
        built.planN = d.plans.length;
      }
      d.plans.forEach(function (p, pi) {
        var card = box.children[pi];
        if (!card) return;
        var st = card.querySelector(".badge");
        st.className = "badge " + p.status;
        st.textContent = p.status === "active" ? "生效中" : p.status === "expired" ? "已到期" : esc(p.status);
        card.querySelector(".pname").textContent = p.name;
        card.querySelector(".life").textContent = "有效期至 " + (p.ends_at ? new Date(p.ends_at * 1000).toLocaleString("zh-CN") : "长期") + " · 剩 " + until(p.ends_at);
        var buckets = d.buckets.filter(function (b) { return b.plan_id === p.plan_id; });
        var pw = card.querySelector(".pwrap");
        if (pw.children.length !== buckets.length) pw.innerHTML = buckets.map(sectionHTML).join("");
        buckets.forEach(function (b, bi) { patchSection(pw.children[bi], b, bi, "", "", b.id); });
      });
    }
  } catch (e) {
    document.getElementById("dot").className = "dot bad";
    err.textContent = "获取失败：" + e.message;
    err.style.display = "block";
  }
}

function schedule(){
  if (timer) clearInterval(timer);
  timer = setInterval(function(){
    tick--;
    var el = document.getElementById("countdown");
    if (el) el.textContent = Math.max(tick,0) + " 秒后刷新";
    if (tick <= 0) { tick = REFRESH; load(); }
  }, 1000);
}

async function keyStatus() {
  try {
    var j = await (await fetch("/api/config")).json();
    document.getElementById("keystatus").textContent =
      j.has_key ? "已配置 " + j.masked + "（优先使用）" : "未配置（用内嵌浏览器登录态兜底）";
    if (j.refresh_seconds) {
      REFRESH = j.refresh_seconds; tick = REFRESH;
      document.getElementById("refreshsel").value = String(j.refresh_seconds);
      document.getElementById("subline").textContent = "每 " + (j.refresh_seconds >= 60 ? (j.refresh_seconds/60) + " 分钟" : j.refresh_seconds + " 秒") + "自动拉取 · 燃烧速率按最近 5 分钟～6 小时样本估算 · ";
      document.getElementById("subline").insertAdjacentHTML("beforeend", '<a href="https://bigmodel.cn/coding-plan/personal/usage" target="_blank">官方用量页（含用量明细/健康度/额度重置/加油包）↗</a>');
    }
  } catch (e) {}
}
async function saveKey(clear) {
  var v = document.getElementById("keyinput").value;
  var r = await fetch("/api/config", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(clear ? { clear: true } : { key: v }) });
  var j = await r.json();
  document.getElementById("keystatus").textContent = j.ok ? "已保存 ✓" : "保存失败：" + j.error;
  if (j.ok) { document.getElementById("keyinput").value = ""; keyStatus(); load(); }
}
async function saveRefresh(v) {
  var r = await fetch("/api/config", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_seconds: Number(v) }) });
  var j = await r.json();
  if (j.ok) { REFRESH = Number(v); tick = REFRESH; schedule(); keyStatus(); }
}

/* ---- 使用详情（官方 token-usage/usage-detail 数据；骨架一次构建，切换只打补丁不闪屏）---- */
var detailState = { days: 7, tab: "model", data: null };
function fmtTokD(n) {
  if (n >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1) + " 万";
  return String(Math.round(n));
}
function ensureDetailSkeleton(body) {
  if (body.dataset.built === "1") return;
  body.innerHTML = '<div class="metrics">'
    + '<div class="metric"><div class="mv" id="dTtl">—</div><div class="mk">总量 token</div></div>'
    + '<div class="metric"><div class="mv" id="dDly">—</div><div class="mk">日均 token</div></div>'
    + '<div class="metric"><div class="mv" id="dCh">—</div><div class="mk">缓存命中</div></div>'
    + '<div class="metric"><div class="mv" id="dPk">—</div><div class="mk">峰时占比</div></div>'
    + "</div>"
    + '<div class="bars" id="dBars"></div>'
    + '<div class="barAxis"><span id="dT0"></span><span id="dT1"></span></div>'
    + '<div class="legend"><span><i style="background:var(--acc)"></i>谷时</span><span><i style="background:var(--mid)"></i>峰时</span><span id="dGran"></span></div>'
    + '<div class="items" id="dItems"></div>';
  body.dataset.built = "1";
}
function renderDetail() {
  var body = document.getElementById("detailBody");
  if (!detailState.data) return; // 无数据时保持现状（可能还是上一次的内容），后台取数后补丁
  var sec = detailState.data[detailState.tab];
  if (!sec || sec.error) return;
  var s = sec.summary || {}, max = Math.max.apply(null, [1].concat(sec.totals || []));
  ensureDetailSkeleton(body);
  document.getElementById("dTtl").textContent = fmtTokD(s.total);
  document.getElementById("dDly").textContent = fmtTokD(s.daily);
  document.getElementById("dCh").textContent = (s.cacheHit * 100).toFixed(1) + "%";
  document.getElementById("dPk").textContent = (s.peakRate * 100).toFixed(0) + "%";
  var bars = (sec.totals || []).map(function (v, i) {
    var h = Math.max(2, Math.round(v / max * 84));
    var peak = (sec.periodTypes || [])[i] === "PEAK";
    var t = (sec.xTime || [])[i] || "";
    return '<div class="' + (peak ? "peak" : "") + '" style="height:' + h + 'px" title="' + esc(t.slice(5, 16)) + " · " + fmtTokD(v) + ' token' + (peak ? " · 峰时" : " · 谷时") + '"></div>';
  }).join("");
  var barsEl = document.getElementById("dBars");
  if (barsEl.dataset.sig !== sec.totals.join(",")) {
    barsEl.dataset.sig = sec.totals.join(",");
    barsEl.innerHTML = bars;
  }
  document.getElementById("dT0").textContent = ((sec.xTime || [])[0] || "").slice(5, 10);
  document.getElementById("dT1").textContent = ((sec.xTime || []).slice(-1)[0] || "").slice(5, 10);
  document.getElementById("dGran").textContent = "按" + (sec.granularity === "HOUR" ? "小时" : sec.granularity);
  var top = sec.items && sec.items[0] ? sec.items[0].total || 1 : 1;
  var items = (sec.items || []).slice(0, 8).map(function (it) {
    return '<div class="item"><span class="in" title="' + esc(it.name) + '">' + esc(it.name) + "</span>"
      + '<span class="ib"><i style="width:' + Math.max(2, Math.round((it.total || 0) / top * 100)) + '%"></i></span>'
      + '<span class="iv">' + fmtTokD(it.total) + "</span></div>";
  }).join("");
  var itemsEl = document.getElementById("dItems");
  if (itemsEl.dataset.sig !== items) { itemsEl.dataset.sig = items; itemsEl.innerHTML = items; }
}
async function loadDetail() {
  try {
    var r = await fetch("/api/detail?days=" + detailState.days);
    var j = await r.json();
    if (!j.ok) throw new Error(j.error || "未知错误");
    detailState.data = j.data;
    renderDetail();
  } catch (e) {
    document.getElementById("detailBody").innerHTML = '<div class="err2">获取失败：' + esc(e.message) + "</div>";
  }
}
document.getElementById("detailDays").addEventListener("click", function (e) {
  var b = e.target.closest("button"); if (!b || b.classList.contains("on")) return;
  detailState.days = Number(b.dataset.d);
  this.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
  loadDetail(); // 保留旧内容后台刷新，不做清屏
});
document.getElementById("detailTab").addEventListener("click", function (e) {
  var b = e.target.closest("button"); if (!b) return;
  detailState.tab = b.dataset.t;
  this.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
  renderDetail(); // 数据已在本地（model/mcp 一起取回），原位补丁零闪烁
});

/* ---- 系统健康度（官方 model-performance-day）---- */
var healthState = { days: 7, data: null };
/* 官方风格速度图：Y 轴刻度 + 网格线 + X 轴日期 + 上方图例（0 基准，刻度取 20 的倍数） */
function speedChart(d) {
  var W = 860, H = 320, padL = 56, padR = 20, padT = 30, padB = 48, n = (d.xTime || []).length;
  var all = (d.proMax || []).concat(d.lite || []).filter(function (v) { return v != null; });
  if (!all.length || n < 2) return '<div class="empty" style="padding:24px 0">暂无健康度数据</div>';
  var hiRaw = Math.max.apply(null, all);
  var step = 20;
  var hi = Math.max(step, Math.ceil(hiRaw / step) * step);
  var plotB = H - padB; // 网格底（0 刻度线）
  function y(v) { return padT + (1 - v / hi) * (plotB - padT); }
  function x(i) { return padL + i / (n - 1) * (W - padL - padR); }
  function pathOf(data) { return monotonePath(data.map(function (v, i) { return [x(i), y(v)]; })); }
  var svg = '<text x="' + padL + '" y="14" style="font:11px sans-serif" fill="var(--dim)">tokens/s</text>';
  for (var v = 0; v <= hi; v += step) {
    svg += '<line x1="' + padL + '" y1="' + y(v).toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y(v).toFixed(1) + '" stroke="rgba(128,140,160,.18)" stroke-width="1"/>'
      + '<text x="' + (padL - 12) + '" y="' + (y(v) + 4).toFixed(1) + '" text-anchor="end" style="font:11px var(--mono)" fill="var(--dim)">' + v + '</text>';
  }
  var every = Math.max(1, Math.ceil(n / 5));
  for (var i = 0; i < n; i += every) {
    svg += '<text x="' + x(i).toFixed(1) + '" y="' + (plotB + 24) + '" text-anchor="middle" style="font:11px var(--mono)" fill="var(--dim)">' + ((d.xTime || [])[i] || "").slice(5, 10) + '</text>';
  }
  if ((n - 1) % every !== 0) { // 末日期补齐（右对齐，避开均匀刻度）
    svg += '<text x="' + (W - padR) + '" y="' + (plotB + 24) + '" text-anchor="end" style="font:11px var(--mono)" fill="var(--dim)">' + ((d.xTime || [])[n - 1] || "").slice(5, 10) + '</text>';
  }
  svg += '<path d="' + pathOf(d.proMax || []) + '" fill="none" stroke="#4082F5" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<path d="' + pathOf(d.lite || []) + '" fill="none" stroke="#FF8E42" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>';
  return '<svg viewBox="0 0 ' + W + " " + H + '" style="width:100%;height:auto;display:block">' + svg + "</svg>";
}
function ensureHealthSkeleton(body) {
  if (body.dataset.built === "1") return;
  body.innerHTML = '<div class="lineLegend" style="margin:0 0 6px">'
    + '<span><i style="background:#4082F5;border-radius:99px;height:8px;width:8px"></i>Max&Pro 高峰期平均 Decode 速度</span>'
    + '<span><i style="background:#FF8E42;border-radius:99px;height:8px;width:8px"></i>Lite 高峰期平均 Decode 速度</span>'
    + '</div><div id="hSpeed"></div>';
  body.dataset.built = "1";
}
function renderHealth() {
  var body = document.getElementById("healthBody");
  if (!healthState.data) return;
  var d = healthState.data;
  ensureHealthSkeleton(body);
  var speed = document.getElementById("hSpeed");
  var sigS = d.xTime.join(",") + "|" + d.proMax.join(",") + "|" + d.lite.join(",");
  if (speed.dataset.sig !== sigS) {
    speed.dataset.sig = sigS;
    speed.innerHTML = speedChart(d);
  }
}
async function loadHealth() {
  try {
    var r = await fetch("/api/health?days=" + healthState.days);
    var j = await r.json();
    if (!j.ok) throw new Error(j.error || "未知错误");
    healthState.data = j.data;
    renderHealth();
  } catch (e) {
    document.getElementById("healthBody").innerHTML = '<div class="err2">获取失败：' + esc(e.message) + "</div>";
  }
}
document.getElementById("healthDays").addEventListener("click", function (e) {
  var b = e.target.closest("button"); if (!b || b.classList.contains("on")) return;
  healthState.days = Number(b.dataset.d);
  this.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
  loadHealth();
});

applyTheme(document.documentElement.getAttribute("data-theme") || "dark");
keyStatus();
schedule();
load();
loadDetail();
loadHealth();
</script></body></html>`;

/* ---------- HTTP 服务 ---------- */

const server = http.createServer((req, res) => {
  if (req.url === "/" || req.url.startsWith("/?")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(HTML);
  }
  if (req.url === "/api/usage") {
    Promise.allSettled([fetchBalance(), fetchCodingPlan(), fetchMcpQuota()])
      .then(([bal, cp, mcp]) => {
        const out = bal.status === "fulfilled" ? normalizeBalance(bal.value) : { server_time: 0, plans: [], buckets: [] };
        out.coding_plan = cp.status === "fulfilled" ? cp.value : { error: cp.reason?.message || "获取失败" };
        // ZCode MCP 额度并入编程套餐的额度位（排在两个窗口之后）；取不到时不出这一列，与面板/官方一致
        const mcpLimit = mcp.status === "fulfilled" ? mcp.value : null;
        if (mcpLimit && !out.coding_plan.error) out.coding_plan = { ...out.coding_plan, limits: [...out.coding_plan.limits, mcpLimit] };
        out.balance_error = bal.status === "rejected" ? bal.reason?.message : undefined;

        // 历史采样 + 速率（Coding Plan 为主；免费套餐桶一并记录）
        const current = new Map();
        for (const l of out.coding_plan.limits || []) current.set(l.id, l.used);
        for (const b of out.buckets) current.set(b.id, b.used);
        appendHistory(Object.fromEntries(current));
        out.rates = computeRates(current);
        out.history = historySeries();

        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, data: out }));
      });
    return;
  }
  if (req.url === "/api/detail" || req.url.startsWith("/api/detail?")) {
    const days = Number(new URL(req.url, "http://x").searchParams.get("days")) || 7;
    fetchUsageDetail(days)
      .then((data) => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, data }));
      })
      .catch((e) => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    return;
  }
  if (req.url === "/api/health" || req.url.startsWith("/api/health?")) {
    const days = Number(new URL(req.url, "http://x").searchParams.get("days")) || 7;
    fetchHealth(days)
      .then((data) => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, data }));
      })
      .catch((e) => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    return;
  }
  if (req.url === "/api/config" && req.method === "GET") {
    const key = configuredApiKey();
    const cfg = loadConfig();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({
      has_key: !!key, masked: key ? key.slice(0, 5) + "…" + key.slice(-4) : null,
      source: key ? "key" : "browser_session",
      refresh_seconds: cfg.refresh_seconds, sample_seconds: cfg.sample_seconds,
    }));
  }
  if (req.url === "/api/config" && req.method === "POST") {
    // 写接口校验：Host 必须是本服务地址（挡 DNS 重绑定），Origin 若存在必须是本站（挡跨站提交）
    const host = String(req.headers.host || "").toLowerCase();
    const origin = req.headers.origin;
    const hostOk = host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
    const originOk = !origin || origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`;
    if (!hostOk || !originOk) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: "仅接受本机同源请求" }));
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const payload = JSON.parse(body || "{}");
        const cfg = loadConfig();
        if (payload.clear) {
          delete cfg.coding_plan_key; // 清除后回退到内嵌浏览器登录态
        } else if (typeof payload.key === "string") {
          const submitted = payload.key.trim();
          if (submitted.length < 16 || submitted.length > 200) {
            throw new Error("Key 长度看起来不对（bigmodel 的 Key 是字母数字加点组成的字符串，约 49 个字符）");
          }
          cfg.coding_plan_key = submitted;
        } else if (payload.refresh_seconds != null) {
          const v = Math.floor(Number(payload.refresh_seconds));
          if (!(v >= 10 && v <= 3600)) throw new Error("刷新频率需在 10 秒 ~ 1 小时之间");
          cfg.refresh_seconds = v;
        } else if (payload.sample_seconds != null) {
          const v = Math.floor(Number(payload.sample_seconds));
          if (!(v >= 10 && v <= 3600)) throw new Error("采样间隔需在 10 秒 ~ 1 小时之间");
          cfg.sample_seconds = v;
        } else {
          throw new Error("没有可识别的配置项");
        }
        saveConfig(cfg);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  res.writeHead(404); res.end("not found");
});

function normalizeBalance(data) {
  const nowSec = Math.floor(Date.now() / 1000);
  const plans = (data.plans || []).map((p) => ({
    name: p.name || p.plan_id,
    description: p.description || "",
    status: p.status === "active" && p.ends_at && p.ends_at <= nowSec ? "expired" : (p.status || "unknown"),
    starts_at: p.starts_at,
    ends_at: p.ends_at,
    plan_id: p.plan_id, // 供前端按 plan_id 关联余额桶（不再按数组下标对位）
  }));
  const buckets = (data.balances || []).map((b) => {
    const used = b.used_units || 0;
    const total = b.total_units || 0;
    return {
      id: "sp:" + b.plan_id + "/" + b.show_name,
      show_name: b.show_name,
      used, total,
      remaining: b.remaining_units ?? Math.max(total - used, 0),
      percent: total > 0 ? Math.min(100, Math.round((used / total) * 1000) / 10) : 0,
      expires_at: b.expires_at || b.period_end,
      plan_id: b.plan_id,
      priority: b.priority ?? 0,
    };
  }).sort((a, b2) => b2.priority - a.priority);
  return { server_time: data.server_time || nowSec, fetched_at: Date.now(), plans, buckets };
}

server.listen(PORT, "127.0.0.1", () => {
  console.log(`GLM 用量看板 v2.2 已启动: http://127.0.0.1:${PORT}  (Ctrl+C 停止)`);
});
