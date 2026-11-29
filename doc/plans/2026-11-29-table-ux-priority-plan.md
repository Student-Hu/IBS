# 选书表格体验优化（第一批）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让馆员在「过 500–1500 行、砍掉大部分、留下几十本」的真实场景里少点几百次：批量改判、列排序，并修掉表格最影响扫读与审美的几处（行高参差、批注列噪声、数字不对齐、缺斑马纹）。

**Architecture:** 全部改动落在插件现有的两层里：Host 侧 `index.js` 的 `doSetStatus` 扩展成接受 `ids` 数组（单本路径不变），浏览器侧 `client.js` 增加排序状态与批量改判面板，并把导出改为跟随排后的顺序。表格样式仍只改 `client.js` 里的 `CSS` 常量，主题色继续走 `--dsw-alias-*` 语义 token。

**Tech Stack:** Node 24（内置 `node:test`）、React（宿主提供，用 `h()` 手写，无 JSX）、零第三方依赖。

**Spec:** `doc/design/2026-11-29-table-ux-priority-design.md`（本批次的取舍与优先级）

## Global Constraints

- 零第三方运行时依赖；测试用 Node 内置 `node:test`，目录 `plugins/dsh-book-select/test/` **不进 `package.json` 的 `files` 白名单**。
- 测试命令必须是 `node --test`（不带 `test/` 参数；Node 24.12.0  `MODULE_NOT_FOUND`）。
- 绝不用 PowerShell 读写仓库里的 UTF-8 源码；改 JSON/源码一律用 read/write/edit 工具。
- 颜色只用 `--dsw-alias-*` 语义 token 与 `.bsx-root` 内的 `color-mix` 派生变量；**文字色不得用 `color-mix(..., transparent)` 混色**（0.1.10 的教训）。
- 改完 `client.js` 必须 `plugin_manager set_plugin(include:book-select, false)` → `true` 才会生效。
- 打包必须在包目录内跑 `npm pack --pack-destination ..\..\dist`（仓库根跑会 exit 1）；源码 zip 用 `tar.exe -a -cf`（Compress-Archive 会写反斜杠路径）。
- 版本号 0.1.10 → **0.1.11**；`files` 白名单必须仍含 `lib/scheduler.js` 与 `lib/xlsx.js`。
- 中英词典 key 必须一一对应（`test/client-dictionary.test.js` 会校验）。

## Review Focus

- 批量改判作用在**当前筛选结果**上：状态标签页 + 搜索框命中的书，筛选之外的不能被改。
- 排序只影响展示顺序，**不得改判定结果**；排序后导出顺序与表格一致。
- 「判定依据」被 clamp 成两行后，**全文仍可在展开行看到**。
- 批量改判要写 `source = 'manual'`，且不能清掉已有的批注。
- 空列表时批量改判按钮必须禁用，不能发空请求。

---

### Task 1: Host 批量改判

**Files:**
- Modify: `plugins/dsh-book-select/index.js:684-698`（`doSetStatus`）
- Test: `plugins/dsh-book-select/test/table-ux.test.js`（新建）

**Interfaces:**
- Consumes: 现有 `state.items`（每本书有 `id`/`status`/`source`/`reason`）、`summaryOf(state, ctx)`、`persist(state)`。
- Produces: `doSetStatus(state, payload)` 接受 `{ ids?: string[], id?: string, status: string, reason?: string }`，返回 `{ ...summaryOf(state, ctx), updated: number }`；单本调用（`id`）行为与返回字段保持兼容。

- [ ] **Step 1: 写失败测试**

`plugins/dsh-book-select/test/table-ux.test.js`：用 `test/index-concurrency.test.js` 的 `makeCtx` 模式起假 ctx，调 `apply(ctx)` 后通过 `operations.setStatus`（HTTP 路由）或直接调用工具 `book_select` 的 `execute({ action: 'set_status', ... })`：

```js
const result = await tool.execute({ action: 'set_status', book_ids: ['b1','b2'], status: 'rejected' }, { })
assert.equal(result.updated, 2)
```

断言：两本都变 `rejected` 且 `source === 'manual'`；未知 id 抛 404 且消息含 `找不到编号为`；不传 id 也不传 ids 抛 400 `missing-target`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/dsh-book-select && node --test`
Expected: FAIL（`doSetStatus` 还不认 `ids`）。

- [ ] **Step 3: 实现 `doSetStatus` 支持 ids**

在 `plugins/dsh-book-select/index.js` 里把 `doSetStatus` 改为：状态白名单校验不变 → 目标 id 集合（`payload.ids` 优先，否则 `payload.id`）→ 找不到任何目标时按「单本 404 / 批量 404」抛 `RequestError` → 逐本写 `status`、`source='manual'`、非空 `reason` 才覆盖 `book.reason` → `state.revision++` → `void persist(state)` → 返回 `{ ...summaryOf(state, ctx), updated: books.length }`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/dsh-book-select && node --test`
Expected: PASS。

### Task 2: 客户端列排序

**Files:**
- Modify: `plugins/dsh-book-select/client.js`（状态区 ~587、派生数据 ~736-757、工具栏/表头 ~1197/1363）
- Test: `plugins/dsh-book-select/test/table-ux.test.js`

**Interfaces:**
- Consumes: `visible`（筛选后的数组）、`item` 字段 `title/publisher/cls/year/price/pages/status`。
- Produces: 模块级常量 `SORT_KEYS = ['title','publisher','cls','year','price','pages','status']` 与 `STATUS_ORDER = ['review','pending','failed','passed','rejected']`；组件内 `sortKey`（默认 `null` = 原顺序）、`sortDir`（`'asc'|'desc'`）、`sorted`（排序后的数组）、`toggleSort(key)`。

- [ ] **Step 1: 写失败测试**

断言源码含 `const [sortKey, setSortKey] = React.useState(null)`、`const SORT_KEYS = [`、表头使用 `aria-sort`、`pageItems` 依赖 `sorted`、`buildExportTable` 用 `sorted.map`。

- [ ] **Step 2: 跑测试确认失败** → FAIL。
- [ ] **Step 3: 实现排序**

`visible` 之后加 `sorted`（`React.useMemo`，`sortKey === null` 时原样返回）；`pageItems` 改从 `sorted` 切片；页码比较用正则取数字；文本列用 `localeCompare(..., 'zh-Hans-CN')`；状态按 `STATUS_ORDER` 排序；表头改为可点击 `button`（`.bsx-sort`），带 `aria-sort` 与 ▲/▼ 标记；`toggleSort` 同列切换方向、换列重置为升序；翻页重置 effect 的依赖加 `sortKey`/`sortDir`；`buildExportTable` 的 `rows` 改用 `sorted.map`。
- [ ] **Step 4: 跑测试确认通过** → PASS。

### Task 3: 表格视觉与可读性

**Files:**
- Modify: `plugins/dsh-book-select/client.js`（CSS 常量 ~361-404、表格渲染 ~1213-1285）
- Test: `plugins/dsh-book-select/test/table-ux.test.js`

**Interfaces:**
- Consumes: 现有 `.bsx-table`/`.bsx-reason`/`.bsx-note`/`.bsx-clamp` 类名与主题 token。
- Produces: 新 CSS 类 `.bsx-zebra`、`.bsx-sort`、`.bsx-sort-mark`、`.bsx-num`、`.bsx-reason-clamp`、`.bsx-title-toggle`、`.bsx-note-detail`、`.bsx-batchbar`。

- [ ] **Step 1: 写失败测试**

断言源码含 `tbody tr:nth-child(even)`、`.bsx-num`、`.bsx-reason-clamp`、`.bsx-title-toggle`、`.bsx-batchbar`，且 `.bsx-note::placeholder` 的默认色为 `transparent`。
- [ ] **Step 2: 跑测试确认失败** → FAIL。
- [ ] **Step 3: 实现视觉改动**

斑马纹（`nth-child(even)` 规则必须排在 `tr:hover` 之前，否则同优先级下 hover 会被覆盖）；出版年/价格/页码改 `.bsx-num`（右对齐 + `tabular-nums`），对应 `th` 加 `.bsx-table th.bsx-num` 规则；判定依据单元格加 `.bsx-reason-clamp`（两行截断）并保留 `title` 全文，展开行补「判定依据」全文块；批注单元格占位符默认透明、仅该行 hover 或聚焦时显示，列宽 180 → 120，展开行补一个大号批注编辑框；书名展开箭头由 `div` 改成 `button.bsx-title-toggle`（补 `aria-expanded`）。
- [ ] **Step 4: 跑测试确认通过** → PASS。

### Task 4: 批量改判面板

**Files:**
- Modify: `plugins/dsh-book-select/client.js`（状态区、工具条 ~1197、dataPanel ~1389、词典 zh/en）
- Test: `plugins/dsh-book-select/test/table-ux.test.js`

**Interfaces:**
- Consumes: `visible`（当前筛选结果）、`call('setStatus', { sessionId, ids, status })`（Task 1 产出）。
- Produces: 组件内 `batchOpen`、`batchStatus`（默认 `'rejected'`）、`applyBatch()`；工具条「批量改判」按钮与展开条 `.bsx-batchbar`。

- [ ] **Step 1: 写失败测试**

断言源码含 `call('setStatus', { sessionId, ids, status: batchStatus })`、工具条有 `t('batchChange')`、词典 zh/en 都有 `batchChange`/`batchScope`/`batchApply`/`batchCancel`/`batchStatusLabel`/`detailReason`/`sortHint`。
- [ ] **Step 2: 跑测试确认失败** → FAIL。
- [ ] **Step 3: 实现面板**

工具条加按钮（`visible.length === 0` 时禁用）；点开后 `dataPanel` 在工具条下方插入 `.bsx-batchbar`：范围说明（`当前筛选：{scope} {count} 本`）、状态下拉（排除/通过/待复审/待判定）、「应用到 N 本」按钮、「取消」按钮；`applyBatch` 把 `visible.map(item => item.id)` 一次性发给 Host，成功后本地乐观更新这批书的 `status`/`source` 并收起面板。
- [ ] **Step 4: 跑测试确认通过** → PASS。

### Task 5: 重新激活、实机验证、打包与发布

**Files:**
- Modify: `plugins/dsh-book-select/package.json`（版本 0.1.11）、`plugins/dsh-book-select/README.md`（新增一节说明批量改判与排序）
- Modify: `dist/INSTALL.md`（版本说明与校验值）

- [ ] **Step 1: `node --check` 六个 js + U+FFFD 扫描 + `node --test` 全绿**
- [ ] **Step 2: `plugin_manager set_plugin(include:book-select, false)` → `true`，确认 `application:"applied"`**
- [ ] **Step 3: 实机验证**：载入示例 → 点「批量改判」→ 选「排除」→ 应用 → 检查样本里 pending 书变 rejected、`source` 变人工；点表头排序 → 检查顺序变化；判定依据两行截断且展开行有全文。
- [ ] **Step 4: 打包**：`npm pack --pack-destination ..\..\dist` → `dist/dsh-book-select-0.1.11.tgz`；源码 zip 用 `tar.exe -a -cf`；`backup/verify-011.mjs` 逐字节校验（13 文件全等、`node --check`、U+FFFD 0）。
- [ ] **Step 5: 更新 `dist/INSTALL.md`、删除 0.1.10 旧产物、删临时脚本**
- [ ] **Step 6: `git add/commit/push origin main`（以 `git ls-remote` 为准）→ 用 `%TEMP%\make-release-011.mjs` 发 v0.1.11 Release → 删脚本**
- [ ] **Step 7: `present` 三个产物**
