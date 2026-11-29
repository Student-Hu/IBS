import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

// Point the history folder at a scratch directory before the plugin module
// captures it at import time.
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'bs-tableux-'))

const { apply } = await import('../index.js')
const clientSource = await readFile(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

/**
 * Build a fake plugin context with just enough services for `apply()`.
 * @returns {{ctx: object, tools: object[]}} the context and the registered tools.
 */
function makeCtx() {
  const tools = []
  const ctx = {
    webServer: { register: () => {} },
    tools: { register: (tool) => tools.push(tool) },
    get: (name) => {
      if (name === 'webServer') return ctx.webServer
      if (name === 'tools') return ctx.tools
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'llm') return { stream: async function* () {} }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
    effect: (fn) => fn(),
    logger: { warn() {}, info() {}, error() {} },
  }
  apply(ctx)
  return { ctx, tools }
}

test('[batch] one call overrides every book it names', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  const before = await tool.execute({ action: 'results' }, {})
  const ids = before.items.slice(0, 3).map((item) => item.id)
  const summary = await tool.execute({ action: 'set_status', book_ids: ids, status: 'rejected' }, {})
  assert.equal(summary.updated, 3)
  const after = await tool.execute({ action: 'results' }, {})
  const changed = after.items.filter((item) => ids.includes(item.id))
  assert.equal(changed.length, 3)
  for (const item of changed) {
    assert.equal(item.status, 'rejected')
    assert.equal(item.source, 'manual')
  }
})

test('[batch] the books that were not named stay as they were', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  const before = await tool.execute({ action: 'results' }, {})
  const [first, ...rest] = before.items
  await tool.execute({ action: 'set_status', book_ids: [first.id], status: 'passed' }, {})
  const after = await tool.execute({ action: 'results' }, {})
  const others = after.items.filter((item) => rest.some((other) => other.id === item.id))
  assert.ok(others.length > 0)
  for (const item of others) {
    const before = rest.find((other) => other.id === item.id)
    assert.equal(item.status, before.status, `编号 ${item.no} 的状态被改了`)
    assert.equal(item.source, before.source, `编号 ${item.no} 的来源被改了`)
  }
})

test('[batch] a batch override never touches a note', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  const before = await tool.execute({ action: 'results' }, {})
  const target = before.items[0]
  await tool.execute({ action: 'set_note', book_id: target.id, note: '作者是熟人，先留着。' }, {})
  await tool.execute({ action: 'set_status', book_ids: [target.id], status: 'rejected' }, {})
  const after = await tool.execute({ action: 'results' }, {})
  const changed = after.items.find((item) => item.id === target.id)
  assert.equal(changed.note, '作者是熟人，先留着。')
  assert.equal(changed.status, 'rejected')
})

test('[batch] a batch override keeps the old reason unless a new one is given', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  const before = await tool.execute({ action: 'results' }, {})
  const target = before.items[0]
  await tool.execute({ action: 'set_status', book_id: target.id, status: 'rejected', reason: '人工判断：不订' }, {})
  await tool.execute({ action: 'set_status', book_ids: [target.id], status: 'review' }, {})
  const kept = await tool.execute({ action: 'results' }, {})
  assert.equal(kept.items.find((item) => item.id === target.id).reason, '人工判断：不订')
  await tool.execute({ action: 'set_status', book_ids: [target.id], status: 'passed', reason: '复核通过' }, {})
  const replaced = await tool.execute({ action: 'results' }, {})
  assert.equal(replaced.items.find((item) => item.id === target.id).reason, '复核通过')
})

test('[batch] naming a book that is not there fails', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  await assert.rejects(
    () => tool.execute({ action: 'set_status', book_id: 'nope', status: 'rejected' }, {}),
    /找不到编号为 nope 的图书/,
  )
})

test('[batch] an override without any target is refused', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  await assert.rejects(
    () => tool.execute({ action: 'set_status', status: 'rejected' }, {}),
    /没有指定要改判的图书/,
  )
})

test('[ux] the headers sort the table', () => {
  for (const key of ['title', 'publisher', 'cls', 'year', 'price', 'pages', 'status']) {
    assert.ok(new RegExp(`sortHeader\\('${key}'`).test(clientSource), `表头缺少 ${key} 的排序`)
  }
  assert.ok(/aria-sort/.test(clientSource), '排序表头缺少 aria-sort')
  assert.ok(/const toggleSort = \(key\) =>/.test(clientSource), '缺少 toggleSort')
  assert.ok(/if \(sortKey === key\)/.test(clientSource), '同一列再点没有切换方向')
})

test('[ux] the verdict is clamped in the cell and complete in the expanded row', () => {
  assert.ok(/className: 'bsx-reason bsx-reason-clamp'/.test(clientSource), '判定依据没有截断到两行')
  assert.ok(/-webkit-line-clamp:2/.test(clientSource), '判定依据没有两行截断样式')
  assert.ok(/t\('detailReason'\)/.test(clientSource), '展开行没有判定依据全文')
  assert.ok(/title: item\.reason/.test(clientSource), '判定依据没有保留悬浮全文')
})

test('[ux] the note placeholder only shows when the row is looked at', () => {
  assert.ok(/\.bsx-note::placeholder \{ color: transparent; \}/.test(clientSource), '批注占位符没有默认隐藏')
  assert.ok(/\.bsx-table tbody tr:hover \.bsx-note::placeholder/.test(clientSource), '悬停时没有显示占位符')
  assert.ok(/\.bsx-note:focus::placeholder/.test(clientSource), '聚焦时没有显示占位符')
  assert.ok(/noteEditor\(item, true\)/.test(clientSource), '展开行没有大号批注框')
})

test('[ux] the zebra stripe sits below the hover colour', () => {
  const zebra = clientSource.indexOf('tr:nth-child(even) td { background: var(--bsx-zebra); }')
  const hover = clientSource.indexOf('.bsx-table tbody tr:hover td { background: var(--bsx-hover); }')
  assert.ok(zebra > 0 && hover > 0, '缺少斑马纹或悬停底色')
  assert.ok(zebra < hover, '斑马纹必须排在悬停底色之前，否则悬停时会盖掉')
})

test('[ux] the numbers line up on the right', () => {
  assert.ok(/\.bsx-num \{ text-align:right; font-variant-numeric:tabular-nums; \}/.test(clientSource), '数字列没有右对齐')
  const numeric = clientSource.match(/h\('td', \{ className: 'bsx-num' \}/g) ?? []
  assert.equal(numeric.length, 3, '出版年、价格、页码三列应当右对齐')
})

test('[ux] the title toggle is a real button', () => {
  assert.ok(/className: `bsx-title-toggle/.test(clientSource), '书名不是按钮')
  assert.ok(/'aria-expanded': open/.test(clientSource), '展开按钮缺少 aria-expanded')
})

test('[ux] the batch bar acts on the books the filter shows', () => {
  assert.ok(/call\('setStatus', \{ sessionId, ids, status: batchStatus \}\)/.test(clientSource), '批量改判没有把 id 列表发给宿主')
  assert.ok(/const ids = visible\.map\(\(item\) => item\.id\)/.test(clientSource), '批量改判的范围不是当前筛选结果')
  assert.ok(/batchOpen \? batchBar : null/.test(clientSource), '批量改判条没有挂在工具条下面')
})
