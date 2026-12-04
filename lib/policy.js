/**
 * 更新策略：安全等级、逐包风险分级、更新计划、预检。
 *
 * 移植自桌面版 v3.3.5 的 engine/policy.mjs，语义保持一致：
 * 「引擎会装什么」只有 buildPlan() 一处定义，界面、工具、自动更新三条路径
 * 都调用它，避免出现「面板说 0 个、实际装了 5 个」。
 *
 * 三档安全等级（默认 conservative）：
 *   conservative 同主版本、非预发布、非原生；主版本只提示
 *   standard     同主版本全装；主版本进 deferred 待确认
 *   aggressive   主版本也装；仍需预检与健康校验
 * 任何一档都 blocked 的：目标明确不兼容、核心 bundle、包名非法、patch id 冲突、查询失败。
 */
import { isValidPkgName } from './util.js';

export const SAFETY_LEVELS = ['conservative', 'standard', 'aggressive'];

export const LEVEL_PRESETS = {
  conservative: {
    label: '保守',
    desc: '只装同主版本、非预发布、无原生模块的插件；主版本只提示不执行。异常立即回滚。',
    allowMajor: false,
    allowPrerelease: false,
    allowNative: false,
    requireHealthGate: true,
    autoRollback: true,
    stopOnFirstBatchFailure: true,
    minFreeBytes: 1024 * 1024 * 1024
  },
  standard: {
    label: '标准',
    desc: '同主版本全部安装，主版本进「待确认」由用户勾选；仍做快照、健康校验与自动回滚。',
    allowMajor: false,
    allowPrerelease: false,
    allowNative: true,
    requireHealthGate: true,
    autoRollback: true,
    stopOnFirstBatchFailure: false,
    minFreeBytes: 800 * 1024 * 1024
  },
  aggressive: {
    label: '激进',
    desc: '主版本也自动装。成功率优先，仍保留快照与健康校验；仅在明确不兼容或冲突时拦截。',
    allowMajor: true,
    allowPrerelease: false,
    allowNative: true,
    requireHealthGate: true,
    autoRollback: true,
    stopOnFirstBatchFailure: false,
    minFreeBytes: 500 * 1024 * 1024
  }
};

/** 核心 bundle：停用或升级失败都会让 DSH 起不来，永远不进自动计划 */
const CORE_BUNDLE = /^@deepseek-ai\/dsh($|[-/])/;
export function isCoreBundle(name) { return CORE_BUNDLE.test(String(name || '')); }

/** 解析生效策略：显式 safetyLevel 优先，其次按旧布尔开关推断，最后回落保守 */
export function resolvePolicy(cfg) {
  const c = cfg || {};
  let level = SAFETY_LEVELS.indexOf(String(c.safetyLevel || '')) >= 0 ? String(c.safetyLevel) : '';
  if (!level) level = c.allowMajorUpdates === true ? 'standard' : 'conservative';
  const p = Object.assign({}, LEVEL_PRESETS[level], { level });
  if (typeof c.allowMajorUpdates === 'boolean') p.allowMajor = c.allowMajorUpdates;
  if (typeof c.healthGate === 'boolean') p.requireHealthGate = c.healthGate;
  if (typeof c.autoRollbackOnUnhealthy === 'boolean') p.autoRollback = c.autoRollbackOnUnhealthy;
  if (Number.isFinite(Number(c.minFreeBytes))) p.minFreeBytes = Number(c.minFreeBytes);
  return p;
}

/**
 * 逐包风险分级。
 * @returns {{ risk: 'low'|'medium'|'high'|'blocked', reasons: string[] }}
 */
export function classifyItem(item, ctx) {
  const c = ctx || {};
  const policy = c.policy || LEVEL_PRESETS.conservative;
  const reasons = [];
  let risk = 'low';
  const rank = { low: 0, medium: 1, high: 2, blocked: 3 };
  const bump = (lvl) => { if (rank[lvl] > rank[risk]) risk = lvl; };

  const name = String(item.name || '');
  const state = String(item.state || '');
  if (!isValidPkgName(name)) { reasons.push('包名不合法'); bump('blocked'); return { risk, reasons }; }
  if (isCoreBundle(name)) { reasons.push('DSH 核心 bundle，不参与自动升级'); bump('blocked'); }

  if (state === 'prerelease' && !policy.allowPrerelease) { reasons.push('目标版本是预发布版'); bump('blocked'); }
  if (state === 'major') {
    /* 主版本不是 blocked：「不能装」和「要你点头」是两件事，由 buildPlan 决定进 deferred */
    reasons.push('跨主版本');
    bump('high');
  }
  if (item.hasNative) {
    reasons.push('含原生模块（ABI 不匹配会直接崩溃）');
    bump(policy.allowNative ? 'high' : 'blocked');
  }
  const compat = (item.compatibility || {}).state;
  if (compat === 'incompatible') { reasons.push('目标版本明确不兼容当前 DSH'); bump('blocked'); }
  else if (compat === 'untested') { reasons.push('目标版本未声明支持当前 DSH'); bump('medium'); }

  const conflictIds = c.patchIds || {};
  for (const id of (item.patchIds || [])) {
    const owners = (conflictIds[id] || []).filter((x) => x !== name);
    if (owners.length) { reasons.push('patch id ' + id + ' 与 ' + owners.slice(0, 2).join('、') + ' 冲突'); bump('blocked'); }
  }
  if (c.crashy && c.crashy.indexOf(name) >= 0) { reasons.push('启动日志里有该插件的失败记录'); bump('high'); }
  if (item.kind === 'github') { reasons.push('GitHub 直连源，无法校验发布完整性'); bump('medium'); }
  if (state === 'failed') { reasons.push('版本查询失败'); bump('blocked'); }
  if (state === 'downgrade') { reasons.push('候选版本低于当前安装版本'); bump('blocked'); }

  return { risk, reasons };
}

/**
 * 生成更新计划。
 * @returns {{ targets, blocked, deferred, groups, counts, policy, level }}
 */
export function buildPlan(items, cfg, ctx) {
  const o = ctx || {};
  const policy = resolvePolicy(cfg);
  const frozen = new Set((cfg && cfg.frozenPackages) || []);
  const want = o.names && o.names.length ? new Set(o.names) : null;
  const forced = new Set(o.forced || []);

  const targets = [];
  const blocked = [];
  const deferred = [];

  for (const item of items || []) {
    const st = String(item.state || '');
    if (st !== 'updatable' && st !== 'major') continue;
    if (frozen.has(item.name)) continue;

    const cls = classifyItem(item, Object.assign({}, o, { policy }));
    const row = Object.assign({}, item, { risk: cls.risk, riskReasons: cls.reasons });

    if (cls.risk === 'blocked') {
      const hard = cls.reasons.some((r) => /核心 bundle|明确不兼容|冲突|不合法|查询失败|低于当前/.test(r));
      if (want && want.has(item.name) && forced.has(item.name) && !hard) targets.push(row);
      else blocked.push(row);
      continue;
    }
    if (st === 'major' && !policy.allowMajor) {
      if (want && want.has(item.name)) targets.push(Object.assign({}, row, { confirmed: true }));
      else deferred.push(row);
      continue;
    }
    if (want && !want.has(item.name) && !forced.has(item.name)) continue;
    targets.push(row);
  }

  const rk = { low: 0, medium: 1, high: 2 };
  targets.sort((a, b) => (rk[a.risk] == null ? 1 : rk[a.risk]) - (rk[b.risk] == null ? 1 : rk[b.risk]));

  /* 分组：低/中风险一次批量装（一次解析一次写盘），高风险逐个装（失败面最小） */
  const groups = [];
  const lowMid = targets.filter((t) => t.risk !== 'high');
  const high = targets.filter((t) => t.risk === 'high');
  if (lowMid.length) groups.push({ risk: 'batch', items: lowMid, batch: true });
  for (const t of high) groups.push({ risk: 'high', items: [t], batch: false });

  const counts = {
    total: targets.length,
    low: targets.filter((t) => t.risk === 'low').length,
    medium: targets.filter((t) => t.risk === 'medium').length,
    high: high.length,
    blocked: blocked.length,
    deferred: deferred.length
  };
  return { targets, blocked, deferred, groups, counts, policy, level: policy.level };
}

function chk(key, label, status, detail) { return { key, label, status, detail: detail || '' }; }

/**
 * 更新前预检：把「必然失败」和「会把 DSH 弄坏」的情况挡在写盘之前。
 * @param deps { profilePkg, runtime, probeLocked, isRunning }
 */
export async function preflight(cfg, deps) {
  const d = deps || {};
  const policy = resolvePolicy(cfg);
  const checks = [];
  let pkg = null;

  try {
    pkg = await d.profilePkg();
    const depsObj = pkg && pkg.dependencies;
    const okShape = pkg && typeof pkg === 'object' && depsObj && typeof depsObj === 'object' && !Array.isArray(depsObj);
    checks.push(chk('profile', 'profile 清单', okShape ? 'ok' : 'blocker',
      okShape ? Object.keys(depsObj).length + ' 个依赖' : 'package.json 结构异常（dependencies 必须是对象）'));
    const bundles = pkg && pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles;
    if (bundles !== undefined && !Array.isArray(bundles)) {
      checks.push(chk('bundles', '启用清单', 'blocker', 'dsh.profile.bundles 不是数组，DSH 很可能已经起不来'));
    }
  } catch (e) {
    checks.push(chk('profile', 'profile 清单', 'blocker', String((e && e.message) || e)));
  }

  const runtime = d.runtime || null;
  const hasCustom = String((cfg && cfg.pnpmCommand) || '').trim();
  const pnpmOk = !!(runtime || (hasCustom && Array.isArray(cfg.pnpmArgs) && cfg.pnpmArgs.length));
  checks.push(chk('pnpm', 'pnpm 运行时', pnpmOk ? 'ok' : 'blocker',
    pnpmOk ? (runtime ? String(runtime.root || runtime) : '使用自定义 pnpmCommand') : '未发现运行时，且未配置 pnpmCommand/pnpmArgs'));

  try {
    const { statfs } = await import('node:fs/promises');
    const st = await statfs(String((cfg && (cfg.profileDir || cfg.dataDir)) || '.'));
    const free = Number(st.bavail) * Number(st.bsize);
    const gb = free / 1024 / 1024 / 1024;
    if (free < policy.minFreeBytes) {
      checks.push(chk('disk', '磁盘空间', 'blocker', '可用 ' + gb.toFixed(2) + ' GB，低于本策略下限 ' + (policy.minFreeBytes / 1073741824).toFixed(1) + ' GB'));
    } else if (free < 2 * 1024 * 1024 * 1024) {
      checks.push(chk('disk', '磁盘空间', 'warning', '可用 ' + gb.toFixed(2) + ' GB，偏紧'));
    } else {
      checks.push(chk('disk', '磁盘空间', 'ok', gb.toFixed(1) + ' GB'));
    }
  } catch (e) {
    checks.push(chk('disk', '磁盘空间', 'warning', '无法读取（' + String((e && e.message) || e) + '）'));
  }

  try {
    const { open, unlink } = await import('node:fs/promises');
    const probe = String(cfg && cfg.profileDir) + '/.dsh-snapshot-write-probe';
    const fh = await open(probe, 'w');
    await fh.close();
    await unlink(probe);
    checks.push(chk('writable', 'profile 可写', 'ok', ''));
  } catch (e) {
    checks.push(chk('writable', 'profile 可写', 'blocker', '无法写入，可能是权限或只读挂载：' + String((e && e.message) || e)));
  }

  try {
    const names = Object.keys((pkg && pkg.dependencies) || {});
    const core = names.filter(isCoreBundle);
    const isDesktop = !!(process.versions && process.versions.electron);
    if (core.length) checks.push(chk('core', '核心 bundle', 'ok', core.length + ' 个'));
    else if (isDesktop) checks.push(chk('core', '核心 bundle', 'ok', '桌面版：核心内置在 app.asar，profile 无需声明'));
    else checks.push(chk('core', '核心 bundle', 'warning', '依赖里没有任何 @deepseek-ai/dsh* 包，profile 可能选错了'));
  } catch (e) { /* 忽略 */ }

  const blockers = checks.filter((c) => c.status === 'blocker');
  const warnings = checks.filter((c) => c.status === 'warning');
  return { ok: blockers.length === 0, checks, blockers, warnings, policy, level: policy.level, at: Date.now() };
}
