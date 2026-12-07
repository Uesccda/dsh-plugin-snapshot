# 更新记录

## 0.4.0 — 2026-12-07

新增**可选的匿名装机计数**，用来把「下载次数」和「真实装机数」分开。

npm 的 downloads 统计包含镜像同步、CI、爬虫，1915 次下载并不等于 1915 个用户。
本版起插件可以按 UUID 去重上报，得到的是独立装机数。

### 默认关闭
没配置 `telemetry.endpoint` 就**完全不联网**。开启需要同时满足：
```yaml
telemetry:
  enabled: true
  endpoint: https://<你的 worker>/report
```

### 上报内容
严格只有三个字段，不多发一个字节：

| 字段 | 说明 |
|---|---|
| `id` | 首次加载生成的 UUID v4，存在插件数据目录 `install-id.json`，不含任何硬件/账户信息 |
| `version` | 插件版本 |
| `dshVersion` | 宿主 DSH 版本（用于看版本分布） |

不含 IP（插件端不主动带）、主机名、用户名、路径、会话内容。

### 节流与容错
- 同一 id + 同一 version 最多 24 小时报一次；**版本变了立即重报**，便于观察升级曲线
- 启动后延迟 3 秒上报，`timer.unref()`，不拖慢启动也不阻塞退出
- 5 秒超时，网络失败/非 2xx 一律静默吞掉

### 新增文件
- `lib/telemetry.js` — 客户端：UUID 生成与持久化、节流判定、上报
- `server/cf-worker.js` — 服务端参考实现（Cloudflare Workers + KV，约 3 分钟部署）
- `test/telemetry.test.mjs` — 18 项测试

### 服务端去重
Worker 用 KV key `i:<uuid>` 存记录，同一个 id 重复上报只更新 `lastSeen`，不增加 `total`。
所以 `GET /stats` 返回的 `total` 是独立装机数，不是上报次数。

测试：47 → **65** 项。

---

## 0.3.9 — 2026-12-04

对齐桌面版 `dsh-plugin-updater 3.3.5` 的升级链路语义，14 项逐条收敛。

### 检测口径对齐
- **只有 major 变化才判 major**：移除 0.x 次版本特例（`0.2.7 → 0.3.0` 现按 semver 判为 minor），与 3.3.5 的 `registry.mjs` 完全一致
- **local 依赖计入结果**：`file:`/`link:` 依赖以 `state: "local"` 出现，不再静默跳过——两边「总数」不再差一个
- 新增 `fetchVersionManifest(name, version)`：更新前用**目标版本自己的声明**判兼容，而不是当前版本

### 判定升级
- `engines.dsh` 从「仅展示」改为**真判定**，支持多段 OR（`>=0.1.6-0 <0.2.0 || >=0.2.0-0 <0.3.0`）
- 新增 `peerDependencies["@deepseek-ai/dsh"]` 判定（作者把要求写在 peer 里的包不再漏判）
- `^0.x` 按 semver 精确收敛（`^0.2.3` 只允许 `0.2.x`）

### 新增 lib/policy.js
- 三档安全等级：`conservative` / `standard` / `aggressive`
- `classifyItem()` 逐包风险分级（low / medium / high / blocked）
- `buildPlan()` 统一产出 targets / blocked / deferred / groups
- `preflight()` 七项预检：profile 结构、pnpm 运行时、磁盘分级、可写、核心 bundle（桌面版豁免）

### 新增 lib/health-gate.js
- 装完后的静态健康校验：清单结构、依赖目录、入口完整性、lockfile 与磁盘比对
- **exports 通配符不误报**：`"./locale/*.json"` 不再当字面文件名做 existsSync
- `diffHealth()` 只回滚「这次新引入」的问题，历史问题不重复触发

### 主链路（runAutoUpdate）
- 顺序对齐 `transaction.mjs`：计划 → 预检 → 目标兼容 → 探针 → 快照 → 安装 → 健康闸门 → 收尾
- 新增结局：`nothing-to-do`（有候选但全被挡）、`preflight-failed`、`probe-failed`、`unhealthy-rolled-back`、`cooling`
- 确定性失败（版本不存在/引擎不支持）**单包跳过**，不再拖累其余包回滚
- 包级回滚后重装失败不再升级为 `rollback-failed`
- 用户取消后 `cancelCooldownMin`（默认 30 分钟）内不再自动装

### 新增配置
`safetyLevel`、`allowMajorUpdates`、`healthGate`、`autoRollbackOnUnhealthy`、`cancelCooldownMin`、`maxRetries`、`retryDelayMs`、`frozenPackages`、`dshVersion`。

### 测试
从 14 项增至 **47 项**（新增 `test/upgrade.test.mjs`、`test/policy.test.mjs`）。

---

## 0.3.8 — 未单独发布（内容已并入 0.3.9）

### 升级成功率专项
- **构建授权表**（`lib/allow-builds.js`）：不再对每次安装无差别加 `--ignore-scripts`，改为读 profile 的 `allowBuilds` / `onlyBuiltDependencies` 逐包放行。此前该开关把用户已授权的 `dsh-purge` postinstall 一并否决，导致「版本装上了、bundle 没生成」
- **双条件成功判定**：磁盘版本 **且** 清单声明都等于目标（声明取安装**之后**回读值，避免拿旧值恒假）
- **registry 同源**（`lib/exec.js` `resolveRegistry`）：先跑 `pnpm config get registry`，消除「检测到新版、安装报 ERR_PNPM_NO_MATCHING_VERSION」的假失败
- **DSH 版本四路兜底**（`lib/dsh-version.js`）：cfg → env → **app.asar 扫描解析** → profile。此前只读 `DSH_VERSION` 环境变量，实际恒为 null，兼容性判定形同虚设
- **EPERM 待办队列**：被占用失败的包写入 `pending.json`，下次启动优先重试（插件形态无法关闭宿主，这是等效补偿）
- 新增 `capabilities()` 能力声明、`dryRun`、进程内互斥、取消入口 `/api/auto/cancel`

---

## 0.3.7 及更早

见 npm 页面版本历史：https://www.npmjs.com/package/dsh-plugin-snapshot?activeTab=versions
