# Extension-Decision（决策模型）

[English](README.md) | 简体中文

[![License: LGPL-3.0](https://img.shields.io/github/license/lesser0/Extension-Decision)](LICENSE) [![Unit Tests](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml/badge.svg)](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml)

使用语义决策 API（`noul`、`choice`、`score`）驱动 SillyTavern 世界书激活的扩展，同时为 STscript 和其他扩展提供决策接口。它会根据当前聊天消息、角色卡字段、作者注释和可扫描扩展提示词的语境判断是否激活条目，而不依赖字面关键词、正则或向量匹配。

## 适用场景

- **关键词写得不好（漏触发或误触发）**：条目关键词只写了 `白鸦`，聊到“城北黑市那个情报贩子”时触发不了；或者“帝国货币体系”这条只填了 `金币`，买份干粮花两枚金币也会把整条拉进上下文。决策模型直接结合语境判断这条设定当下用不用得上。
- **常驻（蓝灯）条目太多，又懒得逐条补关键词**：不少大世界书把地点、势力、配角全开成蓝灯（常驻），每轮都在占上下文。把平时用不到的条目直接改成绿灯、关键词留空就行，决策模型会根据标题和内容在相关剧情出现时再激活。
- **用中文聊外文卡**：英文卡的世界书关键词是 `guild`、`bounty`、`inn`，你用中文聊“先去酒馆歇脚，明早接个悬赏委托”，原生关键词根本对不上。不用挨个翻译关键词，也能直接跨语言激活对应条目。
- **用自然语言写复杂触发条件（辅助写卡）**：有些条件不好写成关键词或正则，可以在关键词里用 `~...~`（或 `～...～`）直接写条件，原有的普通关键词照常留着给没装扩展的人兜底。例如保留 `撒谎, 隐瞒`，再加一条 `~当 {{user}} 在敷衍、隐瞒或刻意转移话题时激活~`。
- **带变量的动态条件**：关键词里的宏支持无副作用求值，可以把聊天变量直接写进条件，比如 `~当前好感度为 {{getvar::affection}}，仅当好感度 >= 60 且两人独处时激活~`，扫描过程不会误改变量。
- **按场景按需加载规则或文风条目**：战斗规则、特定文风或格式要求不必一直塞在常驻提示词里。改成绿灯并写上 `~进入打斗或追逐场景时激活~`，日常对话时不占上下文，需要时再注入。
- **在 STscript 或其他扩展里做语义判断**：通过 `/decision-decide` 或 `window.Decision` 可以直接做是/否（`noul`）、单选（`choice`）或评分（`score`）判断，比如在快速回复里按场景氛围切 BGM，或根据对话结果给交涉打分来更新变量，不用多调一次主模型。

## 特性

- **标记关键词覆盖（`~...~` / `～...～`）**：用单波浪号包裹仅供决策模型使用的条件（忽略 `~~...~~`）。存在此类标记时，仅将去除标记后的文本发送给决策 API；若主关键词含标记，未标记的可选过滤词会一并跳过。原始关键词保持不变，用于原生回退。
- **兼容原生世界书机制**：保留常驻/禁用、触发类型与角色过滤、`@@activate` / `@@dont_activate`、定时效果（`delay` / `sticky` / `cooldown`）、选择性逻辑提示、递归与延迟递归（全局「最大递归深度」设为 `1` 时使用单步模式）、包含组、概率、预算控制及干运行隔离。
- **无副作用宏求值**：兼容实验性与旧版宏引擎，自动中和状态修改类宏（`setvar`、`addvar`、`incvar` 等），避免修改聊天变量。
- **上下文分片与原生回退**：按 token 与问题数上限自动拆批；超长上下文按从新到旧的顺序分片扫描，已激活条目在后续分片中跳过。静默生成或未配置时自动跳过；请求失败时中止其余并发请求，恢复原始关键词与被延迟的向量化条目，交回原生流程处理。
- **多 API 轮替与多密钥轮询**：按优先级配置多个 API，同一主机可配多个密钥。遇到可重试错误（限流、鉴权、服务端或网络错误）时先尝试当前 API 其余未试密钥，再将未完成项按目标上限重新打包交给下一个启用 API。
- **公开接口**：提供 `/decision-*` 斜杠命令与 `window.Decision`，支持 `noul`、`choice`、`score`。
- **原生安全性**：API 密钥通过 SillyTavern 1.20.0 的 `providerRequests` 保存在服务端，对扩展不可见。且无需安装 Server Plugin。

## 界面预览

![决策模型设置面板](docs/settings-zh.png)

## 环境要求

- **SillyTavern**：`>= 1.20.0`（需要 `providerRequests` v1 API）
- **决策 API 账户与密钥**：需自行准备所选服务商或兼容端点的 API Key

## 安装方式

请通过 SillyTavern 内置的扩展管理器安装：

1. 打开 SillyTavern，进入 **扩展程序** 面板。
2. 点击 **安装扩展程序**。
3. 输入仓库地址：
   ```text
   https://github.com/lesser0/Extension-Decision
   ```
4. 确认安装并按提示刷新页面。

> 可在扩展管理面板使用「清理扩展数据」清除配置，所有设置将恢复为默认值。

## 快速开始

1. 打开 **扩展 → 决策模型**，展开 **连接配置**。
2. 点击 **添加 API**（或编辑默认项）打开连接配置弹窗。
3. 选择 **接口格式**（默认 `Gemini Decisions`），按需填写 **名称**、**API 端点** 与 **模型名称**。
4. 点击 **管理 API Key**，在 SillyTavern 密钥管理器中为当前主机保存一个或多个密钥。
5. 点击 **测试连接** 检查当前项（不会轮替到其他 API），然后点击 **保存**。
6. 保持 **为世界书启用** 勾选即可。

## 配置说明

### 连接配置（默认折叠）

- **API 列表**：支持添加、拖拽排序、启用/禁用、弹窗编辑和删除。请求按从上到下的顺序尝试；旧版单 API 设置自动迁移为列表首项。
- **API 端点（可选）**：仅接受 `http://` 或 `https://` 地址，不允许内嵌凭据。**鉴权方式**随格式自动匹配；**API 密钥**通过 `providerRequests` 保存在服务端。
- **预算覆盖（可选）**：可调整 **最大上下文长度**（`1024–2000000`）、**问题上下文保留量**（`64–2000000`）和 **单批问题数上限**（`1–10000`）；留空使用下表默认值。

### 接口格式默认值

| 格式 | 默认端点 | 默认模型 | 鉴权方式 | 默认最大上下文 | 问题保留量 | 单批问题上限 |
| --- | --- | --- | --- | --- | --- | --- |
| Gemini Decisions | `https://generativelanguage.googleapis.com/v1beta/decisions` | `gemini-decision-2` | `x-goog-api-key` | `50000` | `10000` | `1000` |
| Jev / System One | `https://api.typesafe.ai/v1/systemone` | `jev-latest` | `Authorization: Bearer` | `64000`（单题上下文 `32000`） | `10000` | `1000` |
| OpenAI Decisions | `https://api.openai.com/v1/decisions` | `gpt-6-luna` | `Authorization: Bearer` | `128000` | `20000` | `400` |

### 世界书与评估设置

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| 为世界书启用 | 开启 | 拦截生成请求并对世界书进行语义筛选 |
| 激活阈值 | `0.5` | `noul` 概率达到该值（`0–1`）才判定为激活 |
| 置信度阈值（可选） | `0.2` | 若响应包含 `confidence`，低于该值则不激活；留空表示不过滤 |
| 扫描深度（可选） | 留空 | 覆盖全局与单条目扫描深度；留空时遵循世界书自身设置 |
| 最大递归深度（可选） | `2` | 遵循全局「递归扫描」开关；`0` = 不限制，留空遵循全局递归设置。全局「最大递归深度」过低时显示警告 |
| 显示错误提示 | 开启 | 失败时弹出一次简要错误提示；点击错误或警告弹窗可复制完整的非敏感详情（「测试连接」始终提示） |
| 调试日志 | 关闭 | 在控制台输出 `[Decision][Debug]` 请求/响应、分桶、回退及每轮激活条目（标题与开头片段，不含密钥明文），并启用警告/成功弹窗 |

## 实测状态

- **Gemini Decisions**、**Jev / System One**：已配合 SillyTavern 1.20.0+ 及内置 Vector Storage 完成实机测试。
- **OpenAI Decisions**：协议编码、响应归一化与预算切分已通过单元测试覆盖，尚未进行真实线上端点实测。
- **文本补全连接**：尚未单独进行实机测试。

## 斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/decision-wi-enabled [on\|off\|true\|false\|toggle]` | 读取或设置「为世界书启用」状态 |
| `/decision-threshold [0–1]` | 读取或设置激活阈值 |
| `/decision-confidence [0–1\|none\|clear\|null]` | 读取、设置或清除置信度阈值 |
| `/decision-scan-depth [0–1000\|none\|clear\|null]` | 读取、设置或清除扫描深度覆盖值 |
| `/decision-wi-max-recursion [0–100\|none\|clear\|null]` | 读取、设置或清除最大递归深度覆盖值（`0` = 不限制） |
| `/decision-decide [参数] <问题文本或 JSON>` | 执行一次决策评估（不修改已保存设置） |

### `/decision-decide` 常用参数

- `type`：纯文本问题的题型（`noul`、`choice`、`score`，默认 `noul`）。
- `criteria`：纯文本问题对应的 JSON 选项或评分等级（STscript 命名参数勿额外套单引号）。
- `input`：自定义上下文文本；省略时按默认规则组装当前聊天上下文。
- `threshold` / `confidence` / `scan_depth` / `max_recursion` / `max_context` / `question_reserve` / `max_questions`：单次调用覆盖参数。
- `return`：输出格式（`object` 默认、`bool`、`noul`、`choice`、`score`、`ids` 及 STscript 通用对象返回格式）。

```stscript
/decision-decide return=bool "当前对话是否正在讨论旅行计划？" | /echo
/decision-decide type=choice criteria={"calm":"平静","tense":"紧张","angry":"愤怒"} return=choice "当前场景氛围如何？" | /echo
/decision-decide max_context=4096 max_questions=2 ["是否涉及魔法?","是否涉及战斗?","是否涉及贸易?"] | /echo
```

## JavaScript API（`window.Decision`）

扩展启用后在全局暴露冻结对象 `window.Decision`：

- **常量**：`QUESTION_TYPES`、`API_FORMATS`、`AUTH_MODES`
- **方法**：
  - `getDecisionSettings()`：返回非敏感设置字段副本。
  - `setDecisionSettings(patch)`：校验并持久化受支持的配置字段，并同步面板 UI。
  - `buildDefaultInput({ scanDepth })`：按当前聊天构造默认决策输入文本。
  - `decide(questions, options)`：支持单个字符串、问题对象、数组或键值映射，支持混合 `noul` / `choice` / `score` 与 `AbortSignal`。
  - `decideNoul(instructions, options)` / `decideChoice(instructions, choicesOrCriteria, options)` / `decideScore(instructions, levelsOrCriteria, options)`：单题便捷方法。

## 数据流向、费用与关联声明

- **发送时机**：在用户配置有效端点与 API Key 之前不会向任何外部服务发送数据；「为世界书启用」关闭或触发静默生成时也不会发送请求。
- **发送目的地**：仅发送至所选接口格式的默认端点（`generativelanguage.googleapis.com`、`api.typesafe.ai`、`api.openai.com`）或用户自行填写的自定义端点。无任何遥测、统计或隐藏上报。
- **发送内容**：
  - **测试连接**：仅发送固定探测文本（`Ping test.`）与一条连通性问题。
  - **世界书语义扫描**：发送当前组装的上下文，以及候选条目的标题、触发词提示、过滤条件提示和经宏/正则处理后的内容片段（最多 5000 字符）。
  - **`/decision-decide` / `window.Decision.decide*`**：发送调用方传入的 `input`（省略时为默认组装的聊天上下文）与问题内容。
- **密钥安全**：API Key 通过 SillyTavern 1.20.0+ 的 `providerRequests` 保存在服务端，不会写入 `extensionSettings`，也不会在日志或返回值中输出明文。
- **费用与关联声明**：调用第三方决策 API 需自行注册账户并承担对应费用。本扩展作者与 Google、Typesafe（Jev）、OpenAI 或任何其他第三方 API 服务商均无商业、隶属或推广关联。

## 单元测试

使用 Node.js 内置 `node:test` 运行器，无外部依赖：

```bash
node --test tests/*.test.mjs
```

## 许可证

本扩展基于 **GNU Lesser General Public License v3.0（LGPL-3.0）** 发布，详见 [LICENSE](LICENSE) 与配套的 [COPYING](COPYING)（GPL-3.0）。
