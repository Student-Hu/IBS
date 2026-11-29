# 规则可演进：规则集数据化 + 候选区（实现计划）

日期：2026-11-29
设计：`doc/design/2026-11-29-rule-evolution-design.md`
目标版本：0.1.12

## Goal

把 `lib/rules.js` 里的规则常量搬成**仓库内的规则集 JSON**，让每次跑批都带规则版本号；给每本书加状态变更历史，从而能算人工否决率与每条规则的命中数；给审阅人的意见一个**候选区**（带证据、单人审核、导出补丁），候选不直接改线上规则。

## Architecture

- `lib/rules.js` → 种子 + 解释器（函数接受可选 ruleSet 参数，默认种子）。
- `lib/ruleset.js`（新）→ 加载/校验/渲染/摘要。
- `rules/rule-set.json`（新，仓库内）→ 权威规则集 v1。
- `lib/parse.js` → 导入时用当前 ruleSet 跑预过滤。
- `lib/screening.js` → system prompt 用 `renderPrompt(ruleSet)`。
- `index.js` → 注入 ruleSet（`apply(ctx)` 加载一次，提供 reload）；`statusHistory`；否决率与命中统计；提案 CRUD + 补丁导出。
- `client.js` → 规则页：版本条 + 每条命中数 + 人工反馈区 + 候选区；批量改判面板加「记为规则问题」。

## Tech Stack

Node ESM（Host 侧）+ 手写 `h()` 的 React（浏览器侧）+ Node 内置 `node:test`。
零第三方依赖。

## Spec

**规则集 JSON**（`rules/rule-set.json`）：`version/updatedAt/author/changes[]/params{minPages,maxPrice,reprintWords}/whitelist[]/keywords[]/classRules[{code,text}]/contentRules[{n,text}]`。`text` 为提示词原文。

**渲染**：`renderPrompt(ruleSet)` = 固定段落（一/二/五/六）+ 渲染段落（三：`${code}类：${text}`；四：`${n}. ${text}`）。

**等价性**：`renderPrompt(SEED_RULE_SET) === AI_RULES`（逐字节）。

**Host 注入**：`apply(ctx)` 里 `const ruleSetRef = { current: loadRuleSet() }`；所有用到规则的地方（parse / screening / digest）都从它取；`reloadRules` 操作重读磁盘。

**statusHistory**：`book.statusHistory = [{ at, status, source, reason, rulesVersion }]`。自动判定追加一条；人工改判追加一条并写 `autoStatus`/`autoReason`（保留模型原判）。

**统计**：
- `manualRejectionRate` = manualRejected / (autoPassed + manualRejected)
- `ruleHits` = `{ prefilter: {pages,price,reprint,literature,keyword}, content: {n: count}, class: {code: count} }`
- `manualProfile` = `{ publisher: [{name,count}], cls: [{name,count}] }` Top 10

**提案**：`$DSH_HOME/book-select/proposals.json`，字段 `{id,kind,text,evidence{bookIds,titles},profile,author,createdAt,status,decision}`；操作 `createProposal/listProposals/exportProposals/dismissProposal`；补丁导出为 markdown 文本。

## Global Constraints

- 零第三方依赖；测试用 Node 内置 `node:test`。
- 测试命令必须是 `node --test`（带 `test/` 参数在 Node 24.12.0 报 MODULE_NOT_FOUND）。
- `test/` 目录**不进 package.json 的 files 白名单**；`rules/rule-set.json` **必须进**。
- 绝不用 PowerShell 读写仓库里的 UTF-8 源码；改 JSON 用 edit/write 工具或 node 脚本文件。
- 改 client.js 后必须 `plugin_manager set_plugin(include:book-select,false)` → `true` 才生效。
- 打包必须在包目录跑 `npm pack --pack-destination ..\..\dist`；仓库根跑会 exit 1。
- 文字色不得用 `color-mix(..., transparent)` 混色（对比度）。
- 中英词典 key 一一对应（`test/client-dictionary.test.js` 校验）。
- 规则集改动不得改变判定口径：prompt 渲染必须与旧 `AI_RULES` 逐字节相同。

## Review Focus

- prompt 渲染等价（最容易出错的地方：标点、全半角、条号）。
- 规则集缺失/损坏时的回退路径不能把插件搞崩。
- 人工改判不能丢模型原判（原问题：0.1.x 之前会覆盖 reason）。
- 统计口径要写清楚分母。
- 提案必须有证据才能创建。

---

## Task 1 — 规则集文件与渲染器

- [ ] 写 `backup/gen-rule-set.mjs`：从 `lib/rules.js` 的 `AI_RULES` 解析出三/四节的原文，生成 `rules/rule-set.json`（含 version 1、params、whitelist、keywords）。
- [ ] 写 `lib/ruleset.js`：`loadRuleSet()`（读 JSON，失败回退种子 + warn）、`renderPrompt(ruleSet)`、`ruleSetSummary(ruleSet)`。
- [ ] 改 `lib/rules.js`：导出 `SEED_RULE_SET`；`prefilterBook/Books/keywordHintOf/countPrefilterHits` 接受可选 ruleSet 参数。
- [ ] 测试 `test/rule-set.test.js`：`renderPrompt(SEED_RULE_SET) === AI_RULES`；`renderPrompt(loadRuleSet()) === AI_RULES`；JSON 字段完整（条数 9/24、白名单 16 行含合并项、关键词 62）。
- [ ] `node --test` 全绿；`node --check` 两个文件。

## Task 2 — 规则集接到判定链路

- [ ] `lib/screening.js`：`system: renderPrompt(ruleSet)`（ruleSet 由调用方传入，默认种子）；`designBrief` 文案改为提到规则集文件。
- [ ] `lib/parse.js`：`prefilterBooks(books, ruleSet)`。
- [ ] `index.js`：`apply(ctx)` 加载 ruleSet 并缓存；`run`/`import` 传进去；新增 `reloadRules` 操作。
- [ ] 测试：导入时用注入的假 ruleSet（改 maxPrice）→ 命中价格规则的书数变化。

## Task 3 — 版本标记 + statusHistory + 统计

- [ ] `index.js`：`job` 与存档写 `rulesVersion`/`rulesSource`。
- [ ] `index.js`：每本书 `statusHistory`；自动判定追加；人工改判追加并写 `autoStatus`/`autoReason`（原理由不再被覆盖）。
- [ ] `index.js`：`countRuleHits(items)`（硬规则 + 内容规则「规则第X条」+ 分类号）；`manualStats(items)`（否决率 + 出版社/分类号 Top）。
- [ ] `summaryOf` 与 `ruleDigest` 带上新数据。
- [ ] 测试：改判后 autoStatus/autoReason/statusHistory 正确；否决率分母正确；命中计数正确。

## Task 4 — 候选区（Host）

- [ ] `index.js`：提案存储 `$DSH_HOME/book-select/proposals.json`；操作 `createProposal/listProposals/exportProposals/dismissProposal`。
- [ ] 提案必须带证据（无 bookIds → 400）；自动算出版社/分类号 Top 作为 profile。
- [ ] 补丁导出：markdown（诉求、证据、共同点、规则草稿模板）。
- [ ] 测试：创建/列表/导出/标记已处理；无证据被拒；补丁文本含关键片段。

## Task 5 — 界面

- [ ] `client.js` 规则页：顶部版本条（版本、来源、提示词体积、变更摘要）；每条规则旁命中数（内容规则也要）。
- [ ] 人工反馈区：否决率 + 出版社/分类分布。
- [ ] 候选区：列表 + 导出补丁 + 标记已处理。
- [ ] 批量改判面板：可选「记为规则问题」输入。
- [ ] 词典 zh/en 新增 key（一一对应）。
- [ ] 测试：客户端源码断言 + 词典一致性。

## Task 6 — 重新激活 / 实机 / 打包 / 发布

- [ ] `set_plugin(include:book-select,false)` → `true`；实机：载入示例 → 判定 → 批量改判（带规则问题）→ 候选区出现 → 导出补丁 → 规则页显示版本与命中数。
- [ ] 版本升 0.1.12；README 补「规则集与候选区」章节；`files` 白名单加 `rules/rule-set.json`。
- [ ] `npm pack` + 源码 zip + `backup/verify-012.mjs` 逐字节校验（含新文件）；更新 `dist/INSTALL.md`。
- [ ] `git commit/push` + v0.1.12 Release + `present` 产物。
