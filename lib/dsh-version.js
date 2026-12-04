/**
 * DSH 版本解析：兼容性判定的唯一事实来源。
 *
 * 为什么需要这个文件：插件跑在 DSH 进程内，`~/.dsh` 下没有版本文件、
 * profile 里也没有 @deepseek-ai/dsh，所以旧实现只能读 DSH_VERSION 环境变量，
 * 实际上恒为 null —— 兼容性判定永远返回 unknown，等于「照装不误」。
 *
 * 兜底链（先到先得）：
 *   1) 插件配置 dshVersion（用户显式指定，最可信）
 *   2) DSH_VERSION 环境变量
 *   3) resources/app.asar 里的 dsh/package.json（与桌面版同源）
 *   4) profile 里可能存在的 @deepseek-ai/dsh（旧布局）
 *
 * asar 用「扫描 + 括号配对」而不是硬编码偏移：不同 Electron 版本写出的头部
 * 前缀长度并不一致（实测本机 JSON 从 16 字节才开始），按偏移读必然错位。
 */
import { existsSync, openSync, readSync, closeSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';

/* ESM 里没有裸 require：original-fs 是 Electron 内建模块，只能经 createRequire 取 */
const nodeRequire = createRequire(import.meta.url);

const MAX_HEADER_PROBE = 24 * 1024 * 1024;

/**
 * 从 asar 头部缓冲区里切出 JSON 文本。
 * @returns {string|null}
 */
export function sliceAsarHeader(buf) {
  const anchor = Buffer.from('{"files"', 'utf8');
  const start = buf.indexOf(anchor);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < buf.length; i++) {
    const c = buf[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92) esc = true;
      else if (c === 34) inStr = false;
      continue;
    }
    if (c === 34) inStr = true;
    else if (c === 123) depth++;
    else if (c === 125) { depth--; if (depth === 0) return buf.slice(start, i + 1).toString('utf8'); }
  }
  return null;
}

/** 数据区起点 = 8 + 第二个 uint32（header pickle 长度） */
function asarDataOffset(head) {
  const pickleLen = head.readUInt32LE(4);
  if (!Number.isFinite(pickleLen) || pickleLen <= 0 || pickleLen > MAX_HEADER_PROBE) return -1;
  return 8 + pickleLen;
}

/** 读 asar 里任意文件的 Buffer；失败返回 null，不抛异常 */
function readFromAsar(fd, headerJson, innerPath) {
  const parts = innerPath.split('/');
  let node = { files: JSON.parse(headerJson) };
  for (const p of parts) {
    if (!node || !node.files || !node.files[p]) return null;
    node = node.files[p];
  }
  const head = Buffer.alloc(12);
  readSync(fd, head, 0, 12, 0);
  const base = asarDataOffset(head);
  if (base < 0) return null;
  const buf = Buffer.alloc(Number(node.size));
  readSync(fd, buf, 0, Number(node.size), base + Number(node.offset));
  return buf;
}

/**
 * 从安装目录的 app.asar 读 DSH 版本。
 * original-fs 用于绕开 Electron 对 *.asar 的归档拦截（普通 fs 读出来是 0 字节）。
 */
export function readDshVersionFromAsar(exePath) {
  try {
    const asarPath = join(dirname(exePath), 'resources', 'app.asar');
    if (!existsSync(asarPath)) return null;
    let rfs = null;
    try {
      const mod = nodeRequire('original-fs');
      rfs = mod && mod.openSync ? mod : null;
    } catch (e) { rfs = null; }
    const io = rfs || { openSync, readSync, closeSync };
    const fd = io.openSync(asarPath, 'r');
    try {
      const probe = Buffer.alloc(Math.min(MAX_HEADER_PROBE, 24 * 1024 * 1024));
      const n = io.readSync(fd, probe, 0, probe.length, 0);
      const headerJson = sliceAsarHeader(probe.slice(0, n));
      if (!headerJson) return null;
      const buf = readFromAsar(fd, headerJson, 'dsh/package.json');
      if (!buf) return null;
      const j = JSON.parse(buf.toString('utf8'));
      return j && j.version ? String(j.version) : null;
    } finally {
      try { io.closeSync(fd); } catch (e) { /* 忽略 */ }
    }
  } catch (e) { return null; }
}

/**
 * 解析当前宿主 DSH 版本。
 * @returns {{ version: string|null, source: string }}
 */
export function resolveDshVersion(profileDir, cfg) {
  const fromCfg = String((cfg && cfg.dshVersion) || '').trim();
  if (fromCfg) return { version: fromCfg, source: 'config' };

  const fromEnv = String((process.env && process.env.DSH_VERSION) || '').trim();
  if (fromEnv) return { version: fromEnv, source: 'env' };

  const fromAsar = readDshVersionFromAsar(process.execPath);
  if (fromAsar) return { version: fromAsar, source: 'asar' };

  try {
    const p = join(profileDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
    if (existsSync(p)) {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      if (j && j.version) return { version: String(j.version), source: 'profile' };
    }
  } catch (e) { /* 忽略 */ }

  return { version: null, source: 'none' };
}
