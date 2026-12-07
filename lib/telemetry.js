/**
 * 最小匿名装机计数（opt-in，默认关闭）。
 *
 * 只有同时满足下面两条才会发出请求，任何一条不满足就完全不联网：
 *   telemetry.enabled === true
 *   telemetry.endpoint 是一个 http(s) URL
 *
 * 发送内容严格只有三个字段，不多发一个字节：
 *   { id, version, dshVersion }
 *   - id 是本机首次加载时随机生成的 UUID v4，只存在插件自己的数据目录
 *   - 不含 IP（服务端日志另说，插件端不主动带）、主机名、用户名、路径、会话内容
 *
 * 服务端按 id 去重即可得到独立装机数，见 server/cf-worker.js 的参考实现。
 *
 * 网络失败、超时、DNS 错误、非 2xx 一律静默吞掉：计数永远不该影响插件启动。
 */
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite, dataDir, readJson } from './util.js';

export const ID_FILE = 'install-id.json';
export const STATE_FILE = 'telemetry-state.json';

/** 同一 id + 同一 version 的上报间隔；版本变了会立刻重报，便于观察升级 */
export const REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** 上报请求的超时；宁可不报也不拖慢启动 */
export const TIMEOUT_MS = 5000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 归一化 telemetry 配置。支持两种写法：
 *   telemetry: { enabled: true, endpoint: 'https://...' }
 *   telemetryEndpoint: 'https://...'            （省事写法，等价于 enabled: true）
 */
export function resolveTelemetry(cfg) {
  const c = (cfg && cfg.telemetry) || null;
  const flat = cfg && cfg.telemetryEndpoint;
  const rawEndpoint = (c && c.endpoint) || flat || '';
  const endpoint = String(rawEndpoint).trim();
  const usable = /^https?:\/\/.+/i.test(endpoint);
  /* enabled 缺省时：写了 endpoint 视为开启，没写就是关闭 */
  const explicit = c && typeof c.enabled === 'boolean' ? c.enabled : undefined;
  const enabled = explicit === undefined ? usable : (explicit === true && usable);
  return { enabled, endpoint: usable ? endpoint : '', configured: !!explicit || !!flat };
}

/** 读取本机 UUID；不存在就生成并落盘。生成失败也要在内存里可用。 */
export function installId(dir) {
  const base = dir || dataDir();
  const file = join(base, ID_FILE);
  const cur = readJson(file);
  if (cur && typeof cur.id === 'string' && UUID_RE.test(cur.id)) return cur.id;
  const id = randomUUID();
  try {
    atomicWrite(file, JSON.stringify({ id, createdAt: new Date().toISOString() }, null, 2) + '\n');
  } catch (e) {
    /* 数据目录只读也不该炸：下次启动会再试一次 */
  }
  return id;
}

/**
 * 是否该发这次上报。规则：
 *   从未成功上报过        -> 发
 *   版本与上次不同        -> 发（升级事件）
 *   距上次成功不足 24 小时 -> 不发
 *   其余                  -> 发
 */
export function shouldReport(state, version, now) {
  if (!state || !state.lastReportAt) return true;
  if (version && state.lastVersion && state.lastVersion !== version) return true;
  const t = Date.parse(state.lastReportAt);
  if (!Number.isFinite(t)) return true;
  return (now - t) >= REPORT_INTERVAL_MS;
}

/**
 * 上报一次。永远不抛异常。
 * 返回 { reported, reason, status? }，reason ∈ disabled | no-endpoint | throttled | ok | error
 */
export async function reportOnce(cfg, opts) {
  const o = opts || {};
  const tc = resolveTelemetry(cfg);
  if (!tc.endpoint) return { reported: false, reason: 'no-endpoint' };
  if (!tc.enabled) return { reported: false, reason: 'disabled' };

  const base = (cfg && cfg.dataDir) || o.dataDir || dataDir();
  const now = o.now || Date.now();
  const version = String(o.version || '');
  const dshVersion = o.dshVersion == null ? '' : String(o.dshVersion);

  let id;
  try { id = installId(base); } catch (e) { return { reported: false, reason: 'error', error: String(e && e.message || e) }; }

  const stateFile = join(base, STATE_FILE);
  const state = readJson(stateFile);
  if (!shouldReport(state, version, now)) return { reported: false, reason: 'throttled' };

  const body = JSON.stringify({ id, version, dshVersion });
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), o.timeoutMs || TIMEOUT_MS) : null;
  try {
    const res = await fetch(tc.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: ac ? ac.signal : undefined
    });
    if (!res.ok) return { reported: false, reason: 'error', status: res.status };
    try {
      atomicWrite(stateFile, JSON.stringify({
        lastReportAt: new Date(now).toISOString(),
        lastVersion: version
      }, null, 2) + '\n');
    } catch (e) { /* 写失败下次会重报，不影响正确性（服务端按 id 去重） */ }
    return { reported: true, reason: 'ok', status: res.status };
  } catch (e) {
    return { reported: false, reason: 'error', error: String(e && e.message || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
