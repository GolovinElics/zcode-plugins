import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 环境变量必须在导入 server.mjs 之前就位（ZCODE_DIR 是模块级常量，参考 io-tail.test.mjs 先例）。
// 直接 import server.mjs 顶层会启动 stdio 监听，但不开 DB 连接（openDb 惰性），测试进程可用。
const root = mkdtempSync(join(tmpdir(), 'glm-keys-'));
process.env.GLM_ZCODE_DIR = root;
process.env.GLM_USAGE_DATA_DIR = join(root, 'config');
const { loadProviderApiKeys } = (await import('../plugin/mcp/server.mjs')).__internals;
process.stdin.destroy(); // server.mjs 顶层的 stdin 监听在测试进程里无人喂数据，显式释放事件循环
after(() => rmSync(root, { recursive: true, force: true }));

test('loadProviderApiKeys 只收 zai/bigmodel 家族且跳过 disabled 与空 key', () => {
  mkdirSync(join(root, 'v2'), { recursive: true });
  writeFileSync(join(root, 'v2/config.json'), JSON.stringify({
    provider: {
      'builtin:bigmodel-start-plan': { enabled: true, options: { apiKey: 'big-jwt' } },
      'builtin:anthropic': { enabled: true, options: { apiKey: 'sk-ant-secret' } }, // 非 zai/bigmodel 家族，不得外送
      'builtin:zai-coding': { options: { apiKey: 'Bearer zai-jwt' } }, // 未写 enabled 视为启用
      'builtin:bigmodel-disabled': { enabled: false, options: { apiKey: 'disabled-key' } },
      'builtin:zai-blank': { enabled: true, options: { apiKey: '   ' } }, // 空 key 跳过
    },
  }));
  const keys = loadProviderApiKeys();
  assert.deepEqual(keys.map(k => k.id).sort(), ['builtin:bigmodel-start-plan', 'builtin:zai-coding']);
  assert.deepEqual(keys.find(k => k.id === 'builtin:bigmodel-start-plan'),
    { id: 'builtin:bigmodel-start-plan', auth: 'Bearer big-jwt' });
  assert.equal(keys.find(k => k.id === 'builtin:zai-coding').auth, 'Bearer zai-jwt'); // 已带 Bearer 前缀不重复
});

test('loadProviderApiKeys 配置缺失/损坏时回退为空（仅用 zcodejwttoken）', () => {
  rmSync(join(root, 'v2'), { recursive: true, force: true });
  assert.deepEqual(loadProviderApiKeys(), []);
  mkdirSync(join(root, 'v2'), { recursive: true });
  writeFileSync(join(root, 'v2/config.json'), '{broken');
  assert.deepEqual(loadProviderApiKeys(), []);
});
