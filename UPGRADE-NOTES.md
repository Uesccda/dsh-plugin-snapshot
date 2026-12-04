# 0.3.9 升级链路整改说明（对齐 dsh-plugin-updater 3.3.5）

> 目标：与桌面端 3.3.5 的升级语义一致，同时保留插件形态能做的事。
> 桌面端未做任何改动。

## 一、与 3.3.5 逐条对齐

| # | 桌面版修复 | 版本 | 插件版 0.3.9 |
|---|---|---|---|
| 1 | 只有 major 变化才判 major（0.x 次版本不算） | v3.2.9 | ✅ 移除 0.x 特例 |
| 2 | local 依赖计入结果（state=local） | — | ✅ 不再静默跳过 |
| 3 | 安全等级 + 风险分级 + buildPlan | v3.2.9/3.3.x | ✅ `lib/policy.js` |
| 4 | 预检 preflight（清单/pnpm/磁盘/可写/核心） | 3.3.x | ✅ 同一实现 |
| 5 | nothing-to-do 结局 | v3.2.9 | ✅ 与 no-update 分离 |
| 6 | 目标版本兼容性（不是当前版本） | v3.2.9 | ✅ fetchVersionManifest |
| 7 | peerDependencies[@deepseek-ai/dsh] | v3.3.2 | ✅ doctor.js |
| 8 | engines 多段 OR（a || b || c） | v3.2.9 | ✅ satisfiesRange |
| 9 | 确定性失败单包跳过 | v3.2.12 | ✅ 只回滚可重试项 |
| 10 | 包级回滚后重装失败不算 rollback-failed | v3.2.12 | ✅ 记 install-failed |
| 11 | 取消后 30 分钟冷却 | v3.3.2 | ✅ cancelCooldownMin |
| 12 | 健康闸门 + 不健康回滚 | v3.2.12/3.3.5 | ✅ `lib/health-gate.js` |
| 13 | exports 通配符不误报 | v3.3.5 | ✅ 跳过含 * 的条目 |
| 14 | 桌面版核心包豁免 | v3.3.5 | ✅ electron 环境豁免 |

## 二、保留的插件形态差异（已在 capabilities 声明）

| 能力 | 桌面版 | 插件版 |
|---|---|---|
| 关闭/重启宿主 | 可关闭后可热更新 | 不可关闭 → EPERM 进 pending 队列，下次启动优先重试 |
| 官方 dsh-plugin-manager 通道 | 从 app.asar 解包调用 | 不可用 → 直连 pnpm |
| 读 app.asar 取 DSH 版本 | 原生 | 用 original-fs 扫描 asar header（已实测可读） |

## 三、新增配置

| 键 | 默认 | 说明 |
|---|---|---|
| `safetyLevel` | `conservative` | conservative / standard / aggressive |
| `allowMajorUpdates` | 由 safetyLevel 推导 | 显式覆盖分档默认值 |
| `healthGate` | `true` | 装完做静态健康校验 |
| `autoRollbackOnUnhealthy` | `true` | 校验不过自动回滚 |
| `cancelCooldownMin` | `30` | 取消后多久内不再自动装 |
| `maxRetries` / `retryDelayMs` | 1 / 45000 | 轮次重试 |
| `frozenPackages` | `[]` | 冻结名单（结果里标 frozen） |
| `dshVersion` | 空 | 显式指定；留空自动解析 |

## 四、outcome 状态机（与桌面版同名）

`updated | partial-updated | nothing-to-do | no-update | dry-run | cooling | busy |
preflight-failed | probe-failed | locked-abort | failed-rolled-back | failed-rollback-error |
rollback-failed | unhealthy-rolled-back | cancelled | error`

## 五、验收

```powershell
node --test test/plugin.test.mjs test/upgrade.test.mjs test/policy.test.mjs   # 47 项
```

实测口径（本机 profile，2026-12-04）：

| 指标 | 插件 0.3.9 | 桌面 3.3.7 |
|---|---|---|
| 检测总数 | 46 | 46 |
| 可自动装 | 2 | 2 |
| 待确认 | 2 | 2 |
| 本地依赖 | 1 (local) | 1 (local) |
