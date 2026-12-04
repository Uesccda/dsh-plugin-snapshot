/**
 * 健康闸门：装完之后、宣布成功之前，回答一个问题——
 * 「DSH 下次启动还能把所有启用的插件加载起来吗？」
 *
 * 只看 pnpm 退出码和磁盘版本号是不够的：「装上了但入口文件缺了」
 * 「lockfile 与 node_modules 不一致」这些问题都要等用户重启 DSH 看到崩溃才知道。
 * 这一层是纯静态校验，不执行插件代码：
 *   1) 清单结构完整性（bundles 是数组、dependencies 是对象）
 *   2) 每个声明依赖的目录与 package.json 存在且可解析
 *   3) 入口文件完整性：main/module/browser/exports 指向的文件必须真的存在
 *   4) lockfile 里声明的直接依赖与 node_modules 实际目录比对
 *
 * 移植自桌面版 v3.3.5 engine/healthgate.mjs，含三条误报修复：
 *   - exports 里的 "*" 是子路径通配符，不是文件名，不能拿去做 existsSync；
 *   - 桌面版把核心打进 app.asar，profile 依赖里本来就不该有 @deepseek-ai/dsh*；
 *   - 可选依赖缺失只算 warning，不算 error。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidPkgName } from './util.js';

/** 清单结构：这些字段写坏一个，DSH 就可能起不来 */
export function checkManifestShape(pkg) {
  const problems = [];
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    problems.push('package.json 不是对象');
    return problems;
  }
  if (pkg.dependencies !== undefined && (typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies) || pkg.dependencies === null)) {
    problems.push('dependencies 不是对象');
  }
  const prof = pkg.dsh && pkg.dsh.profile;
  if (prof && prof.bundles !== undefined && !Array.isArray(prof.bundles)) {
    problems.push('dsh.profile.bundles 不是数组');
  }
  if (Array.isArray(prof && prof.bundles)) {
    for (const b of prof.bundles) {
      if (typeof b !== 'string' || !isValidPkgName(b)) problems.push('bundles 里有非法项：' + String(b).slice(0, 60));
    }
  }
  return problems;
}

/**
 * 入口完整性：只检查「插件自己声明了入口，但那个文件不在」这一种情况。
 * 这是最可靠的损坏信号——下载中断、磁盘写满、杀毒误删都会留下它。
 * require.resolve 失败的原因太多（exports 条件、平台分支、peer 缺失），
 * 拿它当回滚判据会误伤一大片，所以只作 warning。
 */
export async function entryProblems(dir, name) {
  const out = [];
  let pj = null;
  try { pj = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')); }
  catch (e) { return [{ code: 'bad-manifest', name, reason: 'package.json 无法解析：' + String((e && e.message) || e).slice(0, 120), severity: 'error' }]; }

  const targets = [];
  /* strict=false：main/module/browser 本来就是文件路径，"index.js" 与 "./index.js" 等价；
     strict=true（exports）：只有 "./" 开头的才是本包文件，其余是外部包引用 */
  const addTarget = (rel, field, strict) => {
    if (typeof rel !== 'string' || !rel) return;
    /* exports 里带 "*" 的是子路径通配符（如 "./locale/*.json"），不是文件名。
       按字面量 existsSync 必然为 false，会把 exports 写得完全正确的插件
       判成「入口缺失」，进而整批回滚——桌面版 v3.3.5 实测有 5 个正常插件因此中招。 */
    if (rel.indexOf('*') >= 0) return;
    if (!strict) { targets.push({ rel, field }); return; }
    if (rel.startsWith('./') || rel.startsWith('/')) targets.push({ rel, field });
  };
  addTarget(pj.main, 'main');
  addTarget(pj.module, 'module');
  addTarget(pj.browser, 'browser');
  const walkExports = (val, field) => {
    if (!val) return;
    if (typeof val === 'string') { addTarget(val, field, true); return; }
    if (Array.isArray(val)) { for (const v of val) walkExports(v, field); return; }
    if (typeof val === 'object') for (const k of Object.keys(val)) walkExports(val[k], field + '.' + k);
  };
  if (pj.exports !== undefined) walkExports(pj.exports, 'exports');

  for (const t of targets) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t.rel)) continue;   // data: / http: 之类不是文件
    const rel = t.rel.replace(/^\.\//, '').replace(/^\//, '');
    if (!existsSync(join(dir, ...rel.split('/')))) {
      out.push({ code: 'entry-missing', name, reason: t.field + ' 指向的 ' + t.rel + ' 不存在，DSH 加载该插件会失败', severity: 'error' });
      break;
    }
  }
  return out;
}

/** 从 lockfile 的 importers 段读出直接依赖的解析版本 */
export async function lockfileImporterVersions(profileDir) {
  try {
    const txt = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8');
    const out = {};
    let inImporters = false, inDeps = false, depIndent = -1, cur = null;
    for (const raw of txt.split(/\r?\n/)) {
      if (/^importers:\s*$/.test(raw)) { inImporters = true; continue; }
      if (inImporters && /^[a-zA-Z]/.test(raw)) { inImporters = false; continue; }
      if (!inImporters) continue;
      if (/^\s+dependencies:\s*$/.test(raw)) { inDeps = true; depIndent = raw.indexOf('dependencies:'); cur = null; continue; }
      if (inDeps && /^\s+(devDependencies|optionalDependencies):\s*$/.test(raw)) { inDeps = false; continue; }
      if (!inDeps) continue;
      const indent = raw.length - raw.trimStart().length;
      const t = raw.trim();
      if (!t) continue;
      if (indent === depIndent + 2 && /^[^:]+:\s*$/.test(t)) { cur = t.slice(0, -1).trim().replace(/^['"]|['"]$/g, ''); continue; }
      if (cur && indent === depIndent + 4) {
        const m = /^version:\s*(.+)$/.exec(t);
        if (m) { out[cur] = m[1].trim().replace(/^['"]|['"]$/g, ''); cur = null; }
      }
    }
    return out;
  } catch (e) { return null; }
}

/**
 * 完整健康检查。
 * @returns {{ ok, problems: Array<{name,reason,severity,code?}>, checked, ms }}
 */
export async function healthCheck(cfg, opts) {
  const t0 = Date.now();
  const problems = [];
  const push = (name, reason, severity, code) => problems.push({ name, reason, severity: severity || 'error', code: code || '' });
  const profileDir = String((cfg && cfg.profileDir) || '');

  let pkg = null;
  try { pkg = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')); }
  catch (e) {
    return { ok: false, problems: [{ name: 'package.json', reason: '无法读取或解析：' + String((e && e.message) || e), severity: 'error', code: 'bad-manifest' }], checked: 0, ms: Date.now() - t0 };
  }
  for (const p of checkManifestShape(pkg)) push('package.json', p, 'error', 'shape');

  const deps = (pkg && pkg.dependencies) || {};
  const nm = join(profileDir, 'node_modules');

  /* 1) 每个声明依赖都要有目录 + 可解析的 package.json */
  let checked = 0;
  for (const name of Object.keys(deps)) {
    if (!isValidPkgName(name)) { push(name, '包名不合法', 'error', 'bad-name'); continue; }
    checked++;
    const dir = join(nm, ...name.split('/'));
    if (!existsSync(dir)) {
      const optional = (pkg.optionalDependencies && pkg.optionalDependencies[name]) || (pkg.peerDependencies && pkg.peerDependencies[name]);
      push(name, optional ? '依赖目录不存在（可选依赖，可忽略）' : '依赖目录不存在', optional ? 'warning' : 'error', 'missing-dir');
      continue;
    }
    try {
      const pj = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      if (!pj || typeof pj !== 'object' || !pj.name) push(name, 'package.json 内容异常', 'error', 'bad-pkg');
    } catch (e) {
      push(name, 'package.json 无法解析：' + String((e && e.message) || e).slice(0, 120), 'error', 'bad-pkg');
    }
  }

  /* 2) 入口完整性：只对被启用的 bundle 做，避免整树扫描 */
  const bundles = ((pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || []).filter((x) => typeof x === 'string' && isValidPkgName(x));
  const seen = new Set();
  for (const b of bundles) {
    if (seen.has(b)) continue;
    seen.add(b);
    const dir = join(nm, ...b.split('/'));
    if (!existsSync(dir)) continue;   // 缺失已在第 1 步记过
    for (const p of await entryProblems(dir, b)) problems.push(p);
  }

  /* 3) lockfile 与磁盘版本比对：不一致说明依赖树可疑 */
  const lockVers = await lockfileImporterVersions(profileDir);
  if (lockVers) {
    for (const name of Object.keys(lockVers)) {
      if (!isValidPkgName(name)) continue;
      const dir = join(nm, ...name.split('/'));
      if (!existsSync(dir)) continue;
      let disk = '';
      try { disk = String(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version || ''); } catch (e) { continue; }
      const want = String(lockVers[name]).replace(/^\(/, '').replace(/\)$/, '').split('(')[0].trim();
      if (disk && want && disk !== want && want.indexOf(':') < 0 && !/^file:|^link:/.test(lockVers[name])) {
        push(name, 'lockfile 记为 ' + want + '，磁盘上是 ' + disk, 'warning', 'lock-mismatch');
      }
    }
  }

  const errors = problems.filter((p) => p.severity === 'error');
  return { ok: errors.length === 0, problems, checked, ms: Date.now() - t0 };
}

/** 前后对比：只保留这次新增的问题，避免历史问题反复触发回滚 */
export function diffHealth(before, after) {
  const key = (p) => p.name + '|' + p.code + '|' + p.reason;
  const seen = new Set(((before && before.problems) || []).map(key));
  return ((after && after.problems) || []).filter((p) => !seen.has(key(p)));
}
