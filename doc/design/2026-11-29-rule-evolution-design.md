# 规则可演进：规则集数据化 + 候选区 + 版本与回溯（设计）

日期：2026-11-29
状态：已与用户确认方向（规则集放**仓库**、提案审核走**单人**模式），待实现
目标版本：0.1.12（Phase 1 + 轻量候选区）

## 1. 意图

审阅人看「通过」名单时会提出两类要求：**某一类型不需要**、**要加一条新规则**。这类意见今天没有落点——规则是写死在 `lib/rules.js` 里的常量，改一条规则等于改代码、发版。

本设计把规则从代码里搬出来，变成**可版本化的数据**，并给审阅人的意见一个**候选区**：意见先进候选区，不直接改线上规则；审核通过后由人把变更落到仓库里的规则集，随版本发布生效。

## 2. 目标 / 非目标

### 目标
1. 规则集是**仓库里的一个 JSON 文件**，随插件发布、团队共享；每个跑批记录用的是哪个版本。
2. 判定口径**可回溯**：每本书保留状态变更历史，能算出人工否决率、每条规则的命中数。
3. 审阅人意见进**候选区**（带证据），审核通过后**导出补丁**由人落到仓库；候选区不直接改变线上判定。
4. **零行为变化**：规则集 v1 的内容与今天完全一致，渲染出的 system prompt 与现有 `AI_RULES` 逐字节相同（有测试守着）。
   - **唯一例外（已决定要做）**：白名单里 `青岛出版社、新世界出版社` 挤在同一个字符串里（沿袭自原工作流 `doc/extracted/预过滤.js:19`），用 `includes` 全等比较时这两家永远匹配不上 → 被「规则二-2」误杀。规则集 v1 把它们拆成两条，并在 `changes` 里显式记下这次修复。提示词不受影响（白名单不在提示词里）。

### 非目标（本轮不做）
- 不做双人审核 / 角色体系（数据结构留 `proposedBy`/`reviewedBy` 字段）。
- 不做规则灰度发布（只跑一版）。
- 不做在线规则编辑直接生效（仓库是唯一权威，插件只读）。
- 不改判定引擎（并发、重试、解析、输出契约都不动）。
- 不做本地规则覆盖文件（`rule-set.local.json`）——留到后续。

## 3. 关键设计

### 3.1 规则分三层，只有 B 层开放提案

| 层 | 内容 | 存放 | 提案 |
|---|---|---|---|
| A 确定性预过滤 | 页码/价格/影印/I 类白名单/关键词表 | 规则集 `params`/`whitelist`/`keywords` | 只允许「改参数」，由人改仓库 |
| B 语义规则 | 9 条分类号规则 + 24 条内容排除规则 | 规则集 `classRules`/`contentRules` | **审阅人意见的主要落点** |
| C 判定引擎 | 四步流程、输出契约、并发重试 | 代码（`lib/screening.js`） | 不开放 |

### 3.2 规则集文档

路径：`plugins/dsh-book-select/rules/rule-set.json`（在包内，随 tarball 发布，进仓库版本管理）

```jsonc
{
  "version": 1,
  "updatedAt": "2026-11-29T…",
  "author": "…",
  "changes": [],                      // 版本间的变更清单：{op:'add'|'edit'|'disable', ruleId, before, after}
  "params": { "minPages": 20, "maxPrice": 500, "reprintWords": ["影印"] },
  "whitelist": ["人民文学出版社", "…"],
  "keywords": ["心灵鸡汤", "…"],
  "classRules":  [ { "code": "A", "text": "有关马克思主义著作，…" } ],
  "contentRules": [ { "n": 1, "text": "连续出版物 - 期刊、杂志、…" } ]
}
```

`text` 存的是**提示词里的原文**（含标点），渲染时直接拼，保证与今天的 prompt 完全一致。

### 3.3 渲染与加载

- `lib/rules.js` 保留为**种子 + 解释器**：
  - `SEED_RULE_SET`（从现有常量构造，`text` 与 prompt 原文一致）
  - `prefilterBook(book, ruleSet)` / `prefilterBooks(books, ruleSet)` / `keywordHintOf(book, ruleSet)` / `countPrefilterHits(books, ruleSet)` —— 参数可注入，默认用种子。
- 新增 `lib/ruleset.js`：
  - `loadRuleSet()`：读包内 JSON；文件缺失或解析失败 → 回退种子并 `logger.warn`。
  - `renderPrompt(ruleSet)`：用固定的「一/二/五/六」段落 + 动态渲染的「三/四」拼出 system prompt。
  - `ruleSetSummary(ruleSet)`：版本、来源、时间、变更摘要、各段数量、**提示词字符数**（体积是成本信号）。
- **等价性守卫（测试）**：`renderPrompt(SEED_RULE_SET) === AI_RULES`（逐字节）。渲染方式若与原文有任何出入，测试立刻红。

### 3.4 版本与回溯

- Host 启动时加载一次规则集，缓存在模块级；提供 `reloadRules` 操作重读磁盘（人改完仓库 JSON 后点一下即可，不必重启）。
- `job` 与历史存档写 `rulesVersion` + `rulesSource`（`repo` | `seed`）。
- 每本书加 `statusHistory: [{ at, status, source, reason, rulesVersion }]`：
  - 自动判定（硬规则/模型）写一条；
  - 人工改判写一条，并保留 `autoStatus`/`autoReason`（模型原判与原理由不再被覆盖）。
- 统计（`ruleDigest` / `state`）：
  - `manualRejectionRate` = 人工砍掉的 ÷（模型通过 + 人工砍掉的）——衡量「通过」这一档的松紧。
  - `ruleHits`：硬规则 4 条 + **内容规则命中数**（解析理由里的「规则第X条」）+ 分类号命中（按 `分类号` 首字母）。
  - `manualProfile`：人工砍掉的书按出版社 / 分类号 的 Top N 分布——提案证据包的原料。

### 3.5 候选区（轻量版，单人审核）

- 提案存在**本地** `$DSH_HOME/book-select/proposals.json`（不进仓库；仓库只放已落地的规则）。
- 提案结构：`{ id, kind, text, evidence:{bookIds, titles}, profile, author, createdAt, status:'candidate|handled|dismissed', decision }`
  - `kind`：`exclude-type`（某类型不要）/ `loosen`（不该排除）/ `param`（改阈值）/ `priority`（出版社优先级）
- **证据必填**：至少一本书；没有证据的意见不进候选区。创建提案时自动算出这批书的共同点（出版社 Top、分类号 Top）。
- 审核动作：采纳 / 驳回 / 标记已处理。**采纳 = 导出补丁**，不直接改线上规则。
- 补丁格式：markdown，含诉求原文、证据书单、共同点统计、以及**建议的规则条目草稿**（位置：内容排除规则 / 分类号规则 / 参数），供人粘贴进 `rules/rule-set.json` 并提交。

### 3.6 界面

- **规则页**顶部：当前规则版本、来源（仓库 / 内置种子）、提示词体积、变更摘要。
- 每条规则右侧显示命中数（现在只有 4 条硬规则有）。
- **候选区**（规则页内一节）：候选列表（诉求、证据、共同点、时间）+「导出补丁」「标记已处理」。
- 批量改判面板加一个可选输入：「同时记为规则问题」（填了诉求就生成候选）。

> 修订（0.1.16）：原设计里的「**人工反馈**区（人工否决率 + 出版社/分类号 Top N 分布）」**已取消**——馆员判断它「不能用来做什么」，规则进化只走候选区这一条路。`statusHistory` / `autoStatus` / `autoReason` 的改判留痕仍然保留（写进历史存档，供事后查证），只是不再统计、也不再显示；「每条规则的命中数」也还没做。

## 4. 数据流

```
rules/rule-set.json ──loadRuleSet()──> ruleSet ──renderPrompt()──> system prompt
        │                                  │
        │                                  ├─> 硬规则解释器 prefilterBook(book, ruleSet)
        │                                  └─> 规则面板（版本/命中数/变更）
   人工改判 ──> statusHistory ──> 人工否决率 / 人工砍掉的分布
                              └──> 候选提案（带证据）──> 导出 markdown 补丁 ──> 人改仓库 JSON ──> 提交
```

## 5. 约束与已知边界

- 规则集在包内 → 改规则需要提交 + 重新安装/重新激活插件（开发模式是 link，改完重激活即可）。
- 提示词体积随规则条数线性增长（当前固定 ≈11.8k 输入 token/批）→ 规则面板显示体积；停用规则不进 prompt。
- 跨规则版本的通过率不可直接比较 → 统计按 `rulesVersion` 分组。
- 本轮没有本地覆盖文件，人工试验要靠改仓库 JSON。
- 没有捞回环节 → 排除侧的误伤不可见，本轮靠「规则命中数 + 人工否决率」间接观察，不做抽查入口（下一轮）。

## 6. 验收

1. `renderPrompt(SEED_RULE_SET)` 与现有 `AI_RULES` 逐字节相同；`loadRuleSet()` 读到的 JSON 渲染结果同样相同。
2. 同样的书单在规则集 v1 下判定结果与 0.1.11 一致（判定口径未变）。
3. 人工改判后：原判定状态与原理由仍可见（`autoStatus`/`autoReason`），`statusHistory` 有两条记录。
4. 人工否决率与出版社/分类号分布能算出来并显示。
5. 内容规则命中数在规则页每条旁边可见。
6. 批量改判填了「规则问题」诉求 → 候选区出现一条带证据的候选 → 导出的补丁 markdown 含诉求、证据、共同点与规则草稿。
