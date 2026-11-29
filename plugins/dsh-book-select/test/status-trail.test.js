import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Point the history folder at a scratch directory before the plugin module
// captures it at import time.
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'bs-trail-'))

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

/**
 * Read the stored list of the current run from the history folder.
 *
 * The archive is written in the background, so the file may not be on disk yet
 * (or may still hold the previous state); poll until it matches.
 * @param {object} tool - the registered tool.
 * @param {string} historyId - the id of the current list.
 * @param {(record: object) => boolean} [ready] - what to wait for.
 * @returns {Promise<object>} the archive record.
 */
async function readArchive(tool, historyId, ready = () => true) {
  const file = join(process.env.DSH_HOME, 'book-select', 'history', `${historyId}.json`)
  for (let i = 0; i < 100; i++) {
    try {
      const record = JSON.parse(await readFile(file, 'utf8'))
      if (ready(record)) return record
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`archive ${historyId} never became ready`)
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
  const record = await readArchive(tool, summary.historyId, (stored) => stored.items.length > 0)
  const rejected = record.items.find((item) => item.source === 'rule')
  assert.ok(rejected, 'expected a book the hard rules rejected')
  assert.equal(rejected.statusHistory.length, 1)
  assert.equal(rejected.statusHistory[0].to, 'rejected')
  assert.equal(rejected.statusHistory[0].source, 'rule')
  const pending = record.items.find((item) => item.status === 'pending')
  assert.equal(pending.statusHistory.length, 1)
  assert.equal(pending.statusHistory[0].to, 'pending')
})

test('a manual override keeps the model verdict and appends to the trail', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  const sampled = await tool.execute({ action: 'sample' }, {})
  const summary = await runToCompletion(tool, { batch_size: 5 })
  const passed = summary.items.find((item) => item.source === 'ai' && item.status === 'passed')
  assert.ok(passed, 'expected a book the model passed')
  await tool.execute({ action: 'set_status', book_id: passed.id, status: 'rejected' }, {})
  const record = await readArchive(tool, sampled.historyId, (stored) =>
    stored.items.some((item) => item.id === passed.id && item.source === 'manual'))
  const book = record.items.find((item) => item.id === passed.id)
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

test('the history archive keeps the rule set version', async () => {
  const { tools } = makeCtx(mixedModel())
  const tool = tools[0]
  const summary = await tool.execute({ action: 'sample' }, {})
  await runToCompletion(tool, { batch_size: 5 })
  const record = await readArchive(tool, summary.historyId, (stored) => stored.job?.running === false)
  assert.equal(record.rulesVersion, 1)
  assert.equal(record.rulesSource, 'file')
  assert.ok(Array.isArray(record.items[0].statusHistory))
})
