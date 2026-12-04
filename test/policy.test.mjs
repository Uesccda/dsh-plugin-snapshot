/**
 * 0.3.9 策略层 / 健康闸门 / 判定升级专项测试。
 * 只测纯逻辑，不触网、不写真实 profile。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { resolvePolicy, classifyItem, buildPlan, isCoreBundle, LEVEL_PRESETS } = await import('../lib/policy.js');
const { checkManifestShape, entryProblems, healthCheck } = await import('../lib/health-gate.js');
const { judgeCompatibility } = await import('../lib/doctor.js');

/* ---------------- 策略层 ---------------- */

test('策略：safetyLevel 优先，其次按 allowMajorUpdates 推断，最后保守', () => {
  assert.equal(resolvePolicy({ safetyLevel: 'aggressive' }).level, 'aggressive');
  assert.equal(resolvePolicy({ allowMajorUpdates: true }).level, 'standard');
  assert.equal(resolvePolicy({}).level, 'conservative');
  assert.equal(resolvePolicy({}).allowMajor, false);
  assert.equal(resolvePolicy({ safetyLevel: 'aggressive' }).allowMajor, true);
});

test('策略：单键覆盖能压过分档默认值', () => {
  const p = resolvePolicy({ safetyLevel: 'aggressive', allowMajorUpdates: false });
  assert.equal(p.allowMajor, false);
  const g = resolvePolicy({ safetyLevel: 'conservative', healthGate: false });
  assert.equal(g.requireHealthGate, false);
});

test('策略：核心 bundle 永远 blocked，主版本只标 high', () => {
  assert.equal(isCoreBundle('@deepseek-ai/dsh'), true);
  assert.equal(isCoreBundle('@deepseek-ai/dsh-base'), true);
  assert.equal(isCoreBundle('dsh-foo'), false);

  const core = classifyItem({ name: '@deepseek-ai/dsh-base', state: 'updatable' }, { policy: LEVEL_PRESETS.standard });
  assert.equal(core.risk, 'blocked');

  const major = classifyItem({ name: 'some-plugin', state: 'major' }, { policy: LEVEL_PRESETS.conservative });
  assert.equal(major.risk, 'high');
  assert.notEqual(major.risk, 'blocked');
});

test('策略：明确不兼容 → blocked；预发布在保守档 → blocked', () => {
  const inc = classifyItem({ name: 'p', state: 'updatable', compatibility: { state: 'incompatible' } }, { policy: LEVEL_PRESETS.standard });
  assert.equal(inc.risk, 'blocked');
  const pre = classifyItem({ name: 'p', state: 'prerelease' }, { policy: LEVEL_PRESETS.conservative });
  assert.equal(pre.risk, 'blocked');
});

test('计划：保守档把主版本放进 deferred，激进档放进 targets', () => {
  const items = [
    { name: 'a', state: 'updatable', resolved: '1.0.0', candidate: '1.0.1' },
    { name: 'b', state: 'major', resolved: '1.0.0', candidate: '2.0.0' }
  ];
  const con = buildPlan(items, { safetyLevel: 'conservative' });
  assert.equal(con.targets.length, 1);
  assert.equal(con.deferred.length, 1);
  assert.equal(con.deferred[0].name, 'b');

  const agg = buildPlan(items, { safetyLevel: 'aggressive' });
  assert.equal(agg.targets.length, 2);
  assert.equal(agg.deferred.length, 0);
});

test('计划：冻结名单被整体跳过，且不进 blocked', () => {
  const items = [{ name: 'a', state: 'updatable', resolved: '1.0.0', candidate: '1.0.1' }];
  const r = buildPlan(items, { safetyLevel: 'standard', frozenPackages: ['a'] });
  assert.equal(r.targets.length + r.blocked.length + r.deferred.length, 0);
});

test('计划：分组把低风险批量、高风险单独', () => {
  const items = [
    { name: 'a', state: 'updatable', resolved: '1.0.0', candidate: '1.0.1' },
    { name: 'b', state: 'major', resolved: '1.0.0', candidate: '2.0.0' }
  ];
  const r = buildPlan(items, { safetyLevel: 'aggressive' });
  assert.equal(r.groups.length, 2);
  assert.equal(r.groups[0].batch, true);
  assert.equal(r.groups[1].batch, false);
});

/* ---------------- 健康闸门 ---------------- */

test('健康闸门：清单结构异常能被识别', () => {
  assert.deepEqual(checkManifestShape({ dependencies: {} }), []);
  assert.ok(checkManifestShape({ dependencies: [] }).length > 0);
  assert.ok(checkManifestShape({ dsh: { profile: { bundles: 'nope' } } }).length > 0);
  assert.ok(checkManifestShape({ dsh: { profile: { bundles: ['../evil'] } } }).length > 0);
});

function mkPkg(manifest) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest), 'utf8');
  return dir;
}

test('健康闸门：入口文件缺失判 error', async () => {
  const dir = mkPkg({ name: 'p', version: '1.0.0', main: 'index.js' });
  const r = await entryProblems(dir, 'p');
  assert.ok(r.length >= 1);
  assert.equal(r[0].severity, 'error');
});

test('健康闸门：exports 通配符不误报（v3.3.5 关键修复）', async () => {
  const dir = mkPkg({ name: 'p', version: '1.0.0', exports: { './locale/*.json': './locale/*.json' } });
  writeFileSync(join(dir, 'index.js'), '', 'utf8');
  const r = await entryProblems(dir, 'p');
  assert.deepEqual(r, []);
});

test('健康闸门：入口存在时不报问题', async () => {
  const dir = mkPkg({ name: 'p', version: '1.0.0', main: './index.js' });
  writeFileSync(join(dir, 'index.js'), 'export {}', 'utf8');
  const r = await entryProblems(dir, 'p');
  assert.deepEqual(r, []);
});

test('健康闸门：完整检查在空 profile 上是 unhappy（目录缺失）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-full-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { foo: '1.0.0' } }), 'utf8');
  const r = await healthCheck({ profileDir: dir });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.code === 'missing-dir'));
});

/* ---------------- 兼容性判定 ---------------- */

test('兼容：engines 多段 OR 正确解析', () => {
  const pkg = { engines: { dsh: '>=0.1.6-0 <0.2.0 || >=0.2.0-0 <0.3.0' } };
  assert.equal(judgeCompatibility(pkg, '0.2.2-rc.5').state, 'compatible');
  assert.equal(judgeCompatibility({ engines: { dsh: '>=0.3.0' } }, '0.2.2-rc.5').state, 'incompatible');
});

test('兼容：peerDependencies 与 engines 同等对待', () => {
  assert.equal(judgeCompatibility({ peerDependencies: { '@deepseek-ai/dsh': '>=0.2.0' } }, '0.2.2-rc.5').state, 'compatible');
  assert.equal(judgeCompatibility({ peerDependencies: { '@deepseek-ai/dsh': '>=0.3.0' } }, '0.2.2-rc.5').state, 'incompatible');
});

test('兼容：dshReleases 的否定声明压过 engines 的肯定声明', () => {
  const pkg = {
    dsh: { compatibility: { dshReleases: { '0.2.2-rc.5': 'incompatible' } } },
    engines: { dsh: '>=0.2.0' }
  };
  assert.equal(judgeCompatibility(pkg, '0.2.2-rc.5').state, 'incompatible');
});
