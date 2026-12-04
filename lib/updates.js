/**
 * 版本检测：以 lockfile 的解析版本为准，去 registry 查候选版本。
 * 只读操作，不写 profile、不安装任何东西。
 *
 * 与桌面版对齐的两处关键改动：
 *  1) registry 同源：检测源必须等于 pnpm 实际使用的源，否则会出现
 *     「检测到新版、安装报 ERR_PNPM_NO_MATCHING_VERSION」的假失败；
 *  2) DSH 版本可解析：dsh-version.js 提供 asar 兜底，兼容性判定不再恒为 unknown。
 */
import { readProfile, readLockVersions, specKind } from './profile.js';
import { parseSpec, parseSemver, cmpSemver, isValidPkgName } from './util.js';
import { judgeCompatibility } from './doctor.js';
import { findPnpm, resolveRegistry } from './exec.js';
import { resolveDshVersion } from './dsh-version.js';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

function normalizeRegistry(v) {
  const s = String(v || '').trim().replace(/[/]+$/, '');
  return /^https?:[/][/]/.test(s) ? s : '';
}

function registryOf(cfg, resolved) {
  const explicit = normalizeRegistry(cfg && cfg.registry);
  if (explicit) return explicit;
  const fromPnpm = normalizeRegistry(resolved);
  if (fromPnpm) return fromPnpm;
  const env = normalizeRegistry(process.env.DSH_REGISTRY);
  if (env) return env;
  return DEFAULT_REGISTRY;
}

async function fetchLatest(name, base, cfg) {
  if (!isValidPkgName(name)) return { ok: false, reason: '非法包名' };
  if (!base) return { ok: false, reason: '非法的 registry 地址' };
  try {
    const res = await fetch(base + '/' + name + '/latest', {
      signal: AbortSignal.timeout(Math.max(5000, Number((cfg && cfg.timeoutMs) || 20000))),
      headers: { accept: 'application/json' }
    });
    if (res.status === 404) return { ok: false, reason: 'HTTP 404（包不存在）' };
    if (!res.ok) return { ok: false, reason: 'HTTP ' + res.status };
    const j = await res.json();
    if (!j || !j.version) return { ok: false, reason: '响应缺少 version' };
    return { ok: true, latest: j.version, engines: j.engines || null, dsh: j.dsh || null };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.max(1, Math.min(limit || 1, items.length))).fill(0).map(async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

export async function checkUpdates(profileDir, cfg) {
  /* registry 同源：pnpm 实际用的源才是安装时能取到版本的源。
     取不到就回落显式配置/默认源，不猜。 */
  let resolvedRegistry = null;
  if (!normalizeRegistry(cfg && cfg.registry)) {
    try {
      const pnpmCjs = findPnpm();
      resolvedRegistry = await resolveRegistry(pnpmCjs, profileDir);
    } catch (e) { resolvedRegistry = null; }
  }
  const registry = registryOf(cfg, resolvedRegistry);

  /* DSH 版本：cfg → env → app.asar → profile，四路兜底 */
  const dsh = resolveDshVersion(profileDir, cfg);
  const dshVersion = dsh.version;

  const prof = readProfile(profileDir);
  const lock = readLockVersions(profileDir);
  const frozenList = Array.isArray(cfg && cfg.frozenPackages) ? cfg.frozenPackages : [];
  const names = Object.keys(prof.deps);
  const targets = [];
  const skipped = [];
  for (const name of names) {
    if (!isValidPkgName(name)) { skipped.push({ name, reason: '非法包名' }); continue; }
    const kind = specKind(prof.deps[name]);
    if (kind === 'local') {
      /* 与桌面版对齐：本地依赖也要出现在结果里（state = local），
         而不是被静默跳过——否则两边「总数」永远差一个，用户无法核对。 */
      targets.push({ name, kind, declared: String(prof.deps[name]), resolved: lock[name] || '', localOnly: true });
      continue;
    }
    targets.push({ name, kind, declared: String(prof.deps[name]), resolved: lock[name] || '' });
  }

  const results = await mapLimit(targets, Math.max(1, Math.min(Number((cfg && cfg.concurrency) || 8), 16)), async (t) => {
    if (t.localOnly) return { ...t, state: 'local', reason: '本地依赖（file:/link:），不参与升级' };
    /* 冻结名单也要出现在结果里：静默过滤会让「为什么它不更新」无从排查 */
    if (frozenList.indexOf(t.name) >= 0) {
      return { ...t, state: 'frozen', reason: '在冻结名单（frozenPackages）中，不参与检测与升级' };
    }
    if (t.kind === 'github') {
      return { ...t, state: 'manual', reason: 'GitHub 源需人工确认，本工具不自动判定' };
    }
    const r = await fetchLatest(t.name, registry, cfg);
    if (!r.ok) return { ...t, state: 'failed', reason: r.reason };
    const cur = parseSpec(t.resolved || t.declared);
    const lat = parseSemver(r.latest);
    if (!cur || !lat) return { ...t, state: 'unknown', reason: '版本号无法解析', candidate: r.latest };
    if (lat.pre) return { ...t, state: 'prerelease', reason: '候选是预发布版本', candidate: r.latest };
    /* 先判方向：registry 的 latest 可能低于本地（包被回收、本地装了更高版本） */
    const dir = cmpSemver(r.latest, cur.base);
    if (dir === null) return { ...t, state: 'unknown', reason: '版本方向无法判断', candidate: r.latest };
    if (dir === 0) return { ...t, state: 'uptodate', candidate: r.latest };
    if (dir < 0) return { ...t, state: 'downgrade', reason: 'registry 最新版低于当前安装版本', candidate: r.latest };

    /* 兼容性：作者声明的 dsh 兼容范围不含当前宿主版本时，不建议升级 */
    const compat = judgeCompatibility({ dsh: r.dsh }, dshVersion);
    if (compat.state === 'incompatible') {
      return { ...t, state: 'incompatible', reason: compat.label, candidate: r.latest, compatibility: compat };
    }

    /* 与桌面版 3.3.5 registry.mjs 完全对齐：只有 major 变化才算 major。
       0.x 的次版本（如 0.2.7 -> 0.3.0）按 semver 属 minor，交给 safetyLevel 决断：
       conservative 档仍会因风险分级把它留在待确认，standard/aggressive 档可自动装。
       把这条硬编码在检测层会让三个安全等级在这一项上毫无区别。 */
    if (cur.major !== lat.major) return { ...t, state: 'major', reason: '主版本变更，需人工确认', candidate: r.latest, compatibility: compat };
    return { ...t, state: 'updatable', candidate: r.latest, compatibility: compat };
  });

  const count = (s) => results.filter((x) => x.state === s).length;
  const summary = {
    total: results.length,
    updatable: count('updatable'),
    major: count('major'),
    uptodate: count('uptodate'),
    failed: count('failed'),
    skipped: skipped.length,
    downgrade: count('downgrade'),
    incompatible: count('incompatible'),
    frozen: count('frozen'),
    prerelease: count('prerelease'),
    manual: count('manual'),
    unknown: count('unknown')
  };
  return {
    items: results,
    skipped,
    summary,
    profile: prof.name,
    registry,
    registrySource: normalizeRegistry(cfg && cfg.registry) ? 'config' : (resolvedRegistry ? 'pnpm' : 'default'),
    dshVersion,
    dshVersionSource: dsh.source
  };
}

/**
 * 取某个具体版本的 manifest。
 * 更新前必须用「目标版本自己的声明」判兼容，而不是用当前版本——
 * 桌面版 v3.2.9/v3.3.2 的核心修复之一：拿 latest 的兼容声明去判候选版本，
 * 会把「新版本要求更高的 DSH」放过，装完再回滚。
 */
export async function fetchVersionManifest(name, version, base, cfg) {
  if (!isValidPkgName(String(name))) return { ok: false, reason: '非法包名' };
  const ver = String(version || '').trim().replace(/^[\^~>=<\s]+/, '');
  if (!ver) return { ok: false, reason: '缺少目标版本' };
  if (!base) return { ok: false, reason: '非法的 registry 地址' };
  try {
    const res = await fetch(base + '/' + name + '/' + encodeURIComponent(ver), {
      signal: AbortSignal.timeout(Math.max(5000, Number((cfg && cfg.timeoutMs) || 20000))),
      headers: { accept: 'application/json' }
    });
    if (!res.ok) return { ok: false, reason: 'HTTP ' + res.status };
    return { ok: true, manifest: await res.json() };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}
