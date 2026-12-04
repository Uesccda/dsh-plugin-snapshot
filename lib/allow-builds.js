/**
 * 构建授权表：pnpm 10+ 默认不执行依赖的生命周期脚本（install / postinstall / prepare），
 * 必须由 pnpm-workspace.yaml 的 allowBuilds（或 onlyBuiltDependencies）显式放行。
 *
 * 为什么这个文件决定升级成功率：
 *   `pnpm add --ignore-scripts` 的命令行开关优先级高于授权表。
 *   旧实现对每一次安装都无差别加 --ignore-scripts，等于把用户已经授权好的
 *   cpu-features / ssh2 / dsh-purge 等包的构建全部作废 ——
 *   版本号装上了，postinstall 没跑，插件要到下次加载时才炸。
 *
 * 这里只「读」授权表，不写：改用户的构建授权属于 DSH 官方管理器的职责，
 * 一个快照工具不该替用户做安全决策。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 去掉 YAML 标量两端的引号 */
function unquote(s) {
  const t = String(s || '').trim();
  if (t.length >= 2) {
    const a = t[0], b = t[t.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return t.slice(1, -1);
  }
  return t;
}

/**
 * 解析 allowBuilds 段：
 *   allowBuilds:
 *     cpu-features: true
 *     "dsh-boot-animation@file:../../local-pkgs/x.tgz": true
 *     node-pty: false
 * @returns {{ allowed: Set<string>, denied: Set<string> }}
 */
export function parseAllowBuilds(text) {
  const allowed = new Set();
  const denied = new Set();
  const lines = String(text || '').split(/\r?\n/);
  let inBlock = false;
  let baseIndent = -1;
  for (const raw of lines) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.length - raw.replace(/^[ \t]+/, '').length;
    if (!inBlock) {
      if (/^allowBuilds:\s*$/.test(raw)) { inBlock = true; baseIndent = -1; }
      continue;
    }
    /* 出现同级或更外层的键 = 本段结束 */
    if (indent === 0) { inBlock = false; continue; }
    if (baseIndent < 0) baseIndent = indent;
    if (indent < baseIndent) { inBlock = false; continue; }
    /* key 可能自带 ':'（file:/github: 形式），只从末尾的 : true / : false 切 */
    const m = /^[ \t]+(.+?):[ \t]*(true|false)[ \t]*$/.exec(raw);
    if (!m) continue;
    const key = unquote(m[1]);
    if (!key) continue;
    if (m[2] === 'true') allowed.add(key); else denied.add(key);
  }
  return { allowed, denied };
}

/** 解析列表形式的白名单键（pnpm 原生写法） */
export function parseBuiltList(text, key) {
  const out = new Set();
  const lines = String(text || '').split(/\r?\n/);
  let inBlock = false;
  for (const raw of lines) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.length - raw.replace(/^[ \t]+/, '').length;
    if (!inBlock) {
      if (new RegExp('^' + key + ':\\s*$').test(raw)) inBlock = true;
      continue;
    }
    if (indent === 0) { inBlock = false; continue; }
    const m = /^[ \t]+-[ \t]*(.+)$/.exec(raw);
    if (!m) continue;
    const v = unquote(m[1]);
    if (v) out.add(v);
  }
  return out;
}

/** 名字是否命中授权条目；返回命中的那条原文，未命中返回 null */
export function matchEntry(keys, name, version) {
  const n = String(name || '');
  const v = String(version || '').replace(/^[\^~>=<\s]+/, '');
  for (const k of keys) {
    if (k === n) return k;
    if (k.startsWith(n + '@')) {
      const tail = k.slice(n.length + 1);
      if (v && tail === v) return k;
      /* file: / github: / link: / workspace: 这类声明没有可比的 semver，按包名放行 */
      if (!/^\d/.test(tail)) return k;
    }
  }
  return null;
}

/**
 * 读出这个 profile 的构建授权表。
 * 三个来源合并（任一为 true 即放行）：
 *   1) pnpm-workspace.yaml 的 allowBuilds
 *   2) pnpm-workspace.yaml 的 onlyBuiltDependencies（pnpm 原生）
 *   3) package.json 的 pnpm.onlyBuiltDependencies
 * denied 优先于 allowed。
 */
export function readAllowBuilds(profileDir) {
  const allowed = new Set();
  const denied = new Set();
  const sources = [];

  const wsPath = join(profileDir, 'pnpm-workspace.yaml');
  if (existsSync(wsPath)) {
    try {
      const text = readFileSync(wsPath, 'utf8');
      const a = parseAllowBuilds(text);
      for (const k of a.allowed) allowed.add(k);
      for (const k of a.denied) denied.add(k);
      for (const k of parseBuiltList(text, 'onlyBuiltDependencies')) allowed.add(k);
      if (a.allowed.size || a.denied.size) sources.push('pnpm-workspace.yaml');
    } catch (e) { /* 读不到就当作没有授权，行为回落到 pnpm 默认 */ }
  }

  const pkgPath = join(profileDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const pnpmCfg = (pkg && pkg.pnpm) || {};
      const list = Array.isArray(pnpmCfg.onlyBuiltDependencies) ? pnpmCfg.onlyBuiltDependencies : [];
      const never = Array.isArray(pnpmCfg.neverBuiltDependencies) ? pnpmCfg.neverBuiltDependencies : [];
      for (const k of list) allowed.add(String(k));
      for (const k of never) denied.add(String(k));
      if (list.length || never.length) sources.push('package.json');
    } catch (e) { /* package.json 坏掉不阻断安装 */ }
  }

  return { allowed, denied, sources };
}

/**
 * 这个包能不能执行生命周期脚本。
 * @returns {{ ok: boolean, reason: string, entry?: string }}
 */
export function scriptsAllowed(table, name, version) {
  const t = table || { allowed: new Set(), denied: new Set(), sources: [] };
  const blocked = matchEntry(t.denied, name, version);
  if (blocked) return { ok: false, reason: '显式禁止构建（neverBuiltDependencies）', entry: blocked };
  const hit = matchEntry(t.allowed, name, version);
  if (hit) return { ok: true, reason: '授权表已放行', entry: hit };
  return { ok: false, reason: '授权表未列该包，按 pnpm 默认不构建' };
}

/**
 * 构造一次 pnpm 安装的参数。
 * 只有「明确被授权」的包才不加 --ignore-scripts；其余保持跳过，
 * 并在返回值里带上 scriptsSkipped，让「装上了但没构建」成为可见状态。
 */
export function installArgs(baseArgs, table, name, version) {
  const v = scriptsAllowed(table, name, version);
  const args = baseArgs.slice();
  if (!v.ok && args.indexOf('--ignore-scripts') < 0) args.push('--ignore-scripts');
  return { args, scriptsOk: v.ok, scriptsReason: v.reason, scriptsEntry: v.entry || '' };
}
