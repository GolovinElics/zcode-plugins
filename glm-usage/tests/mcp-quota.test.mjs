import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 环境变量必须在导入 server.mjs 之前就位（ZCODE_DIR 是模块级常量，参考 provider-keys.test.mjs 先例）。
const root = mkdtempSync(join(tmpdir(), 'glm-mcp-quota-'));
process.env.GLM_ZCODE_DIR = root;
process.env.GLM_USAGE_DATA_DIR = join(root, 'config');
const { parseMcpUsage, mcpHeaders, fetchMcpQuota, resetMcpMemo } = (await import('../plugin/mcp/server.mjs')).__internals;
process.stdin.destroy();
after(() => rmSync(root, { recursive: true, force: true }));

// 官方 /api/v1/mcp/usage 的真实返回形态（2026-11-25 实测）；ok()/rejected 是 includeStatus 形态的网络应答，`.data` 才是接口 JSON
const sample = { code: 0, msg: '', data: { server_time: 1795541995, next_refresh_at: 1795622400, level: 'max', total_usage: { used: 0, limit: 1000, remaining: 1000 } } };
const rejected = { status: 403, data: { code: 3101, msg: 'coding plan is required' } };
const ok = (over = {}) => ({ status: 200, data: { ...sample, data: { ...sample.data, ...over } } });

// 假网络：按请求里的套餐凭据应答（answer[token] 是结果，Error 表示超时/断网），并记录每次请求
function fakeNetwork(answer) {
  const calls = [];
  const getJson = async (url, headers) => {
    calls.push({ url, headers });
    const token = headers['X-Bigmodel-Authorization'].replace('Bearer ', '');
    const o = answer[token];
    if (o instanceof Error) throw o;
    return o;
  };
  return { calls, getJson };
}
const cand = (identity, plan, token) => ({ identity, plan, headers: mcpHeaders('Bearer ' + token, 'Bearer ' + token) });
// 组合顺序：a 自身 → a 配 OAuth → b 自身 → b 配 OAuth（后两组套餐凭据都是 b，便于区分命中在哪一组）
const CANDIDATES = [cand('provider:a', 'self', 'a'), cand('provider:a', 'oauth:0', 'zai'), cand('provider:b', 'self', 'b'), cand('provider:b', 'oauth:0', 'bigmodel')];

test('parseMcpUsage 与官方同口径：按剩余量反推已用占比，异常响应返回 null', () => {
  assert.deepEqual(parseMcpUsage(sample), { id: 'cp:mcp', label: 'ZCode MCP', total: 1000, used: 0, remaining: 1000, percent: 0, reset_at: 1795622400 });
  const used = parseMcpUsage(ok({ total_usage: { used: 375, limit: 1000, remaining: 625 }, next_refresh_at: 1795622400.9 }).data);
  assert.equal(used.percent, 37.5); assert.equal(used.reset_at, 1795622400);
  assert.equal(parseMcpUsage(ok({ total_usage: { used: 5, limit: 1000, remaining: 5000 } }).data).remaining, 1000); // 剩余超过上限时截到上限
  assert.equal(parseMcpUsage(rejected.data), null); // 业务码非 0（凭据被拒）
  assert.equal(parseMcpUsage({ code: 0, data: { server_time: 1 } }), null); // 缺 total_usage
  assert.equal(parseMcpUsage(ok({ total_usage: { used: 0, limit: 0, remaining: 0 } }).data), null); // 没有这项额度
  assert.equal(parseMcpUsage(null), null);
  assert.equal(parseMcpUsage(ok({ next_refresh_at: undefined }).data).reset_at, null);
});

test('mcpHeaders 与官方请求头一致：账号 JWT + 套餐凭据 + 个人套餐范围', () => {
  assert.deepEqual(mcpHeaders('Bearer id', 'Bearer plan'), { Authorization: 'Bearer id', 'X-Bigmodel-Authorization': 'Bearer plan', 'Bigmodel-Target-Type': 'PERSONAL' });
});

test('逐个凭据组合尝试，命中后只发一次请求；组合失效时本轮换下一个并改记新组合', async () => {
  resetMcpMemo();
  let now = 1_000_000;
  const net = fakeNetwork({ a: rejected, zai: ok() });
  const first = await fetchMcpQuota({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => now });
  assert.equal(first.id, 'cp:mcp'); assert.equal(net.calls.length, 2);
  assert(net.calls.every((c) => c.url.endsWith('/api/v1/mcp/usage')));
  assert.equal(net.calls[0].headers.Authorization, 'Bearer a'); assert.equal(net.calls[0].headers['X-Bigmodel-Authorization'], 'Bearer a');
  assert.equal(net.calls[1].headers['X-Bigmodel-Authorization'], 'Bearer zai'); // 身份仍是 a，套餐凭据换成 OAuth token
  now += 5000;
  assert.equal((await fetchMcpQuota({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => now })).total, 1000);
  assert.equal(net.calls.length, 3); // 命中组合排在最前，一次成功
  assert.deepEqual(net.calls[2].headers, CANDIDATES[1].headers);
  // 原组合失效（如凭据轮换）：先试它，被拒后当轮继续试其余组合
  const rot = fakeNetwork({ a: rejected, zai: rejected, b: ok() });
  now += 5000;
  assert.equal((await fetchMcpQuota({ getJson: rot.getJson, candidates: () => CANDIDATES, now: () => now })).total, 1000);
  assert.equal(rot.calls.length, 3);
  assert.deepEqual(rot.calls.map((c) => c.headers['X-Bigmodel-Authorization']), ['Bearer zai', 'Bearer a', 'Bearer b']);
  rot.calls.length = 0;
  await fetchMcpQuota({ getJson: rot.getJson, candidates: () => CANDIDATES, now: () => now });
  assert.equal(rot.calls.length, 1); assert.deepEqual(rot.calls[0].headers, CANDIDATES[2].headers); // 下一次直接用新组合
});

test('全部组合被拒后一分钟内不再请求；网络错误立即停止并短暂退避', async () => {
  resetMcpMemo();
  let now = 2_000_000;
  const net = fakeNetwork({ a: rejected, zai: rejected, b: rejected, bigmodel: rejected });
  assert.equal(await fetchMcpQuota({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => now }), null);
  assert.equal(net.calls.length, 4); // 每个组合各试一次
  now += 59_000;
  assert.equal(await fetchMcpQuota({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => now }), null);
  assert.equal(net.calls.length, 4);
  now += 2000;
  await fetchMcpQuota({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => now });
  assert.equal(net.calls.length, 8); // 过了退避期才重试
  resetMcpMemo();
  now += 100_000;
  const down = fakeNetwork({ a: new Error('上游请求超时') });
  assert.equal(await fetchMcpQuota({ getJson: down.getJson, candidates: () => CANDIDATES, now: () => now }), null);
  assert.equal(down.calls.length, 1); // 断网时其余组合同样发不出去，不逐个空等
  now += 5000;
  await fetchMcpQuota({ getJson: down.getJson, candidates: () => CANDIDATES, now: () => now });
  assert.equal(down.calls.length, 1); // 10 秒退避内不重试
  now += 6000;
  await fetchMcpQuota({ getJson: down.getJson, candidates: () => CANDIDATES, now: () => now });
  assert.equal(down.calls.length, 2);
  resetMcpMemo();
});
