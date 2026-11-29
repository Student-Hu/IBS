import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'bs-host-'))
process.env.DSH_HOME = HOME

const { apply } = await import('../index.js')
const { invalidateRuleSet } = await import('../lib/localrules.js')
const hostSource = await import('node:fs').then((fs) => fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8'))

const PROPOSAL = {
  id: 'p1',
  kind: 'exclude-type',
  text: '过滤掉区块链政务类型书籍',
  evidence: { bookIds: ['b1'], titles: ['甲书'], details: [] },
  profile: {},
  author: '馆员',
  createdAt: '2026-11-29T00:00:00.000Z',
  status: 'accepted',
  decision: null,
  ruleSetVersion: 1,
}

/**
 * Mount the plugin against a fake host and keep the route handler.
 * @param {object} [plan] - the plan the fake model returns.
 * @returns {Function} the request handler of `/book-select/api`.
 */
function mountPlugin(plan) {
  let handler = null
  const ctx = {
    webServer: { register: (route) => { handler = route.handler } },
    tools: { register: () => {} },
    get: (name) => {
      if (name === 'webServer') return ctx.webServer
      if (name === 'tools') return ctx.tools
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'llm') {
        return {
          async *stream() {
            yield { type: 'text-delta', index: 0, text: JSON.stringify(plan ?? {}) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
    effect: (fn) => fn(),
    logger: { warn() {}, info() {}, error() {} },
  }
  apply(ctx)
  return handler
}

/**
 * A request the JSON route can read.
 * @param {string} url - the request path.
 * @param {object} body - the JSON body.
 * @returns {object} the fake request.
 */
function fakeRequest(url, body) {
  const payload = JSON.stringify(body ?? {})
  return {
    method: 'POST',
    url,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(payload, 'utf8')
    },
  }
}

/**
 * A response the JSON route can write.
 * @returns {object} the fake response.
 */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      this.headersSent = true
    },
    end(payload) {
      this.body = payload === undefined ? '' : Buffer.from(payload).toString('utf8')
    },
    destroy() {},
  }
}

/** Write a proposal so a plan has something to belong to. */
function fileProposal() {
  const path = join(HOME, 'book-select', 'proposals.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ updatedAt: '', proposals: [PROPOSAL] }), 'utf8')
}

/** Start every test from a clean slate: no local overlay, no backup. */
function clearLocal() {
  rmSync(join(HOME, 'book-select', 'local-rules.json'), { force: true })
  rmSync(join(HOME, 'book-select', 'local-rules.backup.json'), { force: true })
  invalidateRuleSet()
}

/**
 * @param {Function} handler - the route handler.
 * @param {string} url - the request path.
 * @param {object} [body] - the JSON body.
 * @returns {Promise<object>} the parsed response.
 */
async function post(handler, url, body) {
  const res = fakeResponse()
  await handler(fakeRequest(url, body), res)
  return { status: res.statusCode, body: JSON.parse(res.body) }
}

test('the local rules route reports the base rules when nothing is stored', async () => {
  clearLocal()
  const handler = mountPlugin()
  const answer = await post(handler, '/book-select/api/localRules')
  assert.equal(answer.status, 200)
  assert.notEqual(answer.body.value.source, 'local')
  assert.equal(answer.body.value.hasBackup, false)
})

test('applying a plan writes the local rules and bumps the version', async () => {
  clearLocal()
  fileProposal()
  const handler = mountPlugin()
  const answer = await post(handler, '/book-select/api/applyProposalPlan', {
    proposalId: 'p1',
    operations: [{ op: 'addContentRule', text: '数字治理类图书', reason: '证据支持' }],
    author: '馆员',
  })
  assert.equal(answer.status, 200)
  const summary = await post(handler, '/book-select/api/localRules')
  assert.equal(summary.body.value.source, 'local')
  assert.equal(summary.body.value.version, 2)
  assert.equal(summary.body.value.changesCount, 1)
  assert.equal(summary.body.value.contentRules, 25)
})

test('a plan with no valid operation is refused', async () => {
  fileProposal()
  const handler = mountPlugin()
  const answer = await post(handler, '/book-select/api/applyProposalPlan', {
    proposalId: 'p1',
    operations: [{ op: 'removeEverything' }],
  })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.ok, false)
})

test('rollback restores the previous local rules', async () => {
  clearLocal()
  fileProposal()
  const handler = mountPlugin()
  await post(handler, '/book-select/api/applyProposalPlan', {
    proposalId: 'p1',
    operations: [{ op: 'addContentRule', text: '第一条补充规则', reason: '证据支持' }],
  })
  await post(handler, '/book-select/api/applyProposalPlan', {
    proposalId: 'p1',
    operations: [{ op: 'addContentRule', text: '第二条补充规则', reason: '证据支持' }],
  })
  const before = await post(handler, '/book-select/api/localRules')
  assert.equal(before.body.value.version, 3)
  const answer = await post(handler, '/book-select/api/rollbackLocalRules')
  assert.equal(answer.status, 200)
  assert.equal(answer.body.value.local.version, 2)
})

test('the model can be asked for a plan', async () => {
  fileProposal()
  const handler = mountPlugin({
    analysis: '现有规则没覆盖这类交叉研究',
    operations: [{ op: 'addContentRule', text: '数字治理类图书', reason: '证据支持' }],
  })
  const answer = await post(handler, '/book-select/api/analyzeProposal', { proposalIds: ['p1'] })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.value.analysis, '现有规则没覆盖这类交叉研究')
  assert.equal(answer.body.value.operations.length, 1)
  assert.equal(answer.body.value.operations[0].text, '数字治理类图书')
})

test('the next screening prompt uses the local rules', async () => {
  clearLocal()
  fileProposal()
  const handler = mountPlugin()
  await post(handler, '/book-select/api/applyProposalPlan', {
    proposalId: 'p1',
    operations: [{ op: 'addContentRule', text: '数字治理类图书', reason: '证据支持' }],
  })
  const rules = await post(handler, '/book-select/api/rules')
  assert.ok(rules.body.value.aiPrompt.includes('数字治理类图书'))
})

test('the tool exposes no write operation', () => {
  const actionLine = hostSource.split('\n').find((line) => line.includes("enum: ['status'"))
  assert.ok(actionLine, '找不到工具的 action 枚举')
  for (const forbidden of ['apply_proposal_plan', 'rollback_local_rules', 'rebuild_local_rules']) {
    assert.equal(actionLine.includes(forbidden), false, `工具不应暴露 ${forbidden}`)
  }
  assert.ok(actionLine.includes("'local_rules'"))
  assert.ok(actionLine.includes("'analyze_proposal'"))
})
