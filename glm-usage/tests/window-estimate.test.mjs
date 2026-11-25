import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpClient } from '../dev/mcp-client.mjs';

// 未收录模型的窗口估算：窗口至少容得下该模型「已完成」请求的最大输入（新模型发布当天内置表必然滞后，
// 固定 200k 兜底会把 70 万级的请求显示成 357% 已使用）
test('未收录模型按已完成请求的最大输入估算窗口，内置与配置优先', async () => {
  const root = mkdtempSync(join(tmpdir(), 'glm-window-'));
  mkdirSync(join(root, 'cli/db'), { recursive: true });
  const db = new DatabaseSync(join(root, 'cli/db/db.sqlite'));
  db.exec(`
    CREATE TABLE session(id TEXT, title TEXT, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_compacting INTEGER, time_deleted INTEGER);
    CREATE TABLE model_usage(id TEXT, session_id TEXT, started_at INTEGER, completed_at INTEGER, turn_id TEXT, model_id TEXT, status TEXT, query_source TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, error_type TEXT, finish_reason TEXT, attempt_index INTEGER);
    CREATE TABLE tool_usage(id TEXT, session_id TEXT, tool_call_id TEXT, tool_name TEXT, status TEXT, started_at INTEGER, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, output_bytes INTEGER);
    CREATE TABLE turn_usage(session_id TEXT, started_at INTEGER, cancelled_by_user INTEGER, context_exceeded INTEGER, status TEXT, error_type TEXT);
    CREATE TABLE part(id TEXT, session_id TEXT, message_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);
    CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
  `);
  const now = Date.now();
  const addSession = db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?)');
  const addStep = db.prepare('INSERT INTO model_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const session = (id, steps) => {
    addSession.run(id, id, '/w', null, now - 1000, now, null, null, null);
    steps.forEach(([model, status, input], i) => addStep.run(`${id}_${i}`, id, now - (steps.length - i), now, 'turn', model, status, 'main_turn', input, 10, 0, 0, 0, input + 10, 1000, 100, status === 'completed' ? null : 'provider_error', 'stop', 0));
  };
  session('sess_x', [['future-model-x', 'completed', 12000], ['future-model-x', 'completed', 300000], ['future-model-x', 'error', 900000]]); // 失败请求不构成窗口证据
  session('sess_y', [['future-model-y', 'completed', 2167288]]); // 超出全部档位：向上取整到 10 万
  session('sess_z', [['account:other/Future-Model-Z', 'completed', 1500]]); // 大小写与提供方前缀归一
  session('sess_w', [['future-model-w', 'completed', 200000]]); // 恰好等于默认档
  session('sess_none', []); // 没有任何请求
  session('sess_54', [['GLM-5.4', 'completed', 717215]]);
  session('sess_54f', [['glm-5.4-flash', 'completed', 100]]);
  session('sess_io', []); // 没有用量记录、但留有请求日志的老会话：模型与窗口取自日志
  db.close();
  const io = { request: { body: { model: 'GLM-5.4', messages: [{ role: 'user', content: 'hi' }] } }, response: { usage: { inputTokens: 1200, outputTokens: 30 } }, completedAt: new Date(now).toISOString() };
  mkdirSync(join(root, 'cli/rollout'), { recursive: true });
  writeFileSync(join(root, 'cli/rollout/model-io-sess_io.jsonl'), JSON.stringify(io) + '\n');
  const client = mcpClient({ GLM_ZCODE_DIR: root, GLM_USAGE_DATA_DIR: join(root, 'config') });
  const windowOf = async (id) => {
    const { model, window, window_source } = (await client.call('get_session_context', { session_id: id })).session;
    return { model, window, window_source };
  };
  try {
    assert.deepEqual(await windowOf('sess_x'), { model: 'future-model-x', window: 512000, window_source: '估算' });
    assert.deepEqual(await windowOf('sess_y'), { model: 'future-model-y', window: 2200000, window_source: '估算' });
    assert.deepEqual(await windowOf('sess_z'), { model: 'future-model-z', window: 200000, window_source: '估算' });
    assert.deepEqual(await windowOf('sess_w'), { model: 'future-model-w', window: 200000, window_source: '估算' });
    assert.deepEqual(await windowOf('sess_none'), { model: null, window: 200000, window_source: '估算' });
    assert.deepEqual(await windowOf('sess_io'), { model: 'glm-5.4', window: 1000000, window_source: '内置' });
    assert.deepEqual(await windowOf('sess_54'), { model: 'glm-5.4', window: 1000000, window_source: '内置' });
    assert.deepEqual(await windowOf('sess_54f'), { model: 'glm-5.4-flash', window: 1000000, window_source: '内置' });
    // 用户配置优先于估算与内置
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(join(root, 'config/config.json'), JSON.stringify({ context_windows: { 'future-model-z': 123456, 'glm-5.4': 900000 } }));
    assert.deepEqual(await windowOf('sess_z'), { model: 'future-model-z', window: 123456, window_source: '配置' });
    assert.deepEqual(await windowOf('sess_54'), { model: 'glm-5.4', window: 900000, window_source: '配置' });
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});
