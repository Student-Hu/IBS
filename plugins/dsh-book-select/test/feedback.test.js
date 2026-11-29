import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Point the history folder at a scratch directory before the plugin module
// captures it at import time.
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'bs-feedback-'))

const { apply } = await import('../index.js')

/**
 * Build a fake plugin context with just enough services for `apply()`.
 * @param {(options: object) => AsyncIterable<object>} stream - the fake model stream.
 * @returns {{ctx: object, tools: object[]}} the context and the registered tools.
 */
function makeCtx(stream) {
  const tools = []
  const ctx = {
    webServer: { register: () => {} },
    tools: { register: (tool) => tools.push(tool) },
    get: (name) => {
      if (name === 'webServer') return ctx.webServer
      if (name === 'tools') return ctx.tools
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'llm') return { stream }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
    effect: (fn) => fn(),
    logger: { warn() {}, info() {}, error() {} },
  }
  apply(ctx)
  return { ctx, tools }
}

/**
 * A model that passes the first book of a batch and rejects the rest, citing
 * the content rule it applied.
 * @returns {Function} the fake stream.
 */
function mixedModel() {
  return async function* stream(options) {
    const prompt = options.messages[0].content[0].text
    const start = prompt.indexOf('[')
    const end = prompt.lastIndexOf(']')
    const books = JSON.parse(prompt.slice(start, end + 1))
    yield {
      type: 'text-delta',
      index: 0,
      text: JSON.stringify({
        passed: books.slice(0, 1).map((book) => ({ 序号: book.序号, 题名: book.书名, 通过理由: '符合采购范围' })),
        rejected: books.slice(1).map((book) => ({
          序号: book.序号,
          题名: book.书名,
          排除原因: '规则第24条：2024 年及以前的图书只保留指定出版社',
        })),
        review: [],
      }),
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Run the tool until the background job is done. */
async function runToCompletion(tool, args) {
  let summary = await tool.execute({ action: 'run', ...args }, {})
  for (let i = 0; i < 200 && summary.job?.running === true; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    summary = await tool.execute({ action: 'status' }, {})
  }
  return summary
}

test('the rule set version travels with the summary', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  const summary = await tool.execute({ action: 'status' }, {})
  assert.equal(summary.rules.version, 1)
  assert.equal(summary.rules.source, 'file')
  assert.equal(summary.rules.contentRules, 24)
  assert.equal(summary.rules.classRules, 9)
})

test('every book keeps the trail of how it got its verdict', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  const summary = await tool.execute({ action: 'sample' }, {})
  const rejected = summary.items.find((item) => item.source === 'rule')
  assert.ok(rejected, 'expected a book the hard rules rejected')
  assert.equal(rejected.statusHistory.length, 1)
  assert.equal(rejected.statusHistory[0].to, 'rejected')
  assert.equal(rejected.statusHistory[0].source, 'rule')
  const pending = summary.items.find((item) => item.status === 'pending')
  assert.equal(pending.statusHistory.length, 1)
  assert.equal(pending.statusHistory[0].to, 'pending')
})

test('a manual override keeps the model verdict and appends to the trail', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  const summary = await runToCompletion(tool, { batch_size: 5 })
  const passed = summary.items.find((item) => item.source === 'ai' && item.status === 'passed')
  assert.ok(passed, 'expected a book the model passed')
  await tool.execute({ action: 'set_status', book_id: passed.id, status: 'rejected' }, {})
  const after = await tool.execute({ action: 'results' }, {})
  const book = after.items.find((item) => item.id === passed.id)
  assert.equal(book.status, 'rejected')
  assert.equal(book.source, 'manual')
  // The model's own verdict is still there.
  assert.equal(book.autoStatus, 'passed')
  assert.equal(book.autoReason, '符合采购范围')
  // import → model verdict → manual override
  assert.equal(book.statusHistory.length, 3)
  assert.equal(book.statusHistory[1].from, 'pending')
  assert.equal(book.statusHistory[1].to, 'passed')
  assert.equal(book.statusHistory[1].source, 'ai')
  assert.equal(book.statusHistory[2].from, 'passed')
  assert.equal(book.statusHistory[2].to, 'rejected')
  assert.equal(book.statusHistory[2].source, 'manual')
})

test('the feedback counters report the manual rejections of the pass list', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  const summary = await runToCompletion(tool, { batch_size: 5 })
  const passed = summary.items.filter((item) => item.source === 'ai' && item.status === 'passed')
  assert.ok(passed.length > 0)
  await tool.execute({ action: 'set_status', book_id: passed[0].id, status: 'rejected' }, {})
  const after = await tool.execute({ action: 'status' }, {})
  assert.equal(after.feedback.aiPassed, passed.length)
  assert.equal(after.feedback.manualRejected, 1)
  assert.equal(after.feedback.reviewed, 1)
  assert.ok(after.feedback.manualRejectionRate > 0)
  assert.ok(after.feedback.manualRejectionRate <= 1)
})

test('the feedback counters group rejections by the rule they cite', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  const summary = await runToCompletion(tool, { batch_size: 5 })
  const cited = summary.feedback.ruleHits.find((entry) => entry.name === '内容规则第 24 条')
  assert.ok(cited, 'expected the cited content rule in the hit list')
  assert.ok(cited.count > 0)
  const hardRule = summary.feedback.ruleHits.find((entry) => entry.name.includes('图书页码') || entry.name.includes('规则二'))
  assert.ok(hardRule, 'expected the hard rule rejections in the hit list')
})

test('the history archive keeps the rule set version and the feedback counters', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  await runToCompletion(tool, { batch_size: 5 })
  const listed = await tool.execute({ action: 'history' }, {})
  const entry = listed.entries[0]
  assert.ok(entry, 'expected one stored list')
  const { readFile } = await import('node:fs/promises')
  const record = JSON.parse(await readFile(join(process.env.DSH_HOME, 'book-select', 'history', `${entry.id}.json`), 'utf8'))
  assert.equal(record.rulesVersion, 1)
  assert.equal(record.rulesSource, 'file')
  assert.ok(record.feedback)
  assert.ok(Array.isArray(record.items[0].statusHistory))
})
