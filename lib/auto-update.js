/**
 * 自动更新：DSH 启动后检查一次，逐包安装，退出码不可信，失败分层回退。
 *
 * 执行模型对齐桌面工具的升级链路，并按插件形态做了三处必要适配：
 *   1) 构建授权：不再无差别 --ignore-scripts，而是读 profile 的 allowBuilds
 *      授权表逐包放行——否则 pnpm 10+ 下所有 postinstall 都被命令行开关否决，
 *      包版本装上了、二进制/bundle 没生成，要到下次加载才炸；
 *   2) 结果判定：outcome 用 partial-updated 而不是 partial，与桌面版状态机同名；
 *   3) 占用失败：插件关不掉宿主，因此把 EPERM/EBUSY 的包记进待办队列，
 *      下次 DSH 启动（插件尚未被 require 的窗口期）优先重试。
 *
 * 插件形态确实做不到的那一条：EPERM 后关闭 DSH 再重试——关掉 DSH 等于自杀。
 * 这条以「待办队列 + 明确告警」的形式补偿，而不是假装成功。
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { checkUpdates, fetchVersionManifest } from './updates.js';
import { createSnapshot, restoreSnapshot, revertPackages } from './snapshot.js';
import { parseSemver, atomicWrite, dataDir, tsStr } from './util.js';
import { findPnpm, runPnpm } from './exec.js';
import { partitionByProbe } from './probe.js';
import { readAllowBuilds, installArgs, scriptsAllowed } from './allow-builds.js';
import { buildPlan, preflight, resolvePolicy } from './policy.js';
import { healthCheck, diffHealth } from './health-gate.js';
import { judgeCompatibility } from './doctor.js';

const FILE = 'auto-update.json';
const PENDING = 'pending.json';

/** 网络类瞬时失败：值得再试一次 */
const TRANSIENT = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|Tarball|ERR_PNPM_FETCH(?!_404)/i;
/** 确定性失败：重试不会改变结果，直接放弃 */
const DETERMINISTIC = /Unable to detect compiler type|ERR_PNPM_UNSUPPORTED_ENGINE|ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_FETCH_404|404 Not Found|ERR_PNPM_OUTDATED_LOCKFILE/i;
/** 文件被占用：插件形态无法自行解除，进待办队列等下次启动 */
const LOCKED = /EPERM|EBUSY|EACCES|operation not permitted|resource busy or locked/i;

/* ---- 进程内互斥与取消：并发跑两次会交叉写 lockfile ---- */
let RUNNING = false;
let CANCELLED = false;

export function isRunning() { return RUNNING; }
export function requestCancel() { CANCELLED = true; }

/** 插件形态的能力声明：让界面按能力展示，而不是让两边行为静默不同 */
export function capabilities() {
  return {
    canCloseHost: false,
    canRestartHost: true,
    canReadAsar: typeof process.versions === 'object' && !!process.versions.electron,
    canUseOfficialManager: false,
    canBuildNative: 'allowlist-only',
    canSchedule: true,
    canCancel: true,
    canDryRun: true,
    canDetectRegistryFromPnpm: true,
    canResolveDshVersion: true,
    hostLockWorkaround: 'pending-queue'
  };
}

export function statePath(cfg) {
  const base = (cfg && cfg.dataDir) ? cfg.dataDir : dataDir();
  return join(base, FILE);
}

function pendingPath(cfg) {
  const base = (cfg && cfg.dataDir) ? cfg.dataDir : dataDir();
  return join(base, PENDING);
}

export function readAutoState(cfg) {
  try { return JSON.parse(readFileSync(statePath(cfg), 'utf8')); }
  catch (e) { return null; }
}

function writeAutoState(cfg, patch) {
  const next = Object.assign({ updatedAt: Date.now(), updatedAtText: tsStr() }, patch);
  try { atomicWrite(statePath(cfg), JSON.stringify(next, null, 2)); } catch (e) { /* 记录失败不影响主流程 */ }
  return next;
}

/** 上次因文件占用失败的包：下次启动优先重试 */
export function readPending(cfg) {
  try {
    const j = JSON.parse(readFileSync(pendingPath(cfg), 'utf8'));
    return Array.isArray(j && j.items) ? j.items : [];
  } catch (e) { return []; }
}

function writePending(cfg, items) {
  try { atomicWrite(pendingPath(cfg), JSON.stringify({ updatedAt: Date.now(), items }, null, 2)); }
  catch (e) { /* 待办写失败不影响主流程 */ }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 可取消的等待：取消只停止新工作，不打断已经在跑的 pnpm */
async function sleepInterruptible(ms, step) {
  const slice = Math.max(200, Math.min(1000, step || 500));
  let left = ms;
  while (left > 0) {
    if (CANCELLED) return false;
    const w = Math.min(slice, left);
    await sleep(w);
    left -= w;
  }
  return !CANCELLED;
}

/** 判定候选版本是否在允许的升级档位内；预发布永不自动安装 */
export function isAllowedLevel(resolved, candidate, scope) {
  const a = parseSemver(resolved);
  const b = parseSemver(candidate);
  if (!a || !b) return false;
  if (b.pre) return false;
  const s = scope || 'patch';
  if (s === 'patch') return a.major === b.major && a.minor === b.minor && b.patch > a.patch;
  if (s === 'minor') {
    if (a.major !== b.major) return false;
    if (b.minor > a.minor) return true;
    return b.minor === a.minor && b.patch > a.patch;
  }
  return b.major > a.major || b.minor > a.minor || b.patch > a.patch;
}

/** 兼容旧名 */
export function isPatchLevel(resolved, candidate) {
  return isAllowedLevel(resolved, candidate, 'patch');
}

/** 读 package.json 里该包的当前声明（安装后回读，才是「现在的真相」） */
function readDeclared(dir, name) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const sec0 = pkg[sec] || {};
      if (Object.prototype.hasOwnProperty.call(sec0, name)) return String(sec0[name]);
    }
  } catch (e) { /* 读不到就不做清单校验 */ }
  return undefined;
}

/**
 * 回读磁盘上的真实版本——这是「退出码不可信」的落地方式。
 * @param {string} [declared] 清单里声明的版本；给了就要求双条件同时成立
 */
export function verifyInstalled(dir, name, want, declared) {
  try {
    const p = join(dir, 'node_modules', ...String(name).split('/'), 'package.json');
    const v = JSON.parse(readFileSync(p, 'utf8')).version;
    const hit = (() => {
      if (String(v) === String(want)) return true;
      /* 忽略 build metadata：pnpm 可能把 1.2.3+build9 规范化成 1.2.3 */
      const a = parseSemver(v);
      const b = parseSemver(want);
      if (!a || !b) return false;
      if (a.major !== b.major || a.minor !== b.minor || a.patch !== b.patch) return false;
      return String(a.pre || '') === String(b.pre || '');
    })();
    if (!hit) return false;
    if (declared === undefined || declared === null) return true;
    /* 磁盘到位还不够：清单声明也必须被改到目标版本，
       否则「pnpm 说成功、清单没变」会被当成成功，下次检测又把它列成可更新 */
    const d = String(declared).replace(/^[\^~>=<\s]+/, '');
    return d === String(want).replace(/^[\^~>=<\s]+/, '');
  } catch (e) { return false; }
}

/**
 * 四态判定：把退出码与磁盘版本交叉。
 *   0/到位        → 成功
 *   0/未到位      → 失败（可能被缓存跳过）
 *  ≠0/到位 + 仅构建脚本告警 → 成功 + 警告
 *  ≠0/到位 + 其他错误 → 「安装结果未知」，按失败处理
 *  ≠0/未到位     → 失败
 */
export function classifyResult(exitCode, installed, output) {
  const out = String(output || '');
  if (exitCode === 0 && installed) return { ok: true, kind: 'success' };
  if (exitCode === 0 && !installed) return { ok: false, kind: 'cache-skip' };
  if (exitCode !== 0 && installed) {
    /* 磁盘版本到位 = 目标达成，这是唯一可信的判据。
       只有「目标包根本没装上」类错误才判失败。
       不要用白名单反向枚举：PEER_DEP_ISSUES、EPERM、超时后输出为空、
       LOCKFILE_BREAKING_CHANGE 都会命中——而那时包其实已经装好了。 */
    if (/ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_UNSUPPORTED_ENGINE|ERR_PNPM_FETCH_404|404 Not Found/i.test(out)) {
      return { ok: false, kind: 'unverified' };
    }
    return { ok: true, kind: 'warn', warning: '退出码非 0，但磁盘版本已到位' };
  }
  /* 未装上的失败里单独识别「被占用」：上层据此排队而不是直接判死 */
  if (LOCKED.test(out)) return { ok: false, kind: 'locked' };
  return { ok: false, kind: 'failed' };
}

/** 输出里是否只有「构建脚本被忽略」这类无害告警 */
export function onlyBenignBuildWarnings(output) {
  const out = String(output || '');
  const benign = ['ERR_PNPM_IGNORED_BUILDS', 'ERR_PNPM_APPROVE_SCRIPTS', 'ERR_PNPM_WARN_ONLY'];
  const codes = out.match(/ERR_PNPM_[A-Z_]+/g) || [];
  if (codes.some((c) => benign.indexOf(c) < 0)) return false;
  if (codes.length === 0) return /Ignored build scripts/i.test(out);
  return true;
}

/** 更新前的磁盘空间预检（只警告不阻断：空间紧张时仍让用户决定） */
async function checkDiskSpace(dir) {
  try {
    const st = await statfs(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(free)) return null;
    return { freeBytes: free, freeMB: Math.round(free / 1024 / 1024), low: free < 500 * 1024 * 1024 };
  } catch (e) { return null; }
}

/** 装一个包：执行 → 校验 → 瞬时失败重试 → 四态判定 */
export async function applyOne(dir, pnpmCjs, t, logger) {
  const spec = t.name + '@' + t.candidate;
  /* 构建授权：只有明确被 allowBuilds 放行的包才允许跑生命周期脚本 */
  const table = readAllowBuilds(dir);
  const decision = installArgs(['add', spec, '--save-exact'], table, t.name, t.candidate);
  const scripts = scriptsAllowed(table, t.name, t.candidate);

  const once = async () => {
    const r = await runPnpm(pnpmCjs, decision.args, dir, 900000);
    /* 双条件：磁盘版本 + 清单声明。declared 必须取安装「之后」的清单，
       传更新前的旧值会让校验恒假，把每一次成功都判成失败。 */
    const installed = verifyInstalled(dir, t.name, t.candidate, readDeclared(dir, t.name));
    return { code: r.code, output: r.output, installed, timedOut: r.timedOut === true };
  };

  /* 三次退避：registry 抖动往往持续几十秒，单次 8 秒不够 */
  const DELAYS = [8000, 30000, 90000];
  let res = await once();
  let verdict = classifyResult(res.code, res.installed, res.output);

  for (let i = 0; i < DELAYS.length && !verdict.ok; i++) {
    if (CANCELLED) break;
    if (!TRANSIENT.test(res.output) || DETERMINISTIC.test(res.output)) break;
    if (logger) logger.warn('[auto] ' + t.name + ' 瞬时失败，' + (DELAYS[i] / 1000) + ' 秒后第 ' + (i + 1) + ' 次重试');
    if (!(await sleepInterruptible(DELAYS[i]))) break;
    res = await once();
    verdict = classifyResult(res.code, res.installed, res.output);
  }

  return Object.assign({}, t, verdict, {
    exitCode: res.code,
    timedOut: res.timedOut === true,
    scriptsSkipped: !scripts.ok,
    scriptsReason: scripts.reason,
    scriptsEntry: scripts.entry || '',
    output: String(res.output).slice(-1200)
  });
}

/**
 * 跑一次自动更新。
 *
 * 顺序与桌面版 v3.3.5 的 transaction.mjs 对齐：
 *   计划(policy) → 预检(preflight) → 目标版本兼容 → 探针 → 快照 → 安装
 *   → 健康闸门 → 回滚 → 收尾
 * 每个提前返回都有独立 outcome，不再把「没得装」混进「失败」。
 */
export async function runAutoUpdate(cfg, needProfile, logger, opts) {
  const o = opts || {};
  const dryRun = !!o.dryRun;

  if (RUNNING) {
    return writeAutoState(cfg, { outcome: 'busy', error: '已有更新任务在执行中，本次跳过' });
  }

  /* 取消冷却：用户刚点过取消，自动策略不能几秒后又把一轮拉起来（v3.3.2） */
  const cooldownMin = cfg && cfg.cancelCooldownMin == null ? 30 : Math.max(0, Number(cfg.cancelCooldownMin) || 0);
  const lastCancel = Number((readAutoState(cfg) || {}).cancelledAt || 0);
  if (!dryRun && cooldownMin > 0 && lastCancel && Date.now() - lastCancel < cooldownMin * 60000) {
    const left = Math.ceil((cooldownMin * 60000 - (Date.now() - lastCancel)) / 60000);
    return writeAutoState(cfg, { outcome: 'cooling', message: '你刚取消过更新，' + left + ' 分钟内不再自动安装' });
  }

  RUNNING = true;
  CANCELLED = false;
  const started = Date.now();

  let dir;
  try { dir = needProfile(cfg); }
  catch (e) { RUNNING = false; return writeAutoState(cfg, { outcome: 'error', error: String((e && e.message) || e), durationMs: Date.now() - started }); }

  try {
    const policy = resolvePolicy(cfg);

    let report;
    try { report = await checkUpdates(dir, cfg); }
    catch (e) { return writeAutoState(cfg, { outcome: 'error', error: String((e && e.message) || e), durationMs: Date.now() - started }); }

    /* ── 1. 计划 ── */
    const plan = buildPlan(report.items || [], Object.assign({}, cfg, { profileDir: dir }), { names: o.names, forced: o.forced });
    const pending = readPending(cfg);
    const pendingNames = pending.map((x) => x && x.name).filter(Boolean);
    plan.targets.sort((a, b) => {
      const pa = pendingNames.indexOf(a.name) >= 0 ? 0 : 1;
      const pb = pendingNames.indexOf(b.name) >= 0 ? 0 : 1;
      return pa - pb;
    });

    const planSummary = {
      level: plan.level,
      counts: plan.counts,
      blocked: plan.blocked.map((x) => ({ name: x.name, reasons: x.riskReasons })),
      deferred: plan.deferred.map((x) => ({ name: x.name, from: x.resolved || x.declared, to: x.candidate }))
    };

    if (!plan.targets.length) {
      writePending(cfg, []);
      /* 有候选但全被挡 = nothing-to-do（不是失败）；一个候选都没有 = no-update */
      const nothing = (plan.blocked.length + plan.deferred.length) > 0;
      return writeAutoState(cfg, {
        outcome: nothing ? 'nothing-to-do' : 'no-update',
        plan: planSummary,
        checked: (report.items || []).length,
        registry: report.registry,
        registrySource: report.registrySource,
        dshVersion: report.dshVersion,
        dshVersionSource: report.dshVersionSource,
        durationMs: Date.now() - started
      });
    }

    /* ── 2. 预检 ── */
    const pnpmCjs = findPnpm();
    const pf = await preflight(Object.assign({}, cfg, { profileDir: dir, pnpmCommand: cfg && cfg.pnpmCommand, pnpmArgs: cfg && cfg.pnpmArgs }), {
      profilePkg: async () => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
      runtime: pnpmCjs ? { root: pnpmCjs } : null
    });
    if (logger) {
      for (const c of pf.checks) {
        const lv = c.status === 'blocker' ? 'error' : c.status === 'warning' ? 'warn' : 'info';
        if (c.detail) logger[lv]('[preflight] ' + c.label + '：' + c.detail);
      }
    }
    if (!pf.ok) {
      const reasons = pf.blockers.map((b) => b.label + '：' + b.detail).join('；');
      if (logger) logger.error('[auto] 预检未通过，已中止（没有写任何文件）：' + reasons);
      return writeAutoState(cfg, { outcome: 'preflight-failed', preflight: pf, message: reasons, plan: planSummary, durationMs: Date.now() - started });
    }

    /* ── 3. 目标版本自身的兼容性（用候选版本的声明，不是当前版本） ── */
    let targets = plan.targets.slice();
    const blockedByCompat = [];
    if (report.dshVersion) {
      for (const t of targets.slice()) {
        if (t.kind !== 'registry') continue;
        const meta = await fetchVersionManifest(t.name, t.candidate, report.registry, cfg);
        if (!meta.ok || !meta.manifest) continue;
        const c = judgeCompatibility(meta.manifest, report.dshVersion);
        if (c.state === 'incompatible') {
          blockedByCompat.push({ name: t.name, version: t.candidate, detail: c.detail });
          if (logger) logger.warn('[auto] 目标 ' + t.name + '@' + t.candidate + ' 明确不兼容：' + c.detail);
        }
      }
      if (blockedByCompat.length) {
        const set = new Set(blockedByCompat.map((b) => b.name));
        targets = targets.filter((t) => !set.has(t.name));
      }
    }
    if (!targets.length) {
      if (logger) logger.info('[auto] 候选全部因目标版本不兼容被跳过');
      return writeAutoState(cfg, { outcome: 'nothing-to-do', blockedByCompat, plan: planSummary, durationMs: Date.now() - started });
    }

    if (dryRun) {
      return writeAutoState(cfg, {
        outcome: 'dry-run',
        planned: targets.map((x) => ({ name: x.name, from: x.resolved || x.declared, to: x.candidate, risk: x.risk })),
        plan: planSummary,
        preflight: pf,
        durationMs: Date.now() - started
      });
    }

    /* ── 4. 探针 ── */
    const probe = partitionByProbe(dir, targets.map((x) => x.name));
    const fatal = (probe.fatal || []);
    if (fatal.length) {
      if (logger) logger.error('[auto] 探针回滚失败，已中止: ' + JSON.stringify(fatal));
      return writeAutoState(cfg, { outcome: 'probe-failed', fatal, durationMs: Date.now() - started });
    }
    const runnable = targets.filter((x) => probe.runnable.indexOf(x.name) >= 0);
    if (!runnable.length) {
      writePending(cfg, targets.map((t) => ({ name: t.name, candidate: t.candidate, reason: 'locked' })));
      return writeAutoState(cfg, { outcome: 'locked-abort', locked: probe.locked, blockedCount: targets.length, durationMs: Date.now() - started });
    }

    /* ── 5. 快照 ── */
    let snapshot;
    try { snapshot = createSnapshot(dir, cfg); }
    catch (e) { return writeAutoState(cfg, { outcome: 'error', error: '快照失败，已放弃本次自动更新：' + String((e && e.message) || e) }); }

    /* 健康基线：装之前先测一次，只回滚「这次新引入」的问题 */
    let healthBefore = null;
    if (policy.requireHealthGate) {
      try { healthBefore = await healthCheck({ profileDir: dir }); } catch (e) { healthBefore = null; }
    }

    if (logger) logger.info('[auto] 计划安装 ' + runnable.length + ' 个（等级 ' + plan.level + '，快照 ' + snapshot.name + '）');

    /* ── 6. 安装 ── */
    const maxAttempts = Math.max(1, (Number(cfg && cfg.maxRetries) >= 0 ? Number(cfg.maxRetries) : 1) + 1);
    const results = [];
    let recovery = 'none';
    let cancelled = false;
    let rollbackFailed = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (CANCELLED) { cancelled = true; break; }
      const roundFailed = [];
      for (const t of runnable) {
        if (CANCELLED) { cancelled = true; break; }
        if (results.some((r) => r.ok && r.name === t.name)) continue;
        try {
          const r = await applyOne(dir, pnpmCjs, t, logger);
          results.push(Object.assign({ risk: t.risk }, r));
          if (!r.ok) roundFailed.push(t.name);
        } catch (e) {
          results.push(Object.assign({}, t, { ok: false, kind: 'threw', error: String((e && e.message) || e), exitCode: -1 }));
          roundFailed.push(t.name);
        }
      }
      if (!roundFailed.length) break;

      const succeeded = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);

      /* 确定性失败（版本不存在/引擎不支持）单包跳过，不拖累其余包回滚（v3.2.12） */
      const det = failed.filter((r) => /ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_UNSUPPORTED_ENGINE|ERR_PNPM_FETCH_404|404 Not Found/i.test(String(r.output || '')));
      const retryable = failed.filter((r) => det.indexOf(r) < 0);

      if (failed.length && succeeded.length && retryable.length === 0) {
        /* 只有确定性失败 + 有成功包：不回滚，直接收尾 */
        if (logger) logger.warn('[auto] ' + det.length + ' 个确定性失败已单包跳过，成功的 ' + succeeded.length + ' 个保留');
        break;
      }

      if (failed.length && succeeded.length) {
        const names = retryable.length ? retryable.map((f) => f.name) : failed.map((f) => f.name);
        const reverted = revertPackages(dir, cfg, snapshot.name, names);
        const level = reverted.length === names.length ? 'package-level' : 'package-level-partial';
        if (logger) logger.warn('[auto] 部分成功，包级回退 ' + reverted.length + '/' + names.length + ' 个');
        const inst = await runPnpm(pnpmCjs, ['install', '--no-frozen-lockfile', '--prefer-offline'], dir, 600000);
        const instOk = inst.code === 0 || onlyBenignBuildWarnings(inst.output);
        /* 回退后重装失败只记状态，不再升级为 rollback-failed（v3.2.12） */
        recovery = instOk ? level : level + '-install-failed';
      } else if (failed.length && !succeeded.length) {
        try {
          restoreSnapshot(dir, cfg, snapshot.name);
          recovery = 'full';
          const inst1 = await runPnpm(pnpmCjs, ['install', '--frozen-lockfile', '--prefer-offline'], dir, 900000);
          if (inst1.code !== 0) {
            const inst2 = await runPnpm(pnpmCjs, ['install', '--no-frozen-lockfile', '--prefer-offline'], dir, 900000);
            if (inst2.code !== 0) { recovery = 'full-manifest-only'; rollbackFailed = true; }
          }
          if (logger) logger.warn('[auto] 全部失败，已整体恢复快照 ' + snapshot.name);
        } catch (e) {
          recovery = 'full-failed';
          rollbackFailed = true;
          if (logger) logger.error('[auto] 整体恢复失败，需人工介入：' + String((e && e.message) || e));
        }
      }

      if (rollbackFailed) break;
      if (retryable.length === 0) break;
      if (attempt < maxAttempts) {
        const wait = Math.max(1000, Number(cfg && cfg.retryDelayMs) || 45000);
        if (logger) logger.info('[auto] 等待 ' + Math.round(wait / 1000) + ' 秒后重试');
        if (!(await sleepInterruptible(wait))) { cancelled = true; break; }
      }
    }

    /* ── 7. 健康闸门 ── */
    let health = null;
    let unhealthyRolledBack = false;
    const succeededNow = results.filter((r) => r.ok);
    if (policy.requireHealthGate && succeededNow.length) {
      try { health = await healthCheck({ profileDir: dir }); } catch (e) { health = null; }
      if (health && !health.ok) {
        const fresh = diffHealth(healthBefore, health);
        const errors = fresh.filter((p) => p.severity === 'error');
        if (logger) logger.warn('[auto] 健康校验发现 ' + errors.length + ' 个新问题：' + errors.slice(0, 3).map((p) => p.name + ' ' + p.reason).join('；'));
        if (errors.length && policy.autoRollback) {
          try {
            restoreSnapshot(dir, cfg, snapshot.name);
            await runPnpm(pnpmCjs, ['install', '--no-frozen-lockfile', '--prefer-offline'], dir, 900000);
            unhealthyRolledBack = true;
            recovery = 'unhealthy-rolled-back';
            if (logger) logger.warn('[auto] 健康校验未通过，已回滚到快照 ' + snapshot.name);
          } catch (e) {
            rollbackFailed = true;
            if (logger) logger.error('[auto] 健康回滚失败，需人工介入：' + String((e && e.message) || e));
          }
        } else if (errors.length) {
          recovery = 'unhealthy-kept';
        }
      }
    }

    /* ── 8. 收尾 ── */
    const succeeded = unhealthyRolledBack ? [] : results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    const lockedFailures = failed.filter((r) => r.kind === 'locked');
    writePending(cfg, lockedFailures.map((r) => ({ name: r.name, candidate: r.candidate, reason: 'locked' })));

    const outcome = cancelled
      ? 'cancelled'
      : (rollbackFailed ? 'rollback-failed'
        : (unhealthyRolledBack ? 'unhealthy-rolled-back'
          : (failed.length === 0 && results.length > 0 ? 'updated'
            : (succeeded.length > 0 ? 'partial-updated'
              : (recovery === 'full' ? 'failed-rolled-back' : 'failed-rollback-error')))));

    const state = writeAutoState(cfg, {
      outcome,
      plan: planSummary,
      snapshot: snapshot.name,
      recovery,
      count: succeeded.length,
      failedCount: failed.length,
      skippedLocked: probe.locked,
      pendingRetry: lockedFailures.map((r) => r.name),
      blockedByCompat,
      health: health ? { ok: health.ok, problems: health.problems.slice(0, 20), checked: health.checked } : null,
      registry: report.registry,
      registrySource: report.registrySource,
      dshVersion: report.dshVersion,
      dshVersionSource: report.dshVersionSource,
      cancelledAt: cancelled ? Date.now() : (readAutoState(cfg) || {}).cancelledAt || 0,
      succeeded: succeeded.map((r) => ({ name: r.name, version: r.candidate, kind: r.kind, risk: r.risk, scriptsOk: !r.scriptsSkipped })),
      failed: failed.map((r) => ({ name: r.name, version: r.candidate, kind: r.kind, risk: r.risk, exitCode: r.exitCode, output: r.output })),
      needRestart: succeeded.length > 0,
      durationMs: Date.now() - started
    });

    if (logger) logger.info('[auto] 结束: ' + outcome + '（成功 ' + succeeded.length + '，失败 ' + failed.length + '，等级 ' + plan.level + '）');
    return state;
  } catch (e) {
    return writeAutoState(cfg, { outcome: 'error', error: String((e && e.message) || e), durationMs: Date.now() - started });
  } finally {
    RUNNING = false;
    CANCELLED = false;
  }
}
