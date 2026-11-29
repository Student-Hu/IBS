import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Point the plugin's folders at a scratch directory before the module captures
// them at import time.
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'bs-proposals-'))

const { apply } = await import('../index.js')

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

/**
 * Start a test with an empty proposal list — the proposals live in one file
 * for the whole DSH home, so a test that counts them needs a clean slate.
 * @returns {Promise<void>} resolves when the file is emptied.
 */
async function clearProposals() {
  const dir = join(process.env.DSH_HOME, 'book-select')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'proposals.json'), JSON.stringify({ updatedAt: new Date().toISOString(), proposals: [] }), 'utf8')
}

test('a proposal without evidence is refused', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await tool.execute({ action: 'sample' }, {})
  await assert.rejects(
    () => tool.execute({ action: 'propose_rule', proposal_kind: 'exclude-type', text: '排除讲星座的书' }, {}),
    /提案必须带证据/,
  )
})

test('a proposal without a kind or a text is refused', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  await assert.rejects(
    () => tool.execute({ action: 'propose_rule', proposal_kind: 'nope', text: 'x', book_ids: [id] }, {}),
    /不支持的提案类型/,
  )
  await assert.rejects(
    () => tool.execute({ action: 'propose_rule', proposal_kind: 'exclude-type', text: '  ', book_ids: [id] }, {}),
    /请写清楚这条提案/,
  )
})

test('a filed proposal keeps its evidence and profile', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await clearProposals()
  const summary = await tool.execute({ action: 'sample' }, {})
  const ids = summary.items.slice(0, 3).map((item) => item.id)
  const filed = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'exclude-type',
    text: '排除所有讲星座运势的书',
    book_ids: ids,
    author: '馆员',
  }, {})
  assert.equal(filed.proposals.length, 1)
  const proposal = filed.proposal
  assert.equal(proposal.kind, 'exclude-type')
  assert.equal(proposal.status, 'pending')
  assert.equal(proposal.evidence.bookIds.length, 3)
  assert.equal(proposal.evidence.titles.length, 3)
  assert.equal(proposal.profile.count, 3)
  assert.equal(proposal.ruleSetVersion, 1)
})

test('the proposals are written next to the history', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await clearProposals()
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  await tool.execute({ action: 'propose_rule', proposal_kind: 'loosen', text: '放宽 I 类白名单', book_ids: [id] }, {})
  const stored = JSON.parse(await readFile(join(process.env.DSH_HOME, 'book-select', 'proposals.json'), 'utf8'))
  assert.ok(Array.isArray(stored.proposals))
  assert.equal(stored.proposals.length, 1)
  assert.equal(stored.proposals[0].kind, 'loosen')
})

test('accepting a proposal returns a patch and leaves the rule set alone', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  const filed = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'exclude-type',
    text: '排除所有讲星座运势的书',
    book_ids: [id],
  }, {})
  const decided = await tool.execute({
    action: 'decide_proposal',
    proposal_id: filed.proposal.id,
    decision: 'accepted',
    comment: '同意，纳入下一版规则集',
  }, {})
  assert.equal(decided.proposal.status, 'accepted')
  assert.ok(decided.patch.includes('排除所有讲星座运势的书'))
  assert.ok(decided.patch.includes('contentRules'))
  // The plugin never edits the rule set itself.
  const rules = await tool.execute({ action: 'rules' }, {})
  assert.equal(rules.ruleSet.version, 1)
  assert.equal(rules.ruleSet.contentRules, 24)
})

test('rejecting a proposal records the comment and returns no patch', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  const filed = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'param',
    text: '价格上限放宽到 600',
    book_ids: [id],
  }, {})
  const decided = await tool.execute({
    action: 'decide_proposal',
    proposal_id: filed.proposal.id,
    decision: 'rejected',
    comment: '本年度预算不支持',
  }, {})
  assert.equal(decided.proposal.status, 'rejected')
  assert.equal(decided.proposal.decision.comment, '本年度预算不支持')
  assert.equal(decided.patch, '')
})

test('reviewing an unknown proposal reports it', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await assert.rejects(
    () => tool.execute({ action: 'decide_proposal', proposal_id: 'prop-nope', decision: 'accepted' }, {}),
    /找不到提案/,
  )
})

test('the evidence carries the verdict of every book it points at', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await clearProposals()
  const summary = await tool.execute({ action: 'sample' }, {})
  const ids = summary.items.slice(0, 3).map((item) => item.id)
  const filed = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'exclude-type',
    text: '这几本都该退掉',
    book_ids: ids,
  }, {})
  const details = filed.proposal.evidence.details
  assert.equal(details.length, 3)
  for (const entry of details) {
    assert.equal(typeof entry.id, 'string')
    assert.equal(typeof entry.title, 'string')
    assert.equal(typeof entry.status, 'string')
    assert.equal(typeof entry.reason, 'string')
    assert.equal(typeof entry.source, 'string')
  }
  assert.ok(ids.includes(details[0].id))
})

test('a proposal cannot carry an endless list of evidence', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  const many = Array.from({ length: 201 }, () => id)
  await assert.rejects(
    () => tool.execute({ action: 'propose_rule', proposal_kind: 'exclude-type', text: '太多了', book_ids: many }, {}),
    /一次最多 200 本证据/,
  )
})

test('the patch quotes a title that already carries 《》 only once', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  const filed = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'exclude-type',
    text: '排除这类书',
    book_ids: [id],
  }, {})
  // The patch must not write 《《…》》.
  const decided = await tool.execute({
    action: 'decide_proposal',
    proposal_id: filed.proposal.id,
    decision: 'accepted',
  }, {})
  assert.ok(!decided.patch.includes('《《'))
})

test('filing the same idea twice updates the pending proposal', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await clearProposals()
  const summary = await tool.execute({ action: 'sample' }, {})
  const first = summary.items.slice(0, 2).map((item) => item.id)
  const second = summary.items.slice(2, 4).map((item) => item.id)
  const filed = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'exclude-type',
    text: '排除区块链政务类书',
    book_ids: first,
  }, {})
  assert.equal(filed.updated, false)
  const again = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'exclude-type',
    text: '排除区块链政务类书',
    book_ids: second,
  }, {})
  // One card, not two: the pending proposal now carries the new evidence.
  assert.equal(again.updated, true)
  assert.equal(again.proposals.length, 1)
  assert.equal(again.proposal.id, filed.proposal.id)
  assert.deepEqual(again.proposal.evidence.bookIds, second)
})

test('a different text is a different proposal', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await clearProposals()
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  await tool.execute({ action: 'propose_rule', proposal_kind: 'exclude-type', text: '排除甲类书', book_ids: [id] }, {})
  await tool.execute({ action: 'propose_rule', proposal_kind: 'exclude-type', text: '排除乙类书', book_ids: [id] }, {})
  const listed = await tool.execute({ action: 'proposals' }, {})
  assert.equal(listed.proposals.length, 2)
})

test('a withdrawn proposal leaves the candidate area', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await clearProposals()
  const summary = await tool.execute({ action: 'sample' }, {})
  const id = summary.items[0].id
  const filed = await tool.execute({
    action: 'propose_rule',
    proposal_kind: 'exclude-type',
    text: '这条要撤回',
    book_ids: [id],
  }, {})
  const removed = await tool.execute({ action: 'delete_proposal', proposal_id: filed.proposal.id }, {})
  assert.equal(removed.proposals.length, 0)
  assert.equal(removed.removed.id, filed.proposal.id)
  const stored = JSON.parse(await readFile(join(process.env.DSH_HOME, 'book-select', 'proposals.json'), 'utf8'))
  assert.equal(stored.proposals.length, 0)
})

test('withdrawing an unknown proposal reports it', async () => {
  const { tools } = makeCtx()
  const tool = tools[0]
  await assert.rejects(
    () => tool.execute({ action: 'delete_proposal', proposal_id: 'prop-nope' }, {}),
    /找不到提案/,
  )
})
