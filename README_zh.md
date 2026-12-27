# Extension-Decision（决策模型）

[English](README.md) | 简体中文

[![License: LGPL-3.0](https://img.shields.io/github/license/lesser0/Extension-Decision)](LICENSE) [![Unit Tests](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml/badge.svg)](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml)

为 SillyTavern 提供基于语义决策 API（`noul`、`choice`、`score`）的世界书智能激活扩展，同时为 STscript 与其他扩展公开统一的决策评估接口。

- **相比关键词 / 向量化匹配**：基于当前聊天消息、角色卡字段、作者注释及可扫描扩展提示词的语义进行判断，不再局限于字面关键词命中、复杂正则或向量化匹配，降低漏触发与误触发，精准包含所需条目同时节约不必要条目的上下文长度。

## 特性

- **原生回退**：若决策请求失败，自动恢复原始关键词与向量化激活，回退至 SillyTavern 原生激活流程。
- **标记关键词覆盖**：在世界书关键词中用 `~...~` （排除 `~~...~~` 等双波浪号）包裹专为决策模型编写的激活条件。存在此类标记时，仅将去除外层标记后的文本发送给决策 API 并排除其余关键词；若主关键词含标记，未带标记的可选过滤词也会一并省略（除非其自身也带标记）。原始关键词保持不变，兼顾原生关键词触发与回退。
- **完整兼容原生世界书语义**：保留常驻、禁用、触发类型过滤、角色过滤、装饰器（`@@activate` / `@@dont_activate`）、定时效果（`delay` / `sticky` / `cooldown`）、选择性逻辑提示、递归扫描与延迟递归、包含组、概率与预算控制。
- **无副作用宏求值**：兼容实验性宏引擎与旧版宏引擎，在决策评估前拦截状态修改类宏（如 `setvar`、`addvar`、`incvar` 等），避免污染聊天变量。
- **上下文预算控制与串行分片**：按上下文 token 预算与单批问题数上限自动拆批；超长上下文会按完整消息/注入条目从新到旧串行分片评估，裁剪已激活条目，若任意分片返回错误（如 HTTP 429 超 TPM 限流）则报错并回退原生激活。
- **多 API 有序轮替与预算重打包**：在 **连接配置** 中按优先级排列多个 API。当某个 API 在中途分批或分片报错时，仅将未完成的问题与剩余上下文分片交给下一个已启用的 API，并按该 API 的上下文与批处理上限重新打包，不丢失未截断的原始问题。
- **多密钥自动轮询与重试**：当同一端点主机在 SillyTavern 密钥管理器中配置了多个 API Key 时，自动按轮询顺序切换并串行调度。遇到可重试错误（`401`、`402`、`403`、`408`、`429`、`5xx`、网络/轮换错误）时，会先试完当前 API 其余未试过的密钥，全部失败再切换下一个 API；`400`/`404` 等非密钥错误则直接切换下一个 API。手动切换激活密钥时自动重置游标。
- **统一公共接口**：提供 `/decision-*` 斜杠命令与 `window.Decision` JavaScript API，支持 `noul`（是/否概率）、`choice`（单选）与 `score`（有序量表评分）。
- **原生安全性**：无需安装 Server Plugin。API 密钥通过 SillyTavern 1.20.0 的 `providerRequests` 保存在服务端，对扩展不可见。
- **多语言界面**：内置英文与简体中文界面。

## 界面预览

![决策模型设置面板](docs/settings-zh.png)

## 环境要求

- **SillyTavern**：`>= 1.20.0`（需要 `providerRequests` v1 API）
- **决策 API 账户与密钥**：需要用户自行准备所选服务商或兼容端点的 API Key

## 安装方式

请通过 SillyTavern 内置的扩展管理器安装：

1. 打开 SillyTavern，进入 **扩展程序** 面板。
2. 点击 **安装扩展程序**。
3. 输入仓库地址：
   ```text
   https://github.com/lesser0/Extension-Decision
   ```
4. 确认安装并按提示刷新页面。

> 扩展数据可通过扩展管理面板中的「清理扩展数据」清除，清除后设置恢复为默认值。

## 快速开始

1. 打开 **扩展 → 决策模型**，展开 **连接配置**。
2. 点击 **添加 API**（或点击默认项的编辑按钮）打开连接配置叠层窗口。
3. 选择 **接口格式**（默认 `Gemini Decisions`），如需自定义，可填写可选的 **名称**、**API 端点** 与 **模型名称**。
4. 点击 **管理 API Key**，在 SillyTavern 密钥管理器中为当前端点主机保存一个或多个 API Key。
5. 点击 **测试连接** 验证当前配置（不会轮替到其他 API），然后点击 **保存**。
6. 若要替代原生世界书激活方式，保持 **为世界书启用** 勾选状态即可开始使用。

## 配置说明

### 连接配置（默认折叠）

按正则条目列表方式管理多个 API，支持添加、拖拽排序、启用/禁用、叠层弹窗编辑与删除。请求按列表从上到下的顺序尝试；旧版单 API 设置会自动迁移为列表首项。

每项 API 配置包含：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| 名称（可选） | 留空 | 在 API 列表中显示的名称 |
| 接口格式 | `Gemini Decisions` | 可选 `Gemini Decisions`、`Jev / System One`、`OpenAI Decisions` |
| API 端点（可选） | 随格式默认 | 仅接受 `http://` 或 `https://` 地址，且不允许在 URL 中内嵌凭据 |
| 鉴权方式 | 随格式自动匹配 | 可选 `x-goog-api-key` 或 `Authorization: Bearer` |
| API 密钥 | 未配置 | 通过 SillyTavern `providerRequests` 保存在服务端；多密钥自动轮询与重试 |
| 模型名称（可选） | 随格式默认 | 留空时使用所选接口格式的默认模型 |
| 最大上下文长度（可选） | 随格式默认 | 单次请求预算上限（含上下文与问题），范围 `1024–2000000` |
| 问题上下文保留量（可选） | 随格式默认 | 预留给问题定义的最大 token 空间，范围 `64–2000000` |
| 单批问题数上限（可选） | 随格式默认 | 单次请求最多包含的问题数量，范围 `1–10000` |

### 接口格式默认值

| 格式 | 默认端点 | 默认模型 | 鉴权方式 | 默认最大上下文 | 问题保留量 | 单批问题上限 |
| --- | --- | --- | --- | --- | --- | --- |
| Gemini Decisions | `https://generativelanguage.googleapis.com/v1beta/decisions` | `gemini-decision-2` | `x-goog-api-key` | `50000` | `10000` | `1000` |
| Jev / System One | `https://api.typesafe.ai/v1/systemone` | `jev-latest` | `Authorization: Bearer` | `64000`（单题上下文 `32000`） | `10000` | `1000` |
| OpenAI Decisions | `https://api.openai.com/v1/decisions` | `gpt-6-luna` | `Authorization: Bearer` | `128000` | `20000` | `400` |

### 世界书与评估设置

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| 为世界书启用 | 开启 | 控制是否拦截生成请求并对世界书进行语义筛选 |
| 激活阈值 | `0.5` | `noul` 概率达到该值（`0–1`）才判定为激活 |
| 置信度阈值（可选） | `0.2` | 若响应包含 `confidence`，低于该值则不激活；留空表示不过滤 |
| 扫描深度（可选） | 留空 | 覆盖 SillyTavern 全局与单条目扫描深度；留空时遵循世界书自身设置 |
| 最大递归深度（可选） | `2` | 遵循酒馆全局「递归扫描」开关；`0` 表示不限制，留空遵循全局递归设置。当全局「最大递归深度」过低时面板会显示警告 |
| 显示错误提示 | 开启 | 控制是否通过弹窗简要提示报错（测试连接始终显示结果） |
| 调试日志 | 关闭 | 开启后在浏览器控制台输出请求、响应、分桶与回退详情（不输出密钥明文），并显示警告和成功提示弹窗 |

## 实测状态

- **Gemini Decisions**、**Jev / System One**：已配合 SillyTavern 1.20.0+ 及内置 Vector Storage 完成实机测试。
- **OpenAI Decisions**：协议编码、响应归一化与预算切分已通过单元测试覆盖，尚未进行真实线上端点实测。
- **文本补全连接**：尚未单独进行实机测试。

## 与原生机制的兼容与回退

- **跳过场景**：静默生成、扩展禁用、端点无效或未配置 API Key 时，直接跳过语义扫描并交由原生流程处理。
- **干运行隔离**：并发干运行扫描不会打断正在进行的真实生成扫描，也不会污染定时效果。
- **单步模式**：当酒馆全局「最大递归深度」设为 `1` 时，自动进入单步模式，在条目加载阶段完成预激活与语义评估。
- **上下文超限处理**：单分片分桶会先一起评估，超长的多分片分桶则按从新到旧顺序串行分片评估，并在后续分片中移除已激活条目、无剩余候选时提前结束；若任意分片请求失败（如超 TPM/限流），扩展会报错并回退至原生激活（含被延迟的向量条目），不会泄漏部分激活结果。
- **请求失败原生回退**：任意请求失败或超时会立即 fail-fast 中止同批其余并发请求，并交由 SillyTavern 原生激活逻辑继续执行，包括关键词激活和向量化激活，同时显示带来源标注的错误提示。

## 斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/decision-wi-enabled [on\|off\|true\|false\|toggle]` | 读取或设置「为世界书启用」状态 |
| `/decision-threshold [0–1]` | 读取或设置激活阈值 |
| `/decision-confidence [0–1\|none\|clear\|null]` | 读取、设置或清除置信度阈值 |
| `/decision-scan-depth [0–1000\|none\|clear\|null]` | 读取、设置或清除扫描深度覆盖值 |
| `/decision-wi-max-recursion [0–100\|none\|clear\|null]` | 读取、设置或清除最大递归深度覆盖值（`0` = 不限制） |
| `/decision-decide [参数] <问题文本或 JSON>` | 执行一次决策评估（覆盖参数仅对本次调用生效，不修改已保存设置） |

### `/decision-decide` 常用参数

- `type`：纯文本问题的题型（`noul`、`choice`、`score`，默认 `noul`）。
- `criteria`：纯文本问题对应的 JSON 选项或评分等级（STscript 命名参数勿额外套单引号）。
- `input`：自定义上下文文本；省略时自动按默认规则组装当前聊天上下文。
- `threshold` / `confidence` / `scan_depth` / `max_recursion` / `max_context` / `question_reserve` / `max_questions`：单次调用覆盖参数。
- `return`：输出格式，支持 `object`（默认）、`bool`、`noul`、`choice`、`score`、`ids` 以及 STscript 通用对象返回格式。

示例：

```stscript
/decision-decide return=bool "当前对话是否正在讨论旅行计划？" | /echo
/decision-decide type=choice criteria={"calm":"平静","tense":"紧张","angry":"愤怒"} return=choice "当前场景氛围如何？" | /echo
/decision-decide max_context=4096 max_questions=2 ["是否涉及魔法?","是否涉及战斗?","是否涉及贸易?"] | /echo
```

## JavaScript API（`window.Decision`）

扩展启用后在全局暴露冻结对象 `window.Decision`：

- **常量**：`QUESTION_TYPES`、`API_FORMATS`、`AUTH_MODES`
- **方法**：
  - `getDecisionSettings()`：返回非敏感设置字段的副本（不含 API Key）。
  - `setDecisionSettings(patch)`：校验并持久化受支持的配置字段，并同步设置面板 UI。
  - `buildDefaultInput({ scanDepth })`：按当前聊天构造默认决策输入文本。
  - `decide(questions, options)`：支持单个字符串、问题对象、数组或键值映射，支持混合 `noul` / `choice` / `score` 与 `AbortSignal`。
  - `decideNoul(instructions, options)`：单个 `noul` 问题的便捷方法。
  - `decideChoice(instructions, choicesOrCriteria, options)`：单个 `choice` 问题的便捷方法。
  - `decideScore(instructions, levelsOrCriteria, options)`：单个 `score` 问题的便捷方法。

## 数据流向、费用与关联声明

- **发送时机**：在用户主动配置有效端点与 API Key 之前，扩展不会向任何外部服务发送数据；当「为世界书启用」关闭或触发静默生成时，也不会发送请求。
- **发送目的地**：仅发送至用户所选接口格式对应的默认端点（`generativelanguage.googleapis.com`、`api.typesafe.ai`、`api.openai.com`）或用户自行填写的自定义端点。无任何遥测、统计或隐藏上报。
- **发送内容**：
  - **测试连接**：仅发送固定最小探测文本（`Ping test.`）与一条连通性问题。
  - **世界书语义扫描**：发送当前上下文以及候选条目的标题、触发词提示、过滤条件提示与经宏/正则处理后的内容片段（最多 5000 字符）。
  - **`/decision-decide` / `window.Decision.decide*`**：发送调用方传入的 `input`（省略时为默认组装的聊天上下文）与问题内容。
- **密钥安全**：API Key 仅通过 SillyTavern 1.20.0 的 `providerRequests` 保存在服务端，对扩展不可见，不会写入 `extensionSettings`，也不会在前端日志或返回值中输出明文（多密钥报错仅附带非敏感 `keyId`）。
- **费用与关联声明**：调用上述第三方决策 API 需自行注册账户并承担对应费用。本扩展作者与 Google、Typesafe（Jev）、OpenAI 或任何其他第三方 API 服务商均无商业、隶属或推广关联。

## 错误处理与调试

- 所有公开调用入口（`window.Decision.*`、`/decision-*`、「测试连接」、世界书扫描）统一按最终执行结果弹出一次简要提示：`error`（失败）、`warning`（最终成功但过程中有错误）或 `success`（成功）。点击错误或警告弹窗可复制完整未截断的非敏感报错详情。
- 错误弹窗由 **显示错误提示**（或 **调试日志**）控制；警告与成功弹窗仅在开启 **调试日志** 时显示；「测试连接」始终显示结果。
- `createNotificationReporter` / `createErrorReporter` 对同一错误对象去重，避免嵌套调用链重复上报；HTTP 错误保留完整响应体，多密钥场景仅附加非敏感的 `keyId`。
- 世界书每轮评估的 `console.debug` 摘要日志同时列出具体激活条目（含标题与开头片段，过长时自动截断）。
- 开启 **调试日志** 后，可在浏览器控制台查看 `[Decision][Debug]` 前缀的调用参数、请求与响应体、分桶与回退详情。

## 单元测试

全部测试文件使用 Node.js 内置 `node:test` 运行器：

```bash
node --test tests/*.test.mjs
```

## 许可证

本扩展基于 **GNU Lesser General Public License v3.0（LGPL-3.0）** 发布，详见 [LICENSE](LICENSE) 与配套的 [COPYING](COPYING)（GPL-3.0）。
