# 生词高亮（词源同步）扩展侧实施计划

> **给审阅者：** 本计划用于评审实现方向、影响范围、风险和验证方式，不是逐行执行脚本。

**目标：** FluentRead 扩展侧接入已上线的外部词源只读同步接口（GET /api/sync/words），实现独立开关的生词四色高亮（英文页原文 + 中文页扩展译文）、后台定时同步、设置页板块与可查看的请求日志。

**范围：** 见 `docs/specs/2026-12-09-wordbook-sync-highlight.md`（含 2026-12-10 增补节）。不含：划词翻译、内置单词本、「再次相遇」行为变更、词形还原、点击交互、双向回写、依赖升级。

**方案摘要：** 配置进中央 Config 模型、token 走既有凭据管线（`token.wordSource`）；后台 `wordSourceSyncRuntime.ts` 负责 20h 阈值同步/空缓存补拉/手动刷新/测试连接（同一取数路径、单飞、冷却、错误日志落 `chrome.storage.local`）；`scanner.ts`/`readingText.ts` 先参数化再由 wordSource 复用，译文容器经 `visibleTranslation` 只读端口与谓词化放行接入；设置页在 LearningCenter 新 tab 挂载；改动全部注册进覆盖门清单。

**关键约束：**
- 门禁：`pnpm test:for -- <paths>`、`pnpm verify:dev -- --compile`、`pnpm sync:registries -- --check` 全绿；新增 `src/` 可执行模块四维 100% 覆盖并注册进 `tests/config/vitest.coverage.config.ts` 与 `tests/test-matrix.json`，禁止 coverage-ignore。
- 复用优先：不建并行配置/消息/广播体系；内容脚本 DOM/样式 `fr-`/`fluent-` 前缀并在卸载时清理。
- token 命名必须命中脱敏词族（`token.*`）；日志/错误文本绝不出现 token、完整 URL、响应体。

---

## 影响范围

- `src/core/config/model/configClass.ts` + `normalizeInputAndShortcuts.ts`：wordSource 配置组（总开关、apiUrl、四状态开关与颜色）声明与归一化；token 复用既有 `token` 凭据映射（`token.wordSource` 键），`credentials.ts` 预期零改动。
- `src/features/wordSource/`（新）：`protocol.ts`（消息常量）、`cacheModel.ts`（缓存/日志数据与环形淘汰）、`syncEngine.ts`（取数决策、响应严格校验、apiUrl 校验、错误码枚举）、`content/highlighter.ts`（四状态高亮特性）。
- `src/app/background/wordSourceSyncRuntime.ts`（新）：闹钟检查点（30–60 分钟）、启动阈值检查、单飞（实例内 + 落盘锁）、冷却期、tab 广播；在 `runtime.ts` safeInstall 注册；`messageRuntime.ts` 注册 testConnection/refreshNow/readLog handlers；`tabBroadcast.ts` `invalidationIntent` 增加新消息分支。
- `src/features/vocabulary/content/scanner.ts` + `readingText.ts`：参数化改造（高亮注册名、样式标记、CSS 注入、条目泛型、收集放行谓词、点击回调可选），保持「再次相遇」现有行为与 `tests/vocabularyReencounter.test.ts` 通过；`information-highlight/content/readingText.ts`（另一份相似文件）不动。
- `src/app/content/learningFeatures.ts`：新增 wordSource `ContentFeatureDefinition`（开关 + 无痕排除 + no-op 点击），站点排除/暂停由外层 `isPageRuntimeEnabled` 免费获得；配置变更订阅 → 更新样式/索引并重扫（AC4 路径）。
- `src/features/settings/ui/WordSourceHighlightSettings.vue`（新）+ `LearningCenter.vue`：新 tab「生词高亮（词源同步）」；`src/features/settings/model/navigation.ts` 补 settingsSearchTargets；i18n 按八语言模块化包（zh-CN/zh-TW/en-US/ja/ko/fr/ru/es）。
- 测试：`tests/wordSourceSyncEngine.test.ts`、`tests/wordSourceHighlight.test.ts`、`tests/wordSourceSettings.test.ts` 等；userscript 构建需排除新后台 runtime 与内容特性（沿用现有排除清单位置）。

## 任务分解

### 任务 1：中央配置与凭据接入

**目的：** 建立配置与 token 的权威来源，获得配置广播/备份/脱敏的既有通道。

**实现要点：**
- 新增字段：`wordSourceHighlightEnabled`（默认 false）、`wordSourceApiUrl`（默认空）、四状态 `wordSourceState<Pass|Fuzzy|No|Mastered>Enabled` 与对应颜色（默认 pass 关/绿、fuzzy 开/黄、no 开/红、mastered 开/灰），normalize 给默认值与色值白名单校验（`^#[0-9a-fA-F]{6}$`，非法回退默认）。
- token 存 `token.wordSource`（凭据管线自动拆分、脱敏、扩展页受控读取）；设置页以扩展页身份读写。
- apiUrl 归一化照 `nativeAsr.ts` 模板：仅 `https:`、拒绝 userinfo/query/hash 与控制字符、pathname 仅 `''`/`'/'`、归一化为 origin 存储。

**验证：** config 归一化单测（默认值/非法色回退/URL 拒绝面）；diff/备份脱敏断言（token 不出现在导出）。

**审阅重点：** 字段命名与既有 vocabulary 前缀惯例一致；不得自建私有配置存储。

### 任务 2：后台同步运行时

**目的：** 唯一的网络出口：阈值同步、手动刷新、测试连接、错误日志。

**实现要点：**
- 决策：`now − fetchedAt ≥ 20h` 或缓存为空才自动请求；手动刷新 ≥30 分钟强制间隔；测试连接豁免间隔但成功即更新缓存并起算间隔；换主机须重新通过测试连接（verified 门落盘）。
- 响应严格校验：顶层恰为 `{words:[...]}`、每项 `{name, state 0-3}`（`Number.isInteger`）、name 非空≤120 字符、`__proto__/constructor/prototype` 键拒绝（用 `setOwnProperty`/Map 组装）、先到优先去重、总数 >5 万整体拒绝；有界读取 + `AbortSignal.timeout`；`fetch` 用 `redirect: 'error'`。
- 失败路径：保留旧缓存，仅更新 `lastError`；429 读 `Retry-After`（缺省 +30 分钟）落盘 `cooldownUntil`，冷却内自动不重试；401 绝不自动重试，连续失败达 3 次在界面提示将触发服务端拉黑。
- 单飞两层：实例内 `inFlight ??=` + 落盘 `{startedAt, runId}`（<3 分钟内的 startedAt 不重复发）；闹钟 30–60 分钟检查点 + `onStartup`/`onInstalled` 主动阈值检查；时钟统一后台 `Date.now()`（依赖注入便于测试），epoch ms，回拨按「刚取过」。
- 请求日志：环形 100 条 `{time, source: auto|manual|test, ok, status?, errorCode 枚举, host, durationMs, wordCount}`，每次请求（含成功）都写；仅 host 不记完整 URL；错误码枚举 `network|timeout|parse|validate|auth|rate-limit|quota`。
- 成功后经 `tabBroadcast` 新消息 `WORD_SOURCE_CACHE_CHANGED` 广播（`invalidationIntent` 增分支）；handlers 按现有 vocabulary 模式注册。

**验证：** syncEngine 纯函数单测覆盖决策/校验/日志/时钟注入；runtime 集成测用注入依赖模拟 429/401/坏响应/并发单飞。

**审阅重点：** 三种拒绝的展示语义不混淆；冷却与间隔全部落盘；日志字段白名单。

### 任务 3：scanner/readingText 参数化（不改行为）

**目的：** 让两份 100% 覆盖的既有模块可被 wordSource 复用而不互相覆盖。

**实现要点：**
- `scanner.ts`：注入高亮注册名（wordSource 用四把：`fluentread-wordsource-state-<pass|fuzzy|no|mastered>`）、样式标记属性、CSS 内容、条目泛型；`open` 回调可选（wordSource 传 no-op，点击监听不注册或 no-op）。
- `readingText.ts`：`excluded` 选择器改为「基础排除 + 调用方注入放行谓词」；条目/命中类型泛型化；closed Shadow 的仅译文模式走 `registerVisibleTranslationRoot`/`readVisibleTranslationRoot` 端口（information-highlight 同型先例）。
- 「再次相遇」默认参数保持与现状逐字节等价；`tests/vocabularyReencounter.test.ts` 不改动地通过。

**验证：** 现有 reencounter 测试原样通过；新增参数化默认值等价性测试。

**审阅重点：** 不得破坏现有行为；只改 `vocabulary` 侧文件，`information-highlight` 那份不动。

### 任务 4：wordSource 内容高亮特性

**目的：** 页面与译文上的四色标注。

**实现要点：**
- 从缓存词表按启用状态过滤构建索引（关闭的状态不进索引不绘制）；每次扫描 occurrences 300 上限为预期行为（注释说明）。
- 译文容器放行：双语模式谓词 `closest('.fluent-read-bilingual-content[data-fr-translation-owned="true"]')`（spinner/indicator 等仍被排除）；仅译文模式经端口只扫 `.fluent-read-single-content`，宿主 light DOM 原文不扫；子树内 `a/code/kbd` 维持排除并测试钉住。
- 样式：`fr-` 前缀变量、字面色值（非 `var()`）写入 `::highlight()` 规则，注入前双重白名单校验；样式标签独立 `data-fr-wordsource-style` 标记。
- 注册进 `createLearningContentFeatures`：isEnabled = 开关 && verified && !inIncognitoContext；订阅配置变化即时重建（AC4）；`chrome.storage.onChanged` 监听缓存键作为广播之外的兜底触发。

**验证：** highlighter 单测（索引过滤/谓词放行/样式净化/清理）+ linkedom 测试底座（参照 `vocabularyReencounter.test.ts`）。

**审阅重点：** 扩展 UI 文字永不标色；无痕/排除名单强制点；卸载清理完整。

### 任务 5：设置页板块与 i18n

**目的：** 用户可见的配置与观测面。

**实现要点：**
- `WordSourceHighlightSettings.vue` 挂 LearningCenter 新 tab：总开关、apiUrl（placeholder 注明只填 `https://host[:port]`）、token 输入、测试连接（豁免间隔，成功提示并更新状态）、立即刷新（拒时显示下次可刷新时间）、四状态开关 + 颜色（预设下拉 + 自定义拾色）、上次成功读取时间/最近错误、请求日志折叠列表（时间/来源/结果/错误摘要，可复制）。
- navigation.ts 补搜索目标；i18n 八语言齐套；协议常量与后台 handlers 对齐任务 2。

**验证：** 组件测试（按钮语义/日志渲染不含 token）；八语言 key 完整性校验（沿用现有校验脚本）。

**审阅重点：** 三种拒绝文案分明；设置变更触发 config 订阅链路。

### 任务 6：测试与门禁收口

**目的：** 满足四维 100% 与三门禁。

**实现要点：**
- 新模块注册进 `tests/config/vitest.coverage.config.ts` include 清单与 `tests/test-matrix.json`（否则 audit 失败）。
- 全量跑 `pnpm test:for -- <涉及路径>`、`pnpm verify:dev -- --compile`、`pnpm sync:registries -- --check`。

**验证：** 三门禁输出全绿；无 coverage-ignore 注释。

**审阅重点：** 覆盖率清单遗漏会直接导致 verify 失败。

## 验收标准

- 开启并配置后：英文页原文与中文页扩展译文按状态标色；关闭翻译时中文页无高亮；扩展自己的浮层/面板文字永不标色；无痕与排除名单站点无高亮。
- 同步节奏：重启扩展 <20h 不发请求；30 分钟内手动刷新被拒并显示下次可刷新时间；测试连接成功即建立缓存；服务不可达时旧缓存生效、失败原因与请求日志可见（含每次测试连接记录）。
- 开关/颜色修改即时生效；内置单词本与「再次相遇」行为不受影响（其测试不破）。
- 三门禁全绿 + 新模块四维 100%。

## 风险与假设

- scanner/readingText 改造是本计划最大风险点：默认参数必须与现状逐字节等价，出现行为漂移立即回退重设计。
- 服务端 30 次/小时为共享配额：测试连接与手动刷新都消耗，冷却/间隔语义已对齐但需实测确认 UX 不迷惑。
- 大词表（约 2000 词）在密集页面的 300 命中上限为预期行为，写入注释与文档。
- 外部词源接口为 `GET /api/sync/words`；若后续接口路径调整需同步本计划与规格。
