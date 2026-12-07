import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resolveTelemetry, installId, shouldReport, reportOnce,
  ID_FILE, STATE_FILE, REPORT_INTERVAL_MS
} from '../lib/telemetry.js';

const BASE = join(process.cwd(), '.tmp-telemetry-test');
function fresh() {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(BASE, { recursive: true });
  return BASE;
}

/* ---------- 配置归一化 ---------- */

test('telemetry 默认关闭：没写配置就不联网', () => {
  assert.equal(resolveTelemetry({}).enabled, false);
  assert.equal(resolveTelemetry({}).endpoint, '');
  assert.equal(resolveTelemetry(undefined).enabled, false);
});

test('写了 endpoint 视为开启（省事写法）', () => {
  const t = resolveTelemetry({ telemetry: { endpoint: 'https://x.dev/report' } });
  assert.equal(t.enabled, true);
});

test('扁平 telemetryEndpoint 等价于嵌套写法', () => {
  const t = resolveTelemetry({ telemetryEndpoint: 'https://x.dev/report' });
  assert.equal(t.enabled, true);
  assert.equal(t.endpoint, 'https://x.dev/report');
});

test('enabled:false 即使有 endpoint 也不发', () => {
  const t = resolveTelemetry({ telemetry: { enabled: false, endpoint: 'https://x.dev/report' } });
  assert.equal(t.enabled, false);
});

test('非 http(s) endpoint 一律视为未配置', () => {
  for (const bad of ['ftp://x', 'javascript:alert(1)', 'x.dev/report', '']) {
    const t = resolveTelemetry({ telemetry: { enabled: true, endpoint: bad } });
    assert.equal(t.enabled, false, bad);
    assert.equal(t.endpoint, '', bad);
  }
});

/* ---------- UUID ---------- */

test('installId 生成合法 UUID v4 并落盘', () => {
  const dir = fresh();
  const id = installId(dir);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(existsSync(join(dir, ID_FILE)));
  assert.equal(JSON.parse(readFileSync(join(dir, ID_FILE), 'utf8')).id, id);
});

test('installId 第二次调用返回同一个 id（同一台机器稳定）', () => {
  const dir = fresh();
  const a = installId(dir);
  const b = installId(dir);
  assert.equal(a, b);
});

test('install-id.json 损坏时重新生成，不抛异常', () => {
  const dir = fresh();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ID_FILE), '{ 坏掉的 json', 'utf8');
  const id = installId(dir);
  assert.match(id, /^[0-9a-f-]{36}$/i);
});

/* ---------- 节流规则 ---------- */

test('从未上报过 -> 发', () => {
  assert.equal(shouldReport(null, '0.4.0', Date.now()), true);
});

test('24 小时内同版本 -> 不发', () => {
  const now = Date.now();
  const state = { lastReportAt: new Date(now - 60 * 60 * 1000).toISOString(), lastVersion: '0.4.0' };
  assert.equal(shouldReport(state, '0.4.0', now), false);
});

test('超过 24 小时 -> 发', () => {
  const now = Date.now();
  const state = { lastReportAt: new Date(now - REPORT_INTERVAL_MS - 1000).toISOString(), lastVersion: '0.4.0' };
  assert.equal(shouldReport(state, '0.4.0', now), true);
});

test('版本变了立即发（用于观察升级）', () => {
  const now = Date.now();
  const state = { lastReportAt: new Date(now - 1000).toISOString(), lastVersion: '0.3.9' };
  assert.equal(shouldReport(state, '0.4.0', now), true);
});

test('时间戳损坏 -> 发，不卡死在节流里', () => {
  assert.equal(shouldReport({ lastReportAt: 'not-a-date', lastVersion: '0.4.0' }, '0.4.0', Date.now()), true);
});

/* ---------- 上报行为 ---------- */

test('未配置 endpoint 时 reportOnce 直接返回 no-endpoint，不发请求', async () => {
  const dir = fresh();
  const r = await reportOnce({ dataDir: dir }, { version: '0.4.0', dshVersion: '0.2.2-rc.5' });
  assert.equal(r.reported, false);
  assert.equal(r.reason, 'no-endpoint');
});

test('显式关闭时返回 disabled', async () => {
  const dir = fresh();
  const r = await reportOnce(
    { dataDir: dir, telemetry: { enabled: false, endpoint: 'https://example.invalid/x' } },
    { version: '0.4.0' }
  );
  assert.equal(r.reported, false);
  assert.equal(r.reason, 'disabled');
});

test('网络不可达时静默失败（reason=error，不抛）', async () => {
  const dir = fresh();
  const r = await reportOnce(
    { dataDir: dir, telemetry: { enabled: true, endpoint: 'http://127.0.0.1:1/report' } },
    { version: '0.4.0', timeoutMs: 1500 }
  );
  assert.equal(r.reported, false);
  assert.equal(r.reason, 'error');
});

test('上报成功后写 state，立即再报会被节流', async () => {
  const dir = fresh();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{"ok":true}', { status: 200 }); };
  try {
    const cfg = { dataDir: dir, telemetry: { enabled: true, endpoint: 'https://count.test/report' } };
    const first = await reportOnce(cfg, { version: '0.4.0', dshVersion: '0.2.2-rc.5' });
    assert.equal(first.reported, true);
    assert.equal(calls, 1);
    assert.ok(existsSync(join(dir, STATE_FILE)));

    const second = await reportOnce(cfg, { version: '0.4.0' });
    assert.equal(second.reported, false);
    assert.equal(second.reason, 'throttled');
    assert.equal(calls, 1, '第二次不该再发请求');
  } finally {
    globalThis.fetch = original;
  }
});

test('上报体只含 id / version / dshVersion 三个字段', async () => {
  const dir = fresh();
  const original = globalThis.fetch;
  let payload = null;
  globalThis.fetch = async (url, init) => { payload = JSON.parse(init.body); return new Response('{}', { status: 200 }); };
  try {
    await reportOnce(
      { dataDir: dir, telemetry: { enabled: true, endpoint: 'https://count.test/report' } },
      { version: '0.4.0', dshVersion: '0.2.2-rc.5' }
    );
    assert.deepEqual(Object.keys(payload).sort(), ['dshVersion', 'id', 'version']);
    assert.equal(payload.version, '0.4.0');
    assert.equal(payload.dshVersion, '0.2.2-rc.5');
  } finally {
    globalThis.fetch = original;
    rmSync(BASE, { recursive: true, force: true });
  }
});
