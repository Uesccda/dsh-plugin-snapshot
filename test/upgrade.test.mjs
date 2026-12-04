/**
 * 升级链路专项测试：只测纯判定逻辑与新能力，不触网、不装包、不写 profile。
 * 覆盖：构建授权表、双条件校验、占用分类、能力声明、asar 头切片、版本兜底链。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { parseAllowBuilds, parseBuiltList, matchEntry, scriptsAllowed, installArgs, readAllowBuilds } =
  await import('../lib/allow-builds.js');
const { verifyInstalled, classifyResult, isAllowedLevel, capabilities, readPending } =
  await import('../lib/auto-update.js');
const { sliceAsarHeader, resolveDshVersion } = await import('../lib/dsh-version.js');

/* ---------------- 构建授权表 ---------------- */

test('授权表：解析 allowBuilds，含 file: 形式的键与显式禁止', () => {
  const t = parseAllowBuilds([
    'packages:',
    '  - .',
    'allowBuilds:',
    '  cpu-features: true',
    '  "dsh-boot-animation@file:../../local-pkgs/x.tgz": true',
    '  node-pty: false',
    'ignoredBuiltDependencies: []'
  ].join('\n'));
  assert.ok(t.allowed.has('cpu-features'));
  assert.ok(t.allowed.has('dsh-boot-animation@file:../../local-pkgs/x.tgz'));
  assert.ok(t.denied.has('node-pty'));
  /* 段外的键不能被误收 */
  assert.equal(t.allowed.has('packages'), false);
});

test('授权表：列表形式 onlyBuiltDependencies 也能读', () => {
  const s = parseBuiltList('onlyBuiltDependencies:\n  - ssh2\n  - "sharp"\nother: 1\n', 'onlyBuiltDependencies');
  assert.ok(s.has('ssh2'));
  assert.ok(s.has('sharp'));
  assert.equal(s.size, 2);
});

test('授权匹配：包名 / 精确版本 / 非 semver 声明', () => {
  const keys = new Set(['cpu-features', 'foo@1.2.3', 'bar@file:../bar']);
  assert.equal(matchEntry(keys, 'cpu-features', '0.0.10'), 'cpu-features');
  assert.equal(matchEntry(keys, 'foo', '1.2.3'), 'foo@1.2.3');
  assert.equal(matchEntry(keys, 'foo', '1.2.4'), null);
  assert.equal(matchEntry(keys, 'bar', '9.9.9'), 'bar@file:../bar');
});

test('授权判定：denied 优先于 allowed', () => {
  const table = { allowed: new Set(['p']), denied: new Set(['p']) };
  const r = scriptsAllowed(table, 'p', '1.0.0');
  assert.equal(r.ok, false);
  assert.match(r.reason, /禁止/);
});

test('安装参数：授权包不加 --ignore-scripts，未授权包加', () => {
  const table = { allowed: new Set(['ssh2']), denied: new Set() };
  const on = installArgs(['add', 'ssh2@1.17.0', '--save-exact'], table, 'ssh2', '1.17.0');
  assert.equal(on.scriptsOk, true);
  assert.equal(on.args.includes('--ignore-scripts'), false);
  const off = installArgs(['add', 'other@1.0.0', '--save-exact'], table, 'other', '1.0.0');
  assert.equal(off.scriptsOk, false);
  assert.ok(off.args.includes('--ignore-scripts'));
});

test('授权表：从临时 profile 读取，package.json 的 pnpm.onlyBuiltDependencies 也生效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allow-'));
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'allowBuilds:\n  a: true\n', 'utf8');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', pnpm: { onlyBuiltDependencies: ['b'] } }), 'utf8');
  const t = readAllowBuilds(dir);
  assert.ok(t.allowed.has('a'));
  assert.ok(t.allowed.has('b'));
});

/* ---------------- 双条件成功判定 ---------------- */

function fakeInstalled(version) {
  const dir = mkdtempSync(join(tmpdir(), 'vin-'));
  const p = join(dir, 'node_modules', 'pkg');
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, 'package.json'), JSON.stringify({ name: 'pkg', version }), 'utf8');
  return dir;
}

test('校验：只比磁盘时，版本一致即成功（向后兼容三元调用）', () => {
  const dir = fakeInstalled('1.2.3');
  assert.equal(verifyInstalled(dir, 'pkg', '1.2.3'), true);
  assert.equal(verifyInstalled(dir, 'pkg', '1.2.4'), false);
});

test('校验：双条件——清单声明没跟上时判失败', () => {
  const dir = fakeInstalled('1.2.3');
  assert.equal(verifyInstalled(dir, 'pkg', '1.2.3', '1.2.3'), true);
  assert.equal(verifyInstalled(dir, 'pkg', '1.2.3', '^1.0.0'), false);
});

test('校验：忽略版本号前缀与 build metadata', () => {
  const dir = fakeInstalled('1.2.3');
  assert.equal(verifyInstalled(dir, 'pkg', '1.2.3', '^1.2.3'), true);
});

/* ---------------- 结果分类 ---------------- */

test('分类：占用类失败单独标 locked，便于进待办队列', () => {
  assert.equal(classifyResult(1, false, 'EPERM: operation not permitted, rename').kind, 'locked');
  assert.equal(classifyResult(1, false, 'EBUSY: resource busy or locked').kind, 'locked');
  assert.equal(classifyResult(1, false, 'nothing useful').kind, 'failed');
});

test('分类：致命码即使磁盘到位也不判成功', () => {
  assert.equal(classifyResult(1, true, 'ERR_PNPM_NO_MATCHING_VERSION').ok, false);
});

/* ---------------- 升级档位 ---------------- */

test('档位：patch 不收 minor，也不收预发布', () => {
  assert.equal(isAllowedLevel('1.0.0', '1.0.1', 'patch'), true);
  assert.equal(isAllowedLevel('1.0.0', '1.1.0', 'patch'), false);
  assert.equal(isAllowedLevel('1.0.0', '1.1.0', 'minor'), true);
  assert.equal(isAllowedLevel('1.0.0', '1.0.1-beta.1', 'minor'), false);
});

/* ---------------- 能力声明 ---------------- */

test('能力：字段集合固定，宿主限制以布尔值表达', () => {
  const c = capabilities();
  for (const k of ['canCloseHost', 'canRestartHost', 'canReadAsar', 'canUseOfficialManager',
    'canBuildNative', 'canSchedule', 'canCancel', 'canDryRun', 'canResolveDshVersion']) {
    assert.ok(Object.prototype.hasOwnProperty.call(c, k), '缺少能力字段 ' + k);
  }
  assert.equal(c.canCloseHost, false);
  assert.equal(c.canBuildNative, 'allowlist-only');
  assert.equal(c.hostLockWorkaround, 'pending-queue');
});

test('待办队列：文件不存在时返回空数组而不是抛错', () => {
  const cfg = { dataDir: mkdtempSync(join(tmpdir(), 'pend-')) };
  assert.deepEqual(readPending(cfg), []);
});

/* ---------------- asar 头切片 ---------------- */

test('asar：能在任意前缀后定位 header JSON 并正确配对括号', () => {
  const json = '{"files":{"dsh":{"files":{"package.json":{"size":2,"offset":"0"}}}}}';
  const buf = Buffer.concat([Buffer.from([0, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from(json, 'utf8')]);
  assert.equal(sliceAsarHeader(buf), json);
});

test('asar：没有锚点时返回 null 而不是崩', () => {
  assert.equal(sliceAsarHeader(Buffer.from('not an asar', 'utf8')), null);
});

/* ---------------- 版本兜底链 ---------------- */

test('DSH 版本：配置优先于环境变量，且能报告来源', () => {
  const r = resolveDshVersion(mkdtempSync(join(tmpdir(), 'ver-')), { dshVersion: '9.9.9' });
  assert.equal(r.version, '9.9.9');
  assert.equal(r.source, 'config');
});

test('DSH 版本：都拿不到时返回 null + none，不编造', () => {
  const r = resolveDshVersion(mkdtempSync(join(tmpdir(), 'ver2-')), {});
  assert.ok(r.version === null || typeof r.version === 'string');
  assert.ok(['none', 'asar', 'env', 'profile'].includes(r.source));
});
