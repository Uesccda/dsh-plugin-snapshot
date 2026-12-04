/**
 * 诊断：静态扫描已安装插件，给出兼容性、互斥与检查优先级。
 * 只读，不修改任何文件；结论都标注为「静态线索」，不是运行时验证。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readProfile, readLockVersions } from './profile.js';
import { parseSemver, cmpSemver, shortVer } from './util.js';

const MAX_JSON = 4 * 1024 * 1024;

/** 解析一条范围 token（支持 >= <= > < ^ ~ = 与裸版本），无法解析返回 null */
function parseRange(tok) {
  const t = String(tok).trim();
  let op = '=';
  let rest = t;
  for (const o of ['>=', '<=', '^', '~', '>', '<', '=']) {
    if (t.indexOf(o) === 0) { op = o; rest = t.slice(o.length); break; }
  }
  const v = parseSemver(rest);
  return v ? { op, v } : null;
}

/**
 * engines.dsh 是否满足：true / false / null（无法判定）。
 *
 * npm 的 engines 常用多段 OR，例如
 *   ">=0.1.6-0 <0.2.0 || >=0.2.0-0 <0.3.0 || >=0.2.2-0 <0.3.0"
 * 旧实现按空格切分后一遇到 "||" 就整段放弃，把合法多段范围读成「不满足」，
 * 进而把本该升级的插件判成 incompatible 挡在门外（桌面版 v3.2.9 修复项）。
 * 正确语义：先按 || 切组，组内各段必须全部成立，任一组成立即满足。
 */
function satisfiesRange(version, range) {
  const v = parseSemver(version);
  if (!v) return null;
  const groups = String(range).split('||').map((s) => s.trim()).filter(Boolean);
  if (!groups.length) return null;
  let anyKnown = false;

  const matchGroup = (group) => {
    const parts = group.split(/\s+/).filter(Boolean);
    if (!parts.length) return 'unknown';
    for (const p of parts) {
      if (p.indexOf('*') >= 0) return 'unknown';
      const r = parseRange(p);
      if (!r) return 'unknown';
      /* 丢掉 prerelease 会让 >=3.2.2-beta.1 判错，必须带上 */
      const base = r.v.major + '.' + r.v.minor + '.' + r.v.patch + (r.v.pre ? '-' + r.v.pre : '');
      const c = cmpSemver(version, base);
      if (c === null) return 'unknown';
      if (r.op === '=' && c !== 0) return false;
      if (r.op === '>' && c <= 0) return false;
      if (r.op === '>=' && c < 0) return false;
      if (r.op === '<' && c >= 0) return false;
      if (r.op === '<=' && c > 0) return false;
      /* ^0.2.3 只允许 0.2.x；^0.0.3 只允许 0.0.3 */
      if (r.op === '^') {
        if (c < 0) return false;
        if (r.v.major > 0) { if (v.major !== r.v.major) return false; }
        else if (r.v.minor > 0) { if (v.major !== 0 || v.minor !== r.v.minor) return false; }
        else if (v.major !== 0 || v.minor !== 0 || v.patch !== r.v.patch) return false;
      }
      if (r.op === '~' && (v.major !== r.v.major || v.minor !== r.v.minor || c < 0)) return false;
    }
    return true;
  };

  for (const g of groups) {
    const res = matchGroup(g);
    if (res === true) return true;
    if (res === false) anyKnown = true;
  }
  return anyKnown ? false : null;
}

/** 兼容性判定：否定声明优先于肯定声明（incompatible 绝不能被读成兼容） */
export function judgeCompatibility(pkg, dshVersion) {
  const cur = parseSemver(dshVersion);
  const dshField = (pkg && pkg.dsh) || {};
  const rel = (dshField.compatibility && dshField.compatibility.dshReleases) || null;
  const out = { state: 'unknown', label: '未声明', detail: '', declared: [], current: dshVersion };

  if (rel && typeof rel === 'object') {
    const keys = Object.keys(rel);
    out.declared = keys.map((k) => k + ' -> ' + rel[k]);
    let denyKey = null;
    let allowExact = null;
    let allowOpen = false;
    for (const k of keys) {
      const raw = String(k).trim();
      const isOpen = raw.slice(-1) === '+';
      const ver = isOpen ? raw.slice(0, -1) : raw;
      const val = String(rel[k] === undefined ? '' : rel[k]).toLowerCase().trim();
      const isDeny = /^(in|not|no|un|non|unsupported)/.test(val);
      const isPartial = val.indexOf('partial') === 0;
      const isAllow = /compat|^full$|^yes$|^true$|^supported$|^ok$/.test(val);
      if (!isDeny && !isPartial && !isAllow) continue;
      if (!cur) continue;
      const covers = isOpen ? (!!parseSemver(ver) && cmpSemver(dshVersion, ver) >= 0) : (cmpSemver(dshVersion, ver) === 0);
      if (!covers) continue;
      if (isDeny || isPartial) denyKey = raw + ' = ' + rel[k];
      else if (isOpen) allowOpen = true;
      else allowExact = ver;
    }
    if (denyKey) {
      out.state = 'incompatible';
      out.label = '明确不兼容';
      out.detail = '作者显式声明 ' + denyKey + '，当前 DSH ' + dshVersion + ' 不在支持范围';
      return out;
    }
    if (allowExact) { out.state = 'compatible'; out.label = '已验证兼容'; out.detail = '显式声明 ' + allowExact + ' 兼容'; return out; }
    if (allowOpen) { out.state = 'compatible'; out.label = '区间兼容'; out.detail = '当前版本落在声明的开放区间内'; return out; }
    out.state = 'untested';
    out.label = '未验证';
    out.detail = '声明范围不含 ' + (dshVersion || '未知版本') + '；风险未知，建议先在测试环境验证';
    return out;
  }
  /* engines.dsh 与 peerDependencies["@deepseek-ai/dsh"] 都算作者声明的版本要求。
     桌面版 v3.3.2 之前只读 engines，导致把要求写在 peer 里的包
     （如 liangshen 0.4.22）先装机失败再回滚。两个来源都要看，否定优先。 */
  const eng = (pkg && pkg.engines) || {};
  const peer = (pkg && pkg.peerDependencies) || {};
  const ranges = [];
  if (eng.dsh) ranges.push({ from: 'engines.dsh', range: String(eng.dsh) });
  if (peer['@deepseek-ai/dsh']) ranges.push({ from: 'peerDependencies', range: String(peer['@deepseek-ai/dsh']) });

  if (ranges.length) {
    out.declared = ranges.map((r) => r.from + ': ' + r.range);
    let denied = null;
    let satisfied = null;
    for (const r of ranges) {
      const sat = satisfiesRange(dshVersion, r.range);
      if (sat === false) { denied = r; break; }
      if (sat === true) satisfied = r;
    }
    if (denied) {
      out.state = 'incompatible';
      out.label = '不满足版本约束';
      out.detail = '作者在 ' + denied.from + ' 声明 ' + denied.range + '，当前 DSH ' + (dshVersion || '未知') + ' 不满足';
      return out;
    }
    if (satisfied) {
      out.state = 'compatible';
      out.label = '满足版本约束';
      out.detail = '当前 DSH ' + dshVersion + ' 满足 ' + satisfied.from + ' = ' + satisfied.range;
      return out;
    }
    out.state = 'untested';
    out.label = '约束无法判定';
    out.detail = '声明了 ' + ranges.map((r) => r.from + '=' + r.range).join('、') + '，但当前版本无法解析，风险未知';
    return out;
  }

  out.detail = '插件未声明任何 DSH 版本兼容信息';
  return out;
}

function patchIds(text) {
  /* 早期实现用「缩进 >= 4 空格」判断 insert 块边界，2 空格缩进的合法 YAML 会漏采。
     改为记录 insert 行自身的缩进深度，块结束条件与宽度无关。 */
  const ids = [];
  let inInsert = false;
  let insertIndent = -1;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const indent = (line.match(/^\s*/) || [''])[0].length;
    if (/^\s*-?\s*insert:\s*$/.test(line)) { inInsert = true; insertIndent = indent; continue; }
    if (!inInsert) continue;
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const m = /^\s*-?\s*id:\s*['"]?([^\s#'"]+)['"]?\s*$/.exec(line);
    if (m) { ids.push(m[1]); continue; }
    /* 出现与 insert 同级或更浅的键，说明块已结束 */
    if (indent <= insertIndent && /^\s*-?\s*[a-zA-Z_]+:/.test(line)) { inInsert = false; }
  }
  return Array.from(new Set(ids));
}

function hasNative(dir) {
  /* 早期实现只扫 build/prebuilds/native 三个目录名，.node 放在 lib/ 或 dist/ 会漏报。
     改为全树递归（深度上限 4、条目上限 2000），每层 readdir 单独 catch。 */
  let seen = 0;
  const walk = (d, depth) => {
    if (depth > 4 || seen > 2000) return false;
    let items = [];
    try { items = readdirSync(d, { withFileTypes: true }); } catch (e) { return false; }
    for (const e of items) {
      if (++seen > 2000) return false;
      if (e.isFile() && e.name.endsWith('.node')) return true;
      if (e.isDirectory()) {
        const n = e.name;
        if (n === 'node_modules' || n === '.git' || n === 'test' || n === 'tests' || n === 'docs') continue;
        if (walk(join(d, n), depth + 1)) return true;
      }
    }
    return false;
  };
  return walk(dir, 0);
}

export function scanPlugins(profileDir, dshVersion) {
  const prof = readProfile(profileDir);
  const lock = readLockVersions(profileDir);
  const nm = join(profileDir, 'node_modules');
  const items = [];
  for (const name of Object.keys(prof.deps)) {
    const dir = join(nm, ...name.split('/'));
    /* bundles 不存在或为空时无法判断启用状态：标 null 而不是一律 false */
    const hasBundleList = Array.isArray(prof.bundles) && prof.bundles.length > 0;
    const enabled = hasBundleList ? (prof.bundles.indexOf(name) >= 0) : null;
    const pkgFile = join(dir, 'package.json');
    if (!existsSync(pkgFile)) {
      items.push({ name, enabled, installed: false, error: '已声明但未安装（node_modules 缺失）', declared: String(prof.deps[name]) });
      continue;
    }
    let pkg = {};
    let error = '';
    try {
      if (statSync(pkgFile).size > MAX_JSON) error = 'package.json 过大，已跳过解析';
      else pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    } catch (e) { error = 'package.json 无法解析'; }
    const patchFile = join(dir, 'cordis.patch.yml');
    let ids = [];
    let hasPatch = false;
    if (existsSync(patchFile)) {
      hasPatch = true;
      try { ids = patchIds(readFileSync(patchFile, 'utf8')); } catch (e) { /* 忽略 */ }
    }
    const rawInject = (pkg.dsh && pkg.dsh.client && pkg.dsh.client.inject);
    items.push({
      name,
      enabled,
      installed: true,
      version: pkg.version || '?',
      declared: String(prof.deps[name]),
      resolved: lock[name] || '',
      hasPatch,
      patchIds: ids,
      hasNative: hasNative(dir),
      clientInject: Array.isArray(rawInject) ? rawInject.filter((x) => typeof x === 'string') : [],
      compatibility: judgeCompatibility(pkg, dshVersion),
      error: error || undefined
    });
  }
  return { items, profile: prof.name };
}

export function detectConflicts(items) {
  const conflicts = [];
  const byPatch = new Map();
  for (const it of items) {
    for (const id of it.patchIds || []) {
      if (!byPatch.has(id)) byPatch.set(id, []);
      byPatch.get(id).push(it.name);
    }
  }
  for (const [id, owners] of byPatch) {
    if (owners.length > 1) conflicts.push({ severity: 'critical', kind: 'patch-id', message: 'patch 行标识 ' + id + ' 被 ' + owners.length + ' 个插件占用', plugins: owners });
  }
  for (const it of items) {
    const c = it.compatibility || {};
    if (c.state === 'incompatible') conflicts.push({ severity: 'critical', kind: 'compat', message: it.name + '：' + c.detail, plugins: [it.name] });
    else if (c.state === 'untested') conflicts.push({ severity: 'high', kind: 'compat', message: it.name + '：' + c.detail, plugins: [it.name] });
    if (it.installed === false) conflicts.push({ severity: 'high', kind: 'missing', message: it.name + '：' + it.error, plugins: [it.name] });
    if (it.error) conflicts.push({ severity: 'medium', kind: 'manifest', message: it.name + '：' + it.error, plugins: [it.name] });
  }
  const rank = { critical: 0, high: 1, medium: 2, low: 3 };
  conflicts.sort((a, b) => (rank[a.severity] - rank[b.severity]) || (a.kind < b.kind ? -1 : 1));
  return conflicts;
}

/** 检查优先级（规则加权，不是崩溃概率） */
export function priorityOf(item, conflicts) {
  let score = 0;
  const factors = [];
  const mine = conflicts.filter((c) => c.plugins.indexOf(item.name) >= 0);
  for (const c of mine) {
    if (c.severity === 'critical') { score += 45; factors.push('严重：' + c.kind); }
    else if (c.severity === 'high') { score += 25; factors.push('高：' + c.kind); }
    else { score += 12; factors.push('中：' + c.kind); }
  }
  if (item.hasNative) { score += 8; factors.push('含原生模块'); }
  score = Math.max(0, Math.min(100, score));
  const level = score >= 60 ? '高' : score >= 30 ? '中' : score >= 10 ? '低' : '未发现已知风险';
  return { score, level, factors };
}

