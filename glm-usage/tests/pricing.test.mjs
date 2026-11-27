import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRICES_BUILTIN, normKey, tokenize, matchScore, sameModelVariant, recommendFor, normalizeLitellm, normalizeOpenRouter, mergeCatalog, toCny, costFrom } from '../plugin/mcp/pricing.mjs';
import { mcpClient } from '../dev/mcp-client.mjs';

test('normKey strips vendor/relay prefixes, variant suffixes and lowercases', () => {
  assert.equal(normKey('zai-api/GLM-5.3'), 'glm-5.3');
  assert.equal(normKey('z-ai/glm-5.3:batch'), 'glm-5.3');
  assert.equal(normKey('cloudflare/@cf/zai-org/glm-4.7-flash:free'), 'glm-4.7-flash');
  assert.equal(normKey('GLM-5.3-Flash'), 'glm-5.3-flash');
  assert.equal(tokenize('glm-5.3-flash').join(','), 'glm,5,3,flash');
});

test('matchScore: exact 1, cross-family 0, version-off is a low-confidence fallback, tier-word fallback', () => {
  assert.equal(matchScore('glm-5.3', 'zai/glm-5.3'), 1);
  assert.equal(matchScore('glm-5.3', 'deepseek-flash'), 0);
  const off = matchScore('gpt-5.2', 'gpt-5.1'); // 隔代：作低置信备选而非精确推荐
  assert.ok(off > 0.5 && off < 1);
  assert.ok(matchScore('glm-5.3-flash', 'glm-5.3') >= 0.75); // 前缀兜底
  assert.ok(matchScore('deepseek-chat', 'deepseek-reasoner') < 0.5); // 同族无版本号不足以推荐
});

test('matchScore 按位置比较版本号：数字对调不算匹配，公共前缀才计分', () => {
  // 曾经的误判：glm-5.4 与 glm-4.5 的数字集合相同 → 0.857「高置信」，4.5 的内置价被推荐并批量应用给 5.4
  assert.ok(matchScore('glm-5.4', 'glm-4.5') < 0.5);
  assert.ok(matchScore('glm-5.4', 'glm-4.7') < 0.5);
  const near = matchScore('glm-5.4', 'glm-5.3'); // 同主版本、次版本不同：低置信参考
  assert.ok(near > 0.5 && near < 0.8);
  assert.ok(matchScore('glm-5.4', 'glm-5') > near); // 家族基础版比隔一个次版本的邻居更近
  assert.ok(matchScore('glm-5', 'glm-5.3-flash') < 0.5); // 本地键更笼统且差着版本与档位：不抬到保底分
  assert.ok(matchScore('glm-5', 'glm-50') < 0.5); // 按词元而非字符串判断前缀
  assert.ok(matchScore('claude-sonnet-4.6', 'claude-opus-4.6') < 0.8); // 版本相同但档位不同：不是高置信
  assert.equal(matchScore('gpt-5.2-latest', 'gpt-5.2-preview') >= 0.8, true); // 仅中性后缀不同：保底
});

test('sameModelVariant：版本与档位都相同才算同一模型，中性后缀不影响', () => {
  assert.equal(sameModelVariant('GLM-5.3', 'zai/glm-5.3'), true);
  assert.equal(sameModelVariant('gpt-5.2-latest', 'gpt-5.2'), true);
  assert.equal(sameModelVariant('glm-5.4', 'glm-4.5'), false);
  assert.equal(sameModelVariant('glm-5.4', 'glm-5.3'), false);
  assert.equal(sameModelVariant('glm-5.3-flash', 'glm-5.3'), false); // 档位不同：牌价差一个量级
  assert.equal(sameModelVariant('deepseek-chat', 'deepseek-reasoner'), false);
  assert.equal(sameModelVariant('', 'x'), false);
});

test('推荐里只有同一模型的条目能当首选；新模型拿到的全是参考，不会被批量应用', () => {
  const cat = mergeCatalog({
    litellm: { 'glm-5': { in: 1, out: 3.2, cur: 'USD', vendor: 'zai', tier: 2 }, 'glm-5.2': { in: 1.4, out: 4.4, cur: 'USD', vendor: 'zai', tier: 2 } },
    openrouter: {},
  });
  const exact = recommendFor('GLM-5.3', cat, 7.2);
  assert.equal(exact[0].same_version, true); assert.equal(exact[0].confidence, 100);
  assert.equal(recommendFor('glm-5.4', cat, 7.2).some(r => r.same_version), false); // 目录里没有 5.4：没有可当首选的条目
  assert.equal(recommendFor('glm-5.4', cat, 7.2).some(r => r.key === 'glm-4.5'), false); // 4.5 不再出现在候选里
  // 目录（含内置）里没有 glm-5.2-flash：候选全是参考（glm-5.2 基础版 88%、glm-5.3-flash 50%），没有能当首选的
  const flash = recommendFor('glm-5.2-flash', cat, 7.2);
  assert.ok(flash.length > 0); assert.equal(flash.filter(r => r.same_version).length, 0); assert.ok(flash[0].confidence < 100);
  const withFlash = recommendFor('glm-5.3-flash', cat, 7.2); // 内置目录有 glm-5.3-flash：它是唯一的首选
  assert.equal(withFlash[0].key, 'glm-5.3-flash'); assert.equal(withFlash[0].same_version, true);
  assert.equal(withFlash.filter(r => r.same_version).length, 1); // glm-5.3 虽是 88% 的候选，也不是同一模型
});

test('recommendations prefer builtin official CNY, then source tier, with confidence', () => {
  const cat = mergeCatalog({
    litellm: { 'glm-5.3': { in: 1.4, out: 4.4, cur: 'USD', vendor: 'zai', tier: 2 }, 'gpt-5.2': { in: 1.75, out: 14, cur: 'USD', vendor: 'openai', tier: 2 } },
    openrouter: { 'glm-5.3': { in: 0.084, out: 3.6, cur: 'USD', vendor: 'z-ai', tier: 2 } },
  });
  const recs = recommendFor('GLM-5.3', cat, 7.2);
  assert.equal(recs[0].source, 'builtin');
  assert.deepEqual(recs[0].price_cny, [8, 28, 2, null]); // 缓存命中价随内置目录带出
  const gpt = recommendFor('gpt-5.2', cat, 7.2);
  assert.ok(gpt.length >= 1);
  assert.equal(gpt[0].confidence, 100);
  assert.ok(recommendFor('qwen-max', cat, 7.2).length === 0); // 目录未覆盖 → 无推荐而不是乱猜
});

test('litellm normalization: per-token→per-million, official beats relay on the same key, junk skipped', () => {
  const out = normalizeLitellm({
    'gpt-5.2': { input_cost_per_token: 0.00000175, output_cost_per_token: 0.000014 },
    'zai/glm-5.3': { input_cost_per_token: 0.0000014, output_cost_per_token: 0.0000044 },
    'aihubmix/glm-5.3': { input_cost_per_token: 0.00000113, output_cost_per_token: 0.00000394 },
    'broken/x': { input_cost_per_token: null, output_cost_per_token: 0.000002 },
    'zero/y': { input_cost_per_token: 0, output_cost_per_token: 0 },
  });
  assert.equal(out.get('gpt-5.2').in, 1.75);
  assert.equal(out.get('glm-5.3').tier, 2); // 官方 zai 条目压过 aihubmix 中转
  assert.equal(out.get('glm-5.3').in, 1.4);
  assert.ok(!out.has('x') && !out.has('y'));
});

test('cache prices flow through normalizers and merge (read + write, missing → null, 0 = free kept)', () => {
  const lit = normalizeLitellm({
    'anthropic/claude-sonnet-4.6': { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015, cache_read_input_token_cost: 0.0000003, cache_creation_input_token_cost: 0.00000375 },
    'relay/glm-5.2': { input_cost_per_token: 0.0000014, output_cost_per_token: 0.0000044, cache_read_input_token_cost: 0 }, // 0 = 缓存免费，保留
  });
  assert.deepEqual([lit.get('claude-sonnet-4.6').cr, lit.get('claude-sonnet-4.6').cw], [0.3, 3.75]);
  assert.equal(lit.get('glm-5.2').cr, 0);
  const or = normalizeOpenRouter({ data: [
    { id: 'deepseek/deepseek-chat', pricing: { prompt: '0.00000025', completion: '0.00000095', input_cache_read: '0.00000013' } },
  ] });
  assert.deepEqual([or.get('deepseek-chat').cr, or.get('deepseek-chat').cw], [0.13, null]);
  // 同键同级（两条中转归一为同一裸键）：一方缺缓存价时由同级条目补齐
  const or2 = normalizeOpenRouter({ data: [
    { id: 'relay-a/gpt-5.2', pricing: { prompt: '0.0000025', completion: '0.000018' } },
    { id: 'relay-b/gpt-5.2', pricing: { prompt: '0.0000025', completion: '0.000018', input_cache_read: '0.00000025' } },
  ] });
  assert.equal(or2.get('gpt-5.2').cr, 0.25);
});

test('costFrom: cache tokens priced separately, unconfigured cache falls back to input price', () => {
  const p4 = [8, 28, 2]; // GLM-5.3：输入 8 / 输出 28 / 缓存读 2（¥/百万）
  // 1M 输入其中 0.8M 缓存命中：0.2×8 + 0.8×2 = 3.2（若缓存按输入价则为 8）
  assert.equal(costFrom(p4, 1_000_000, 0, 800_000, 0), 3.2);
  // 缓存写（Claude 口径，写价 1.25 倍）：[3, 15, 0.3, 3.75]
  const claude = [3, 15, 0.3, 3.75];
  assert.equal(costFrom(claude, 1_000_000, 100_000, 0, 500_000), (0.5 * 3 + 0.5 * 3.75 + 0.1 * 15));
  // 未配置缓存价 → 缓存部分按输入价（保守，与旧行为一致）
  assert.equal(costFrom([8, 28], 1_000_000, 0, 800_000, 0), 8);
  // 负数/垃圾缓存量被钳到 0；价格缺失返回 null
  assert.equal(costFrom(p4, 1_000_000, 0, -5, 0), 8);
  assert.equal(costFrom(null, 1, 1), null);
});

test('openrouter normalization: per-token strings, :batch variants skipped, relay tiers kept when unique', () => {
  const out = normalizeOpenRouter({ data: [
    { id: 'z-ai/glm-5.3', pricing: { prompt: '0.000000084', completion: '0.0000036' } },
    { id: 'z-ai/glm-5.3:batch', pricing: { prompt: '0.00000045', completion: '0.000002' } },
    { id: 'some-relay/gpt-5.2', pricing: { prompt: '0.0000025', completion: '0.000018' } },
    { id: 'bad/no-price', pricing: {} },
  ] });
  assert.equal(out.get('glm-5.3').in, 0.084); // batch 变体被跳过，官方价保留
  assert.equal(out.get('gpt-5.2').tier, 1); // 中转参考
  assert.ok(!out.has('no-price'));
});

test('toCny converts USD with the configured rate and rounds cleanly', () => {
  assert.deepEqual(toCny({ in: 1.75, out: 14, cr: 0.175, cur: 'USD' }, 7.2), [12.6, 100.8, 1.26, null]);
  assert.deepEqual(toCny({ in: 2, out: 8, cr: 2, cur: 'CNY' }, 7.2), [2, 8, 2, null]);
});

test('builtin catalog covers the four vendors the user asked for', () => {
  for (const prefix of ['glm-', 'deepseek-', 'gpt-', 'claude-']) {
    assert.ok(Object.keys(PRICES_BUILTIN).some(k => k.startsWith(prefix)), prefix);
  }
});

test('MCP end-to-end: set/get/apply recommendations persist normalized keys in config', async () => {
  const root = mkdtempSync(join(tmpdir(), 'glm-price-test-'));
  const client = mcpClient({ GLM_ZCODE_DIR: join(root, 'zcode'), GLM_USAGE_DATA_DIR: join(root, 'data') });
  try {
    const before = await client.call('get_pricing');
    assert.ok(before.catalog.builtin >= 12);
    assert.equal(before.usd_cny, 7.2);
    const rec = before.local_models.length === 0 || before; // 无本地 DB → 本地模型来自配置，初始为空
    assert.deepEqual(before.local_models, []);

    const applied = await client.call('set_prices', { prices: { 'zai-api/GLM-5.3': [8, 28] }, meta: { 'zai-api/GLM-5.3': { source: 'builtin', at: 1 } } });
    assert.equal(applied.applied, 1);
    const cfg = JSON.parse(readFileSync(join(root, 'data/config.json'), 'utf8'));
    assert.deepEqual(cfg.prices['glm-5.3'], [8, 28]); // 归一化键落盘
    assert.equal(cfg.price_meta['glm-5.3'].source, 'builtin');

    // 缓存价：4 元组（null 占位剔除后落盘），推荐里带出缓存价
    await client.call('set_prices', { prices: { 'gpt-5.2': [1.75, 14, 0.175, null] } });
    const cfg2 = JSON.parse(readFileSync(join(root, 'data/config.json'), 'utf8'));
    assert.deepEqual(cfg2.prices['gpt-5.2'], [1.75, 14, 0.175]);
    const rowCache = (await client.call('get_pricing')).local_models.find(m => m.norm === 'gpt-5.2');
    assert.deepEqual(rowCache.price, [1.75, 14, 0.175]);
    assert.equal(rowCache.recs[0].price_cny[2], 1.26); // 内置目录 OpenAI 缓存读价按汇率换算

    const after = await client.call('get_pricing');
    const row = after.local_models.find(m => m.norm === 'glm-5.3');
    assert.ok(row); assert.deepEqual(row.price, [8, 28]);
    assert.ok(row.recs.length >= 1 && row.recs[0].confidence === 100); // 内置推荐命中

    // 检索结果按「与检索词是否同一模型」标注：完整 key 命中为 true，家族前缀下各条目互为不同模型
    const exactSearch = await client.call('get_pricing', { query: 'gpt-5.2' });
    assert.equal(exactSearch.search.find(s => s.key === 'gpt-5.2').same_version, true);
    const search = await client.call('get_pricing', { query: 'gpt' });
    assert.ok(search.search.some(s => s.key === 'gpt-5.2'));
    assert.equal(search.search.find(s => s.key === 'gpt-5.2').same_version, false);
    assert.equal(search.search.find(s => s.key === 'gpt-5.1').same_version, false);
    assert.equal(after.local_models.find(m => m.norm === 'gpt-5.2').price_off_model, false); // 手动设置、无来源条目：正常

    // "*" 兜底价可设置（priceFor 在模型未单配时读它）；旧实现静默忽略非 null 的 "*"
    await client.call('set_prices', { prices: { '*': [3, 9] }, meta: { '*': { source: 'manual', at: 2 } } });
    const starCfg = JSON.parse(readFileSync(join(root, 'data/config.json'), 'utf8'));
    assert.deepEqual(starCfg.prices['*'], [3, 9]);
    const starRow = (await client.call('get_pricing')).local_models.find(m => m.norm === '*');
    assert.ok(starRow && Array.isArray(starRow.price)); // 配置键即使无调用记录也列出
    await client.call('set_prices', { prices: { '*': null } });
    assert.ok(!Object.hasOwn(JSON.parse(readFileSync(join(root, 'data/config.json'), 'utf8')).prices, '*'));

    // 复现 glm-5.4 ← glm-4.5 的误匹配：现价按别的模型条目应用而来 → 行上标出；推荐里没有能当首选的条目
    await client.call('set_prices', { prices: { 'glm-5.4': [2, 8] }, meta: { 'glm-5.4': { source: 'builtin', at: 1, name: 'glm-4.5' } } });
    const off = (await client.call('get_pricing')).local_models.find(m => m.norm === 'glm-5.4');
    assert.equal(off.price_off_model, true);
    assert.equal(off.recs.some(r => r.same_version), false); assert.equal(off.recs.some(r => r.key === 'glm-4.5'), false);

    await assert.rejects(() => client.call('set_prices', { prices: { bad: [-1, 2] } }), /价格需为/);
    await assert.rejects(() => client.call('set_prices', { prices: { bad: ['x', 2] } }), /价格需为/);
    await assert.rejects(() => client.call('set_prices', { usd_cny: 99 }), /usd_cny/);
    await assert.rejects(() => client.call('sync_pricing', { source: 'nope' }), /未知价格源/);

    const removed = await client.call('set_prices', { prices: { 'GLM-5.3': null } });
    assert.equal(removed.removed, 1);
    const cleared = await client.call('get_pricing');
    assert.ok(!cleared.local_models.some(m => m.norm === 'glm-5.3'));
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});

test('MCP e2e: 内部 null 保留原位只裁尾部，原型链键不落盘', async () => {
  const root = mkdtempSync(join(tmpdir(), 'glm-price-null-'));
  const client = mcpClient({ GLM_ZCODE_DIR: join(root, 'zcode'), GLM_USAGE_DATA_DIR: join(root, 'data') });
  try {
    // 内部 null：[in,out,null,cw] 表示缓存读未配置而缓存写已配置。旧实现 filter(v=>v!=null)
    // 会把它压成 [5,25,6.25]，缓存写价 6.25 被静默当成缓存读价落盘。
    await client.call('set_prices', { prices: { 'null-gap': [5, 25, null, 6.25] } });
    const cfg = JSON.parse(readFileSync(join(root, 'data/config.json'), 'utf8'));
    assert.deepEqual(cfg.prices['null-gap'], [5, 25, null, 6.25]); // 内部 null 原位保留、无位移
    const row = (await client.call('get_pricing')).local_models.find(m => m.norm === 'null-gap');
    assert.ok(row, '配置键即使本地无调用记录也应列出');
    assert.equal(row.price[2], null);
    assert.equal(row.price[3], 6.25);
    // 尾部 null 仍只裁剪（沿用既有语义）：[8,28,null,null] → [8,28]
    await client.call('set_prices', { prices: { 'tail-null': [8, 28, null, null] } });
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'data/config.json'), 'utf8')).prices['tail-null'], [8, 28]);
    // 必填位缺失（[null,25]）必须拒绝：旧实现会把 25 前移成输入价
    await assert.rejects(() => client.call('set_prices', { prices: { 'bad-head': [null, 25] } }), /价格需为/);
    // 原型链污染防护：JSON 往返后 "__proto__" 是 own property，服务端逐键跳过，不落盘
    const r = await client.call('set_prices', { prices: JSON.parse('{"__proto__":[8,28]}') });
    assert.equal(r.applied, 0);
    const cfg2 = JSON.parse(readFileSync(join(root, 'data/config.json'), 'utf8'));
    assert.ok(!Object.hasOwn(cfg2.prices, '__proto__'), 'prices 不得含 __proto__ own property');
    assert.ok(!Object.hasOwn(cfg2.prices, 'constructor') && !Object.hasOwn(cfg2.prices, 'prototype'));
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});
