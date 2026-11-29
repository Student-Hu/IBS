# 本地规则集与「模型出方案、人确认、落盘」实现计划（0.1.19）

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让模型把「已采纳的提案 + 证据书」翻译成受约束的规则改动方案，人确认差异后由插件直接写进本地规则集（`$DSH_HOME/book-select/local-rules.json`），下一批判定立即用上新规则，随时可回滚。

**Architecture:** 插件目录里的 `rules/rule-set.json` 降级为**只读基线**；新增**本地层**与基线同构的规则集文件，生效规则集 = 本地（存在且可解析）否则基线。新增 `lib/ruleplan.js`（纯函数：校验 / 应用 / 生成人类可读差异）、`lib/ruleanalysis.js`（模型调用 + 严格 JSON 解析）、`lib/localrules.js`（本地文件读写、备份、回滚、摘要），Host 侧新增五个 operations，浏览器侧在规则说明页新增「本地规则集」卡与提案方案预览区。写盘类操作**不进 agent 工具**，只在界面由人触发。

**Tech Stack:** Node 24 ESM（Host 侧）、浏览器手写 `h()` 无 JSX（客户端侧）、Node 内置 `node:test`、零第三方运行时依赖。

**Spec:** `doc/design/2026-11-29-local-rule-evolution-design.md`（设计已获用户批准）

## Global Constraints

- 零第三方运行时依赖；测试用 Node 内置 `node:test`；**测试命令必须是 `node --test`（不能带 `test/` 参数，Node 24.12.0 会报 MODULE_NOT_FOUND）**。
- `test/` 目录**不进** `package.json` 的 `files` 白名单；新增的 `lib/*.js` **必须进**（漏了会装上即崩）。
- 绝不用 PowerShell 读写仓库里的 UTF-8 源码（用 read/write/edit 工具或 node 脚本）；PowerShell 里 `node -e` 内联脚本易被引号转义搞坏 → 写 `.mjs` 文件并传参。
- 每轮用 edit 工具改过包内文件后，检查并删除遗留的 `.tmpdir` 临时目录（会污染打包校验，报 MISSING）。
- 文字色不得用 `color-mix(..., transparent)` 混色（0.1.10 的教训）；只用 14 个真实主题 token，其余在 `.bsx-root` 内 color-mix 派生。
- 浏览器与宿主的方法名必须一致（`test/client-host-contract.test.js` 会自动检查两侧差集）。
- 写盘类操作（应用方案 / 回滚 / 重建）**不进 agent 工具**，只在浏览器界面由人触发。
- 改 `client.js` 后必须 `plugin_manager set_plugin(include:book-select, false)` → `true` 才会重新下发字节；用户浏览器需 Ctrl+Shift+R。
- 打包必须在**包目录**内跑 `npm pack --pack-destination ..\..\dist`（在仓库根跑会 exit 1）；源码 zip 用 `Copy-Item` 整包（不含 `test/`）到 `%TEMP%\bs-z-019\dsh-book-select` 后 `tar.exe -a -cf dist\<ver>-source.zip -C <stage> dsh-book-select`。
- 版本 0.1.18 → **0.1.19**；zh/en 词典 key 一一对应。
- 本次不做：删除既有规则、改关键词表、自动重判、自动提交 git、规则中心/多用户共享。

## Review Focus

1. 模型返回的 operations 里混入不允许的类型或参数 → 必须逐条拒绝并说明原因，**且一条都不写盘**（不得部分落盘）。
2. 本地规则集文件被手工改坏（JSON 坏、字段缺）→ 插件必须回退基线照常工作，不能让整个规则页报错。
3. 写盘失败（磁盘只读、目录不可写）→ 旧文件不得被破坏，界面要有明确错误文案。
4. 落盘后**下一次**判定必须用上新规则（缓存失效），落盘前判定口径不得改变。
5. 提案被撤回或删除后，其方案预览必须随之消失，不能残留可应用的旧方案。

---

### Task 1: `lib/ruleplan.js` —— 改动的校验、应用与差异描述（纯函数）

**Files:**
- Create: `plugins/dsh-book-select/lib/ruleplan.js`
- Test: `plugins/dsh-book-select/test/rule-plan.test.js`

**Interfaces:**
- Consumes: 无（纯函数，不依赖宿主）
- Produces:
  - `export const ALLOWED_OPS = ['addContentRule', 'setParam', 'addWhitelist', 'editClassRule']`
  - `export function validateOperation(op, ruleSet) -> { ok: true, op: object } | { ok: false, reason: string }`
  - `export function applyOperations(ruleSet, operations) -> { ruleSet: object, applied: object[], rejected: { op: object, reason: string }[] }`（不修改入参）
  - `export function describeOperations(ruleSet, operations) -> { applied: { label: string, before: string, after: string }[], rejected: { reason: string }[] }`（中文文案，供界面直接显示）

- [ ] **Step 1: 写失败的测试**

`test/rule-plan.test.js`（node:test + node:assert/strict），用一个最小规则集：

```js
const RULE_SET = {
  version: 1, baseVersion: 1, updatedAt: '', author: '', note: '', changes: [],
  params: { minPages: 20, maxPrice: 500, reprintWords: ['影印'] },
  whitelist: ['人民文学出版社'],
  keywords: ['风水'],
  classRules: [{ code: 'I', text: '只保留白名单出版社的文学作品' }],
  contentRules: [{ n: 1, text: '所有年鉴、地方志' }, { n: 2, text: '论文集' }],
}
```

用例（名称即断言要点）：
1. `adds a content rule with the next number`：`applyOperations(RULE_SET, [{ op: 'addContentRule', text: '数字治理类图书', reason: 'x' }])` → `applied.length === 1`，新规则 `n === 3`，`text === '数字治理类图书'`。
2. `rejects an unknown operation`：`{ op: 'removeContentRule', n: 1 }` → `rejected[0].reason` 含「不支持的改动类型」。
3. `rejects a parameter outside the allowed names`：`{ op: 'setParam', name: 'minWords', value: 3 }` → reason 含「参数名」。
4. `rejects a negative price`：`{ op: 'setParam', name: 'maxPrice', value: -1 }` → reason 含「不能为负」。
5. `rejects a whitelist name that is already listed`：`{ op: 'addWhitelist', name: '人民文学出版社' }` → reason 含「已经在白名单」。
6. `rejects a class rule code that does not exist`：`{ op: 'editClassRule', code: 'Z', text: 'x' }` → reason 含「不存在」。
7. `rejects a class rule text that is identical`：`{ op: 'editClassRule', code: 'I', text: '只保留白名单出版社的文学作品' }` → reason 含「与现有措辞相同」。
8. `leaves the input rule set untouched`：`applyOperations` 之后 `RULE_SET.contentRules.length === 2`。
9. `describes the change in words`：`describeOperations(RULE_SET, [{ op: 'setParam', name: 'maxPrice', value: 300 }])` → `applied[0].label` 含「价格上限」，`before` 含 '500'，`after` 含 '300'。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/dsh-book-select && node --test`
Expected: FAIL，报 `Cannot find module .../lib/ruleplan.js`（或断言失败，取决于是否已有同名文件）。

- [ ] **Step 3: 实现 `plugins/dsh-book-select/lib/ruleplan.js`**

- 导出 `ALLOWED_OPS`。
- `validateOperation(op, ruleSet)`：
  - `op` 不是对象或 `op.op` 不在 `ALLOWED_OPS` → `{ ok:false, reason: \`不支持的改动类型：${op?.op ?? '未知'}\` }`。
  - `addContentRule`：`text` 必须是去空后 1–200 字的字符串，否则 reason「新增排除规则需要 1–200 字的规则文本」；`reason` 字段可选。
  - `setParam`：`name` ∈ `['minPages','maxPrice','reprintWords']`，否则 reason「参数名只能是页数下限、价格上限或影印词」；`minPages`/`maxPrice` 必须是有限数且 ≥0，否则 reason「页数下限与价格上限不能为负」；`reprintWords` 必须是非空字符串数组，否则 reason「影印词必须是非空的字符串数组」。
  - `addWhitelist`：`name` 去空后 1–40 字，否则 reason「出版社名称不能为空」；若已在 `ruleSet.whitelist` → reason「这家出版社已经在白名单里」。
  - `editClassRule`：`code` 必须存在于 `ruleSet.classRules` → reason「分类号规则 ${code} 不存在」；`text` 1–200 字 → reason「分类号规则需要 1–200 字的新措辞」；与原 `text` 相同 → reason「与现有措辞相同，没有改动」。
- `applyOperations(ruleSet, operations)`：浅拷贝 `ruleSet` 及其 `params`/`whitelist`/`classRules`/`contentRules`（数组用 `[...]`），逐条 `validateOperation`；合法则就地作用到副本并把 `{ op, before, after, label }` 记进 `applied`，非法则记进 `rejected`（`{ op, reason }`）。`addContentRule` 的 `n` 取 `Math.max(...contentRules.map(r=>r.n), 0) + 1`。
- `describeOperations(ruleSet, operations)`：复用 `validateOperation` 与一份 from/to 计算，返回中文 `label`（如「新增内容排除规则」「价格上限」「影印词」「白名单」「分类号规则 I」）与 `before`/`after` 字符串（阈值用数字，规则用文本）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/dsh-book-select && node --test`
Expected: PASS（9 个新用例全绿，总数 = 现有 115 + 9 = 124）。

- [ ] **Step 5: 提交**

```bash
git add plugins/dsh-book-select/lib/ruleplan.js plugins/dsh-book-select/test/rule-plan.test.js
git commit -m "feat: 规则改动的校验、应用与差异描述（纯函数）"
```

---

### Task 2: `lib/localrules.js` + `lib/ruleanalysis.js` —— 本地规则集读写与模型分析

**Files:**
- Create: `plugins/dsh-book-select/lib/localrules.js`
- Create: `plugins/dsh-book-select/lib/ruleanalysis.js`
- Modify: `plugins/dsh-book-select/lib/ruleset.js`（缓存收敛到一处 + 生效规则集入口）
- Test: `plugins/dsh-book-select/test/local-rules.test.js`
- Test: `plugins/dsh-book-select/test/rule-analysis.test.js`

**Interfaces:**
- Consumes: Task 1 的 `validateOperation`；`lib/ruleset.js` 的 `parseRuleSet` / `loadRuleSet` / `renderPrompt`。
- Produces:
  - `lib/ruleset.js` 新增：`export function activeRuleSet(logger) -> object`（读本地，本地不可用则读基线；带缓存）、`export function baseRuleSet(logger) -> object`（只读基线）、`export function invalidateRuleSet() -> void`（清缓存）。
  - `lib/localrules.js`：
    - `export function localRulesPath() -> string`（`$DSH_HOME/book-select/local-rules.json`，**调用时**读 env，不在模块加载时固化）
    - `export function backupRulesPath() -> string`
    - `export function readLocalRules(logger) -> object | null`（不存在或解析失败 → null，坏文件 warn 一次）
    - `export function writeLocalRules(ruleSet, logger) -> { path, backupPath | null }`（先备份旧文件再写；写失败抛错且不破坏旧文件）
    - `export function rollbackLocalRules(logger) -> boolean`（有备份才恢复，返回是否恢复）
    - `export function hasLocalBackup() -> boolean`
    - `export function localRulesSummary(active, base) -> { source, version, baseVersion, baseVersionCurrent, path, exists, hasBackup, updatedAt, author, changesCount, contentRules, classRules, whitelist, params }`（`source` ∈ 'local'/'file'/'seed'）
  - `lib/ruleanalysis.js`：
    - `export function buildPlanPrompt(ruleSet, proposals) -> { system: string, user: string }`（纯函数，可测）
    - `export async function analyzeProposals(ctx, { proposals, ruleSet, signal }) -> { analysis: string, operations: object[], rejected: { op, reason }[] }`
    - `export function parsePlanJson(text) -> object`（去掉 ```` ``` ```` 围栏；取第一个 `{` 到最后一个 `}`；JSON.parse 失败抛「模型没有给出可解析的规则改动方案」）

- [ ] **Step 1: 写失败的测试（本地规则集）**

`test/local-rules.test.js`：用 `process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bs-local-'))` 指向临时目录（**必须在 import 被求值前设置**，因此对 `lib/localrules.js` 用动态 `import()`）。

用例：
1. `no local file means the base rules are used`：`activeRuleSet(logger)` 的 `source` 为 'file' 或 'seed'（不得为 'local'）。
2. `writing the local rules creates the file and reports the path`：`writeLocalRules({...})` 后 `readLocalRules()` 非空、`localRulesPath()` 文件存在。
3. `writing the local rules backs up the previous version`：写两次 → `hasLocalBackup()` 为 true，且备份内容等于第一次写入的版本号。
4. `rollback restores the previous version`：写 v1 → 写 v2 → `rollbackLocalRules()` → `readLocalRules().version === 1`。
5. `a broken local file falls back to the base rules`：写入 `{ not json` → `readLocalRules()` 返回 null，`activeRuleSet(logger).source` 不是 'local'。
6. `the summary reports the base version and whether it is current`：`localRulesSummary(active, base)` 的 `baseVersionCurrent` 在基线版本等于 `baseVersion` 时为 true。
7. `invalidating the cache reloads the file`：写本地 → `invalidateRuleSet()` → `activeRuleSet(logger).source === 'local'`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/dsh-book-select && node --test`
Expected: FAIL（找不到 `lib/localrules.js` / `activeRuleSet`）。

- [ ] **Step 3: 实现 `lib/localrules.js` 与 `lib/ruleset.js` 的缓存收敛**

`lib/ruleset.js`：
- 保留 `RULE_SET_PATH`、`parseRuleSet`、`loadRuleSet`、`renderPrompt`、`ruleSetSummary` 原样。
- 新增模块级 `let cached = null` 与
  ```js
  export function activeRuleSet(logger) {
    if (cached === null) cached = loadLocalOrBase(logger)
    return cached
  }
  export function baseRuleSet(logger) { return loadRuleSet(logger) }
  export function invalidateRuleSet() { cached = null }
  ```
  其中 `loadLocalOrBase` 由 `lib/localrules.js` 提供（见下），注意 `lib/localrules.js` 不得再 import `ruleset.js` 的 `activeRuleSet`（避免循环依赖）：把 `loadLocalOrBase` 实现放在 `lib/localrules.js`，`lib/ruleset.js` 只 import 它 → 反向依赖会成环。**改为：`lib/localrules.js` 依赖 `lib/ruleset.js` 的 `parseRuleSet`/`loadRuleSet`，`lib/ruleset.js` 不依赖 `lib/localrules.js`；缓存与 `activeRuleSet` 一律放在 `lib/localrules.js`**：
  - `lib/localrules.js` 导出 `activeRuleSet(logger)`、`baseRuleSet(logger)`、`invalidateRuleSet()`、`localRulesPath()`、`backupRulesPath()`、`readLocalRules(logger)`、`writeLocalRules(ruleSet, logger)`、`rollbackLocalRules(logger)`、`hasLocalBackup()`、`localRulesSummary(active, base)`。
  - `lib/ruleset.js` **不改**（`loadRuleSet` 继续读基线文件）。

`lib/localrules.js` 细则：
- `localRulesPath()` = `join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'book-select', 'local-rules.json')`；`backupRulesPath()` 同目录 `local-rules.backup.json`；**路径在调用时计算**。
- `readLocalRules(logger)`：读文件 → `parseRuleSet(text)` → 附加 `source:'local'`、`path`；文件不存在 → null；解析失败 → `logger?.warn?.('[book-select] 本地规则集读取失败（…），已回退到内置规则')` 并返回 null。
- `writeLocalRules(ruleSet, logger)`：`mkdirSync(dirname, { recursive: true })`；若旧文件存在 → `copyFileSync(old, backup)`；`writeFileSync(path, JSON.stringify({...ruleSet, source: undefined}, null, 2), 'utf8')`（写 JSON 时**去掉 `source`/`path` 这类运行时字段**）；返回 `{ path, backupPath }`。
- `rollbackLocalRules(logger)`：有备份 → `copyFileSync(backup, path)` → true；否则 false。
- `activeRuleSet(logger)`：本地可读 → 用本地；否则 `loadRuleSet(logger)`（基线）。**带缓存**，缓存键就是 active。
- `localRulesSummary(active, base)`：`source` 取 active.source；`version` = active.version；`baseVersion` = 本地文件里的 baseVersion（读本地原始 JSON 才有，取不到用 base.version）；`baseVersionCurrent` = `base.version === baseVersion`；`hasBackup` = 备份文件存在；其余取 active 的计数。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/dsh-book-select && node --test`
Expected: PASS（7 个新用例全绿）。

- [ ] **Step 5: 写失败的测试（模型分析）**

`test/rule-analysis.test.js`：假 ctx 的 `get('llm')` 返回 `{ stream: async function* () { yield { type: 'text-delta', index: 0, text: JSON.stringify(PLAN) }; yield { type: 'finish', reason: { kind: 'stop' } } } }`，`get('agentDefaultModel')` 返回 `{ currentSelection: () => ({ provider: 'p', model: 'm' }) }`；`PLAN = { analysis: '现有规则没覆盖这类交叉研究', operations: [{ op: 'addContentRule', text: '数字治理类图书', reason: '证据支持' }] }`。

用例：
1. `builds a prompt that lists the allowed operations`：`buildPlanPrompt(ruleSet, [proposal])` 的 system 含「addContentRule」「setParam」「addWhitelist」「editClassRule」四个操作名，user 含提案文本与证据书名。
2. `parses the operations the model returns`：`analyzeProposals(...)` → `analysis` 等于 PLAN.analysis，`operations.length === 1`，`operations[0].op === 'addContentRule'`。
3. `drops an operation the rule set cannot take`：模型返回 `{ op: 'setParam', name: 'foo', value: 1 }` → `rejected.length === 1` 且 `operations.length === 0`。
4. `reports a model that returns no json`：模型返回「我觉得应该排除区块链类图书」→ `analyzeProposals` 抛出，消息含「可解析」。
5. `the model call goes through the host llm`（源码断言 `lib/ruleanalysis.js` 里出现 `completeText(`）。

- [ ] **Step 6: 跑测试确认失败**

Run: `cd plugins/dsh-book-select && node --test`
Expected: FAIL（找不到 `lib/ruleanalysis.js`）。

- [ ] **Step 7: 实现 `plugins/dsh-book-select/lib/ruleanalysis.js`**

- import `completeText` from `./screening.js`、`validateOperation` from `./ruleplan.js`。
- `buildPlanPrompt(ruleSet, proposals)`：
  - system = 「你是图书馆选书规则顾问…（角色）」+「只允许四种改动：addContentRule（新增一条内容排除规则）、setParam（name 只能是 minPages / maxPrice / reprintWords）、addWhitelist（新增一家出版社）、editClassRule（改写某条分类号规则的措辞，code 必须是现有分类之一）。不允许删除规则、不允许改关键词表、不允许改已有内容排除规则的编号。」+「当前生效规则集：」+ 阈值、白名单、9 类分类号规则全文、24 条内容排除规则全文 +「只输出一个 JSON 对象，不要代码块围栏，形如：{analysis, operations:[{op, …, reason}]}」。
  - user = 每条提案的 id、类型、正文、证据书名与其判定依据、出版社/分类号画像。
- `parsePlanJson(text)`：去围栏 → 取第一个 `{` 与最后一个 `}` → `JSON.parse`；失败抛 `Error('模型没有给出可解析的规则改动方案。')`；解析结果不是对象或 `operations` 不是数组 → 同样抛错。
- `analyzeProposals(ctx, { proposals, ruleSet, signal })`：`completeText(ctx, { system, messages: [{ role: 'user', content: user }], temperature: 0.2, maxTokens: 3000, signal })` → `parsePlanJson` → 逐条 `validateOperation(op, ruleSet)`，合法的进 `operations`，非法的进 `rejected`（`{ op, reason }`）→ 返回 `{ analysis: String(data.analysis ?? ''), operations, rejected }`。

- [ ] **Step 8: 跑测试确认通过**

Run: `cd plugins/dsh-book-select && node --test`
Expected: PASS（5 个新用例全绿）。

- [ ] **Step 9: 提交**

```bash
git add plugins/dsh-book-select/lib/localrules.js plugins/dsh-book-select/lib/ruleanalysis.js plugins/dsh-book-select/test/local-rules.test.js plugins/dsh-book-select/test/rule-analysis.test.js
git commit -m "feat: 本地规则集读写与备份回滚、模型出改动方案"
```

---

### Task 3: Host 接线 —— 生效规则集改本地优先、五个新 operations、工具只读

**Files:**
- Modify: `plugins/dsh-book-select/index.js`（`ruleSetOf` → `activeRuleSet`；`ruleDigest` 增加 local 摘要；operations 增加 5 个；工具增加 2 个只读 action）
- Modify: `plugins/dsh-book-select/lib/parse.js`（`ruleSetOf` 改用 `activeRuleSet`）
- Test: `plugins/dsh-book-select/test/local-rules-host.test.js`

**Interfaces:**
- Consumes: Task 2 的 `activeRuleSet` / `baseRuleSet` / `invalidateRuleSet` / `writeLocalRules` / `rollbackLocalRules` / `hasLocalBackup` / `localRulesSummary`；Task 1 的 `applyOperations`；Task 2 的 `analyzeProposals`。
- Produces（Host operations，方法名即路径尾段）：
  - `localRules: async () => localRulesSummary(activeRuleSet(ctx?.logger), baseRuleSet(ctx?.logger))`
  - `analyzeProposal: async (payload) => { analysis, operations, rejected }`（入参 `proposalIds: string[]`）
  - `applyProposalPlan: async (payload) => localRulesSummary(...)`（入参 `proposalId`、`operations`、`author`）
  - `rollbackLocalRules: async () => localRulesSummary(...)`
  - `rebuildLocalRules: async () => localRulesSummary(...)`
  - agent 工具 `book_select` 新增 action `local_rules`、`analyze_proposal`（**只读**）；参数新增 `proposal_ids: { type: 'array', items: { type: 'string' } }`。

- [ ] **Step 1: 写失败的测试**

`test/local-rules-host.test.js`（复用 `test/xlsx-export.test.js` 的 `mountPlugin` / `fakeRequest` / `fakeResponse` 模式；假 ctx 的 `get('connection')` 返回 `{ requestRejection: () => undefined }`、`get('llm')` 返回假 stream、`get('agentDefaultModel')` 返回 `{ currentSelection: () => ({ provider: 'p', model: 'm' }) }`；`process.env.DSH_HOME` 指向临时目录）。

用例：
1. `the local rules route reports the base rules when nothing is stored`：POST `/book-select/api/localRules` → 200，`value.source` 不是 'local'。
2. `applying a plan writes the local rules and bumps the version`：POST `/book-select/api/applyProposalPlan`（body `{ proposalId: 'p1', operations: [{ op: 'addContentRule', text: '数字治理类图书', reason: 'x' }], author: '馆员' }`）→ 200；再 POST `/book-select/api/localRules` → `value.source === 'local'`、`value.version` 比基线大、`value.changesCount === 1`。
3. `a plan with no valid operation is refused`：POST apply（operations 为 `[{ op: 'nope' }]`）→ 400，`error.code` 含 'empty-plan' 或 'invalid'。
4. `rollback restores the previous local rules`：写两次后 POST `/book-select/api/rollbackLocalRules` → 200，`value.version` 变小。
5. `the tool exposes no write operation`：源码断言 index.js 的工具 action 枚举里**不含** `apply_proposal_plan` / `rollback_local_rules` / `rebuild_local_rules`。
6. `the next screening prompt uses the local rules`：应用方案后 `renderPrompt(activeRuleSet(logger))` 含新规则文本（源码级断言即可：`localRules` 摘要的 contentRules 计数 +1）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/dsh-book-select && node --test`
Expected: FAIL（路由 404 unknown-method）。

- [ ] **Step 3: 实现 Host 接线**

`index.js`：
- import 改为：`import { baseRuleSet, activeRuleSet, invalidateRuleSet, writeLocalRules, rollbackLocalRules as rollbackFile, hasLocalBackup, localRulesSummary, readLocalRules } from './lib/localrules.js'`，并保留 `import { renderPrompt, ruleSetSummary } from './lib/ruleset.js'`。
- 删除模块级 `cachedRuleSet` 与 `ruleSetOf(ctx)`，改为 `const ruleSetOf = (ctx) => activeRuleSet(ctx?.logger)`。
- `ruleDigest()`：在返回对象里增加 `local: localRulesSummary(ruleSetOf(ctx), baseRuleSet(ctx?.logger))`；`ruleSet` 字段改为 `ruleSetSummary(ruleSetOf(ctx))`（生效规则集）。
- operations 新增（插在 `listProposals` 之后）：
  - `localRules: async () => localRulesSummary(ruleSetOf(ctx), baseRuleSet(ctx?.logger))`
  - `analyzeProposal: async (payload) => { const ids = Array.isArray(payload.proposalIds) ? payload.proposalIds.map(String) : []; if (ids.length === 0) throw new RequestError(400, 'missing-target', '请先选择要分析的提案。'); const list = await readProposals(); const picked = list.filter((entry) => ids.includes(entry.id)); if (picked.length === 0) throw new RequestError(404, 'not-found', '找不到要分析的提案。'); return analyzeProposals(ctx, { proposals: picked, ruleSet: ruleSetOf(ctx) }) }`
  - `applyProposalPlan: async (payload) => { const id = String(payload.proposalId ?? '').trim(); const list = await readProposals(); const proposal = list.find((entry) => entry.id === id); if (proposal === undefined) throw new RequestError(404, 'not-found', `找不到提案：${id}`); const current = ruleSetOf(ctx); const { ruleSet: next, applied, rejected } = applyOperations(current, Array.isArray(payload.operations) ? payload.operations : []); if (applied.length === 0) throw new RequestError(400, 'empty-plan', '没有可应用的改动，请先让模型给出方案。'); const base = baseRuleSet(ctx?.logger); const record = { ...next, version: (current.version ?? 0) + 1, baseVersion: base.version ?? 0, updatedAt: new Date().toISOString(), author: String(payload.author ?? proposal.author ?? '').trim(), note: `按提案 ${id} 调整`, changes: [...(current.changes ?? []), { op: 'apply', at: new Date().toISOString(), author: String(payload.author ?? proposal.author ?? '').trim(), detail: applied }] }; writeLocalRules(record, ctx?.logger); invalidateRuleSet(); const active = ruleSetOf(ctx); return { ...localRulesSummary(active, base), applied, rejected } }`
  - `rollbackLocalRules: async () => { if (!rollbackFile(ctx?.logger)) throw new RequestError(404, 'no-backup', '没有可回滚的上一版。'); invalidateRuleSet(); return localRulesSummary(ruleSetOf(ctx), baseRuleSet(ctx?.logger)) }`
  - `rebuildLocalRules: async () => { const base = baseRuleSet(ctx?.logger); const record = { ...base, version: 1, baseVersion: base.version ?? 0, updatedAt: new Date().toISOString(), author: '', note: '用新基线重建', changes: [] }; writeLocalRules(record, ctx?.logger); invalidateRuleSet(); return localRulesSummary(ruleSetOf(ctx), baseRuleSet(ctx?.logger)) }`
- import `analyzeProposals` from `./lib/ruleanalysis.js`；import `applyOperations` from `./lib/ruleplan.js`。
- 工具 `book_select`：action 枚举加 `'local_rules'`、`'analyze_proposal'`（**只加这两个**）；参数加 `proposal_ids`；`execute` 增：
  - `case 'local_rules': return operations.localRules()`
  - `case 'analyze_proposal': return operations.analyzeProposal({ ...base, proposalIds: args.proposal_ids })`
  - 工具 description 末尾补「`local_rules` reports the local rule set; `analyze_proposal` asks the model for a rule change plan. Applying a plan stays a human action in the panel.」

`lib/parse.js`：
- import 从 `./ruleset.js` 的 `loadRuleSet` 改为从 `./localrules.js` 的 `activeRuleSet`；删除模块级 `cachedRuleSet` 与本地 `ruleSetOf()`，改为 `const ruleSetOf = () => activeRuleSet()`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/dsh-book-select && node --test`
Expected: PASS（6 个新用例全绿；注意 `test/rule-set.test.js` 若断言 `renderPrompt(SEED_RULE_SET) === AI_RULES` 仍应成立）。

- [ ] **Step 5: 提交**

```bash
git add plugins/dsh-book-select/index.js plugins/dsh-book-select/lib/parse.js plugins/dsh-book-select/test/local-rules-host.test.js
git commit -m "feat: 宿主接入本地规则集（生效优先本地）、五个新接口、工具只读"
```

---

### Task 4: 客户端界面 —— 「本地规则集」卡、提案方案预览、文案改写

**Files:**
- Modify: `plugins/dsh-book-select/client.js`（状态、函数、界面、CSS、词典）
- Test: `plugins/dsh-book-select/test/local-rules-ui.test.js`

**Interfaces:**
- Consumes: Task 3 的五个 Host 方法名（`localRules`、`analyzeProposal`、`applyProposalPlan`、`rollbackLocalRules`、`rebuildLocalRules`）。
- Produces: 客户端状态 `localRules`、`plans`（proposal id → `{ analysis, operations, rejected }`）、`planBusy`；函数 `analyzeProposal(id)`、`applyPlan(id)`、`rollbackRules()`、`rebuildRules()`、`copyLocalRules()`。

- [ ] **Step 1: 写失败的测试**

`test/local-rules-ui.test.js`（源码断言风格，同 `test/rule-evolution-ui.test.js`）：

1. `the rules panel shows the local rule set card`：断言 client.js 含 `t('localRulesTitle')` 与 `call('localRules', {})`。
2. `the local card offers rollback export and rebuild`：断言含 `call('rollbackLocalRules', ...)`、`call('rebuildLocalRules', ...)`、`copyLocalRules`。
3. `an accepted proposal can ask the model for a plan`：断言含 `call('analyzeProposal', { sessionId, proposalIds: [id] })`（注意具体写法以实现为准，断言 `analyzeProposal` 与 `proposalIds` 同时出现）。
4. `applying a plan calls the host with the proposal id`：断言含 `call('applyProposalPlan'` 与 `proposalId`。
5. `the copy no longer says the rule set must be edited by hand`：断言 client.js **不含**「提 commit」这句旧文案，且含新文案 key `localRulesIntro`。
6. `the plan preview lists each change`：断言含 `describeOperations` 的服务端返回渲染 key（如 `localPlanChange`）与 `localPlanApply` / `localPlanDiscard`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/dsh-book-select && node --test`
Expected: FAIL（找不到 `localRulesTitle` 等）。

- [ ] **Step 3: 实现客户端**

状态与数据：
- `const [localRules, setLocalRules] = React.useState(null)`；`const [plans, setPlans] = React.useState({})`；`const [planBusy, setPlanBusy] = React.useState('')`。
- `refreshLocalRules()`：`call('localRules', {})` → `setLocalRules(value)`；在规则页打开时（`tab === 'rules'`）与提案列表一起刷新。
- `analyzeProposal(id)`：`setPlanBusy(id)` → `call('analyzeProposal', { sessionId, proposalIds: [id] })` → `setPlans((prev) => ({ ...prev, [id]: value }))` → finally `setPlanBusy('')`。
- `applyPlan(id)`：`call('applyProposalPlan', { sessionId, proposalId: id, operations: plans[id].operations, author: '' })` → `setLocalRules(value)` → `refreshProposals()` → `setNotice(t('localRulesApplied'))`。
- `rollbackRules()`：`call('rollbackLocalRules', { sessionId })` → `setLocalRules(value)` → `setNotice(t('localRulesRolledBack'))`。
- `rebuildRules()`：`call('rebuildLocalRules', { sessionId })` → `setLocalRules(value)` → `setNotice(t('localRulesRebuilt'))`。
- `copyLocalRules()`：`navigator.clipboard.writeText(JSON.stringify(localRules?.raw ?? {}, null, 2))`（若 `localRules.raw` 不存在则提示先应用一次改动）。

界面（`rulesPanel` 内，「规则集版本」卡之后、候选区之前插入新卡）：
```jsx
h('section', { className: 'bsx-card' },
  h('div', { className: 'bsx-card-title' }, t('localRulesTitle')),
  h('div', { className: 'bsx-hint' }, t('localRulesIntro')),
  h('div', { className: 'bsx-ruleset' },
    h('span', { className: 'bsx-ruleset-version' }, localRules?.source === 'local' ? t('localRulesActive', { version: localRules.version }) : t('localRulesInactive')),
    localRules?.updatedAt ? h('span', { className: 'bsx-ruleset-item' }, t('ruleSetUpdated', { date: localRules.updatedAt.slice(0, 10) })) : null,
    localRules?.author ? h('span', { className: 'bsx-ruleset-item' }, t('ruleSetAuthor', { name: localRules.author })) : null,
    h('span', { className: 'bsx-ruleset-item' }, t('localRulesChanges', { count: localRules?.changesCount ?? 0 })),
  ),
  localRules?.baseVersionCurrent === false
    ? h('div', { className: 'bsx-notice' }, t('localRulesStale', { base: localRules.baseVersionCurrentVersion ?? '' }))
    : null,
  h('div', { className: 'bsx-local-actions' },
    h('button', { className: 'bsx-btn small', type: 'button', disabled: !localRules?.hasBackup, onClick: rollbackRules }, t('localRulesRollback')),
    h('button', { className: 'bsx-btn small', type: 'button', onClick: rebuildRules }, t('localRulesRebuild')),
    h('button', { className: 'bsx-btn small', type: 'button', onClick: copyLocalRules }, t('localRulesExport')),
  ),
  h('div', { className: 'bsx-hint' }, localRules?.path ?? ''),
)
```
候选区每条「已采纳」提案：加一排按钮「让模型给出修改方案」（`planBusy === proposal.id` 时显示 `t('localRulesAnalyzing')` 并禁用），下方是方案预览区：
```jsx
plan ? h('div', { className: 'bsx-local-plan' },
  h('div', { className: 'bsx-local-plan-analysis' }, plan.analysis),
  ...plan.operations.map((op, index) => h('div', { className: 'bsx-local-plan-row' },
    h('span', { className: 'bsx-local-plan-label' }, t('localPlanChange', { index: index + 1 })),
    h('span', {}, op.label ?? op.op),
    op.before ? h('span', { className: 'bsx-local-plan-diff' }, `${op.before} → ${op.after}`) : null)),
  ...plan.rejected.map((item) => h('div', { className: 'bsx-local-plan-rejected' }, t('localPlanRejected', { reason: item.reason }))),
  h('div', { className: 'bsx-local-plan-actions' },
    h('button', { className: 'bsx-btn small primary', type: 'button', onClick: () => applyPlan(proposal.id) }, t('localPlanApply')),
    h('button', { className: 'bsx-btn small', type: 'button', onClick: () => setPlans((prev) => { const next = { ...prev }; delete next[proposal.id]; return next }) }, t('localPlanDiscard'))),
) : null
```
CSS：新增 `.bsx-local-actions`、`.bsx-local-plan`、`.bsx-local-plan-analysis`、`.bsx-local-plan-row`、`.bsx-local-plan-label`、`.bsx-local-plan-diff`、`.bsx-local-plan-rejected`、`.bsx-local-plan-actions`；复用 `.bsx-card` / `.bsx-btn` / `.bsx-hint` / `.bsx-notice` / `.bsx-ruleset*` 的既有视觉语言，**不要引入新的颜色 token**（文字色用 `--dsw-alias-label-primary` / `--dsw-alias-label-secondary`，底色用 `color-mix` 派生且**不得**用于文字色）。
词典 zh/en 各加同名 key：`localRulesTitle`、`localRulesIntro`、`localRulesActive`、`localRulesInactive`、`localRulesChanges`、`localRulesStale`、`localRulesRollback`、`localRulesRebuild`、`localRulesExport`、`localRulesAnalyzing`、`localRulesApplied`、`localRulesRolledBack`、`localRulesRebuilt`、`localRulesCopyFailed`、`localPlanChange`、`localPlanApply`、`localPlanDiscard`、`localPlanRejected`（zh/en 各 18 个，必须一一对应）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/dsh-book-select && node --test`
Expected: PASS（6 个新用例全绿；`test/client-dictionary.test.js` 的一致性断言仍然通过）。

- [ ] **Step 5: 提交**

```bash
git add plugins/dsh-book-select/client.js plugins/dsh-book-select/test/local-rules-ui.test.js
git commit -m "feat: 规则说明页新增「本地规则集」卡与提案方案预览"
```

---

### Task 5: 重新激活、实机验证、打包 0.1.19、发布

**Files:**
- Modify: `plugins/dsh-book-select/package.json`（version 0.1.19；`files` 白名单加 `lib/ruleplan.js`、`lib/ruleanalysis.js`、`lib/localrules.js`）
- Modify: `plugins/dsh-book-select/README.md`（新增「本地规则集」章节；改写旧文案「规则集是仓库里的文件，要改由人改文件、提 commit」）
- Modify: `dist/INSTALL.md`（0.1.19 版本说明、产物表、SHA-256、安装命令与 allow-version）

**Interfaces:**
- Consumes: Task 1–4 的全部产出
- Produces: `dist/dsh-book-select-0.1.19.tgz`、`dist/dsh-book-select-0.1.19-source.zip`、GitHub Release v0.1.19

- [ ] **Step 1: 改版本号与 files 白名单**

`package.json`：`"version": "0.1.19"`；`files` 数组追加 `"lib/ruleplan.js"`、`"lib/ruleanalysis.js"`、`"lib/localrules.js"`（**漏一个就装上即崩**）。

- [ ] **Step 2: 跑全量测试与语法检查**

Run: `cd plugins/dsh-book-select && node --test`
Expected: PASS，0 fail。

Run: `cd plugins/dsh-book-select && node --check index.js && node --check client.js && node --check lib/ruleplan.js && node --check lib/ruleanalysis.js && node --check lib/localrules.js`
Expected: 无输出（语法通过）。

另外扫描 U+FFFD：`node -e` 不用，写成 `backup/scan-encoding.mjs` 或直接用 grep 工具确认 0 命中。

- [ ] **Step 3: 重新激活插件并实机验证**

1. `plugin_manager set_plugin(include:book-select, false)` → `true`（两次都应 `application:"applied"`、`warnings:[]`）。
2. `book_select sample` → 12 条（2 条硬规则排除）。
3. `book_select propose_rule`（带 1–2 本证据）→ `book_select decide_proposal {decision:'accepted'}` → 提案状态 accepted。
4. `book_select local_rules` → 返回 `{ source: 'file' | 'seed', version, baseVersion, hasBackup: false, ... }`（尚未落盘）。
5. 浏览器：规则说明页 → 「本地规则集」卡显示「当前用插件自带规则」→ 该条已采纳提案旁出现「让模型给出修改方案」→ 点击 → 出现方案预览（分析 + 改动行 + 确认/放弃）→ 点「确认应用」→ 卡片变成「本地 v1」，`local_rules` 返回 `source: 'local'`。
6. `book_select run` 跑一批 → 断言新规则进入提示词：`renderPrompt` 中含新规则文本（用 `book_select rules` 返回的 `aiPrompt` 字符串包含新规则文本验证）。
7. 点「回滚到上一版」→ 回到基线；再点「确认应用」验证可重复。

- [ ] **Step 4: 打包与逐字节校验**

Run（在**包目录**内）：
```bash
cd plugins/dsh-book-select
npm pack --pack-destination ..\..\dist
```
Expected: 生成 `dist/dsh-book-select-0.1.19.tgz`。

源码 zip：
```bash
$stage = "$env:TEMP\bs-z-019"
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path "$stage\dsh-book-select" -Force | Out-Null
Copy-Item plugins\dsh-book-select\index.js, plugins\dsh-book-select\client.js, plugins\dsh-book-select\cordis.patch.yml, plugins\dsh-book-select\icon.svg, plugins\dsh-book-select\LICENSE, plugins\dsh-book-select\README.md, plugins\dsh-book-select\package.json "$stage\dsh-book-select"
Copy-Item -Recurse plugins\dsh-book-select\lib "$stage\dsh-book-select\lib"
Copy-Item -Recurse plugins\dsh-book-select\locale "$stage\dsh-book-select\locale"
Copy-Item -Recurse plugins\dsh-book-select\rules "$stage\dsh-book-select\rules"
tar.exe -a -cf dist\dsh-book-select-0.1.19-source.zip -C $stage dsh-book-select
```
（**不含 `test/`**。）

校验脚本 `backup/verify-019.mjs`（复制 0.1.18 的脚本改版本号与根目录名；解包 tgz 到 `package/`、zip 到 `dsh-book-select/`；过滤 `test/`、`node_modules/` 与 `.` 开头目录）→ Expected: **19 个发布文件、0 差异、0 缺失、js 全过 `node --check`、U+FFFD 为 0、manifest 为 `dsh-book-select 0.1.19`**、含 `lib/ruleplan.js`/`lib/ruleanalysis.js`/`lib/localrules.js`、tgz 不含 `test/`。用完删除脚本与 `%TEMP%\bs-z-019`。

- [ ] **Step 5: 更新 `dist/INSTALL.md` 并清理旧产物**

- 新增 0.1.19 版本说明（两层规则集、本地文件位置、模型出方案、人确认落盘、回滚、工具不提供写盘）。
- 产物表换 0.1.19 两个文件；SHA-256 换新值；安装命令与 `allow-version dsh-book-select@0.1.19` 同步。
- 删除 `dist/` 里 0.1.18 的两个旧产物。

- [ ] **Step 6: 提交并推送**

```bash
git add -A
git commit -m "选书插件 dsh-book-select 0.1.19：本地规则集 + 模型出方案、人确认后落盘"
```
推送（网络不稳时轮询候选 IP）：
```bash
git -c http.curloptResolve=github.com:443:20.27.177.113 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 push origin main
```
Expected: `git ls-remote origin refs/heads/main` 的 SHA 等于本地 HEAD（**以 ls-remote 为准**：PowerShell 会把 git 的 stderr 进度显示成红色错误并返回 exit 1，但推送其实成功）。

- [ ] **Step 7: 发 Release 并交付**

用 `%TEMP%\make-release-019.mjs`（复制 0.1.18 的脚本，改 tag 为 `v0.1.19`、附件名为 0.1.19 两个产物、body 写 0.1.19 说明）→ Expected: Release v0.1.19 创建成功、两个附件上传成功；用后删除脚本与 `%TEMP%\bs-*`。

最后 `present` 三个产物（tgz / source.zip / INSTALL.md），并在回复里说明：两层规则集、模型出方案、人确认落盘、可回滚、工具不提供写盘、实机验证结果、Release 链接、提醒 Ctrl+Shift+R。

---

## Self-Review

- **规格覆盖**：Spec 的每一节都有对应任务——两层与文件格式（Task 2）、备份与回滚（Task 2/3）、缓存失效（Task 2/3）、模型方案与 op 约束（Task 1/2）、人确认与落盘（Task 3/4）、基线升级提示（Task 3/4）、界面（Task 4）、接口与「写盘不进工具」（Task 3）、测试（Task 1–4）、兼容性（Task 5 的回退路径）、版本（Task 5）。
- **步骤粒度**：每个步骤只做一件事；签名与文案取值都在步骤里写死。
- **类型一致**：`activeRuleSet` / `baseRuleSet` / `invalidateRuleSet` / `localRulesSummary` / `applyOperations` / `validateOperation` / `describeOperations` / `analyzeProposals` / `parsePlanJson` / `buildPlanPrompt` 在各任务中命名一致；Host 方法名 `localRules` / `analyzeProposal` / `applyProposalPlan` / `rollbackLocalRules` / `rebuildLocalRules` 在 Task 3 定义、Task 4 消费，契约测试守着。
- **Review Focus**：五条分别落在 Task 1（非法 op 全拒）、Task 2（坏本地文件回退）、Task 2/3（写盘失败不破坏旧文件）、Task 3（缓存失效后新规则生效）、Task 4（撤回后方案消失）。
- **比例**：计划 5 个任务，与设计文档规模相称，没有把代码整段抄进计划。
