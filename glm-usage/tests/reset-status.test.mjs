import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 环境变量必须在导入 server.mjs 之前就位（ZCODE_DIR 是模块级常量，参考 mcp-quota.test.mjs 先例）。
const root = mkdtempSync(join(tmpdir(), 'glm-reset-status-'));
process.env.GLM_ZCODE_DIR = root;
process.env.GLM_USAGE_DATA_DIR = join(root, 'config');
const { parseResetStatus, fetchResetStatus, resetResetMemo } = (await import('../plugin/mcp/server.mjs')).__internals;
process.stdin.destroy();
after(() => rmSync(root, { recursive: true, force: true }));

// 官方 /api/v1/coding-plan/reset/status 的真实返回形态（2026-11-28 实测）：expire_at 毫秒、server_time 秒
const sample = { code: 0, msg: 'success', data: { available_five_hour_resets: [], available_week_resets: [{ expire_at: 1798387199000 }], latest_five_hour_reset_history: { used_at: 1795600928000 }, latest_week_reset_history: null, has_unread_history: false, server_time: 1795880283 } };
const rejected = { status: 403, data: { code: 3101, msg: 'coding plan is required' } };
const ok = (over = {}) => ({ status: 200, data: { ...sample, data: { ...sample.data, ...over } } });
const NOW = 1795880283000; // server_time 对应的毫秒时刻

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
const mcpHeaders = (t) => ({ Authorization: 'Bearer ' + t, 'X-Bigmodel-Authorization': 'Bearer ' + t, 'Bigmodel-Target-Type': 'PERSONAL' });
const CANDIDATES = [
  { identity: 'provider:a', plan: 'self', headers: mcpHeaders('a') },
  { identity: 'provider:a', plan: 'oauth:0', headers: mcpHeaders('zai') },
  { identity: 'provider:b', plan: 'self', headers: mcpHeaders('b') },
];

test('parseResetStatus 按类型拆分未过期机会，取最早到期为剩余时间读数', () => {
  assert.deepEqual(parseResetStatus(sample, NOW), { five_hour: null, week: { count: 1, expire_at: 1798387199000 }, server_time: 1795880283 });
  const both = parseResetStatus(ok({
    available_five_hour_resets: [{ expire_at: 1796000000000 }],
    available_week_resets: [{ expire_at: 1799000000000 }, { expire_at: 1798000000000 }],
  }).data, NOW);
  assert.deepEqual(both.five_hour, { count: 1, expire_at: 1796000000000 });
  assert.deepEqual(both.week, { count: 2, expire_at: 1798000000000 }); // 剩余时间取最早到期
  assert.equal(parseResetStatus(ok({ available_week_resets: [{ expire_at: NOW - 1 }] }).data, NOW).week, null); // 已过期不算
  assert.equal(parseResetStatus(ok({ available_week_resets: [{ expire_at: 'bad' }, {}] }).data, NOW).week, null); // 非法字段过滤
  assert.equal(parseResetStatus(rejected.data, NOW), null); // 业务码非 0（凭据被拒）
  assert.equal(parseResetStatus(null, NOW), null);
  assert.equal(parseResetStatus(ok({ server_time: 123.9 }).data, NOW).server_time, 123); // 秒取整
});

test('重置状态只读：请求只落 GET /status，绝不触碰 /use 或 /opportunity', async () => {
  resetResetMemo();
  const net = fakeNetwork({ a: ok() });
  await fetchResetStatus({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => NOW });
  assert.equal(net.calls.length, 1);
  assert(net.calls.every((c) => c.url.endsWith('/api/v1/coding-plan/reset/status')));
  assert(net.calls.every((c) => !c.url.includes('/use') && !c.url.includes('/opportunity')));
  resetResetMemo();
});

test('逐个凭据组合尝试；命中后 60s 内直接复用缓存不再发请求', async () => {
  resetResetMemo();
  const net = fakeNetwork({ a: rejected, zai: ok() });
  const first = await fetchResetStatus({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => NOW });
  assert.equal(first.week.count, 1);
  assert.equal(net.calls.length, 2);
  assert.equal(net.calls[1].headers['X-Bigmodel-Authorization'], 'Bearer zai');
  assert.deepEqual(await fetchResetStatus({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => NOW + 59_000 }), first);
  assert.equal(net.calls.length, 2); // 命中 TTL 内零请求
  assert.deepEqual(await fetchResetStatus({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => NOW + 61_000 }), first);
  assert.equal(net.calls.length, 3); // TTL 过期后按命中组合单发一次
  assert.deepEqual(net.calls[2].headers, CANDIDATES[1].headers);
  resetResetMemo();
});

test('全部组合被拒后一分钟内不再请求；网络错误立即停止并短暂退避', async () => {
  resetResetMemo();
  const net = fakeNetwork({ a: rejected, zai: rejected, b: rejected });
  assert.equal(await fetchResetStatus({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => NOW }), null);
  assert.equal(net.calls.length, 3);
  assert.equal(await fetchResetStatus({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => NOW + 59_000 }), null);
  assert.equal(net.calls.length, 3);
  await fetchResetStatus({ getJson: net.getJson, candidates: () => CANDIDATES, now: () => NOW + 61_000 });
  assert.equal(net.calls.length, 6); // 过了退避期才重试
  resetResetMemo();
  const down = fakeNetwork({ a: new Error('上游请求超时') });
  assert.equal(await fetchResetStatus({ getJson: down.getJson, candidates: () => CANDIDATES, now: () => NOW }), null);
  assert.equal(down.calls.length, 1); // 断网时其余组合同样发不出去，不逐个空等
  await fetchResetStatus({ getJson: down.getJson, candidates: () => CANDIDATES, now: () => NOW + 5000 });
  assert.equal(down.calls.length, 1); // 10 秒退避内不重试
  await fetchResetStatus({ getJson: down.getJson, candidates: () => CANDIDATES, now: () => NOW + 11_000 });
  assert.equal(down.calls.length, 2);
  resetResetMemo();
});
