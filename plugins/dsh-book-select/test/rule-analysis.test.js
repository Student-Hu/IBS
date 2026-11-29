import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeProposals, buildPlanPrompt, parsePlanJson } from '../lib/ruleanalysis.js'

const RULE_SET = {
  version: 1,
  baseVersion: 1,
  params: { minPages: 20, maxPrice: 500, reprintWords: ['影印'] },
  whitelist: ['人民文学出版社'],
  keywords: ['风水'],
  classRules: [{ code: 'I', text: '只保留白名单出版社的文学作品' }],
  contentRules: [{ n: 1, text: '所有年鉴、地方志' }],
}

const PROPOSAL = {
  id: 'prop-1',
  kind: 'exclude-type',
  text: '过滤掉区块链政务类型书籍',
  author: '馆员',
  evidence: {
    bookIds: ['b1'],
    titles: ['基于区块链的政务服务可信化技术研究'],
    details: [{ id: 'b1', title: '基于区块链的政务服务可信化技术研究', status: 'passed', reason: '属于数字治理与技术治理交叉研究', source: 'ai' }],
  },
  profile: { publishers: [{ name: '北京邮电大学出版社', count: 1 }] },
}

function fakeCtx(payload) {
  return {
    get(name) {
      if (name === 'llm') {
        return {
          async *stream() {
            yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
  }
}

test('builds a prompt that lists the allowed operations', () => {
  const prompt = buildPlanPrompt(RULE_SET, [PROPOSAL])
  for (const op of ['addContentRule', 'setParam', 'addWhitelist', 'editClassRule']) {
    assert.ok(prompt.system.includes(op), `system should mention ${op}`)
  }
  assert.ok(prompt.user.includes('过滤掉区块链政务类型书籍'))
  assert.ok(prompt.user.includes('基于区块链的政务服务可信化技术研究'))
})

test('parses the operations the model returns', async () => {
  const plan = await analyzeProposals(fakeCtx({
    analysis: '现有规则没覆盖这类交叉研究',
    operations: [{ op: 'addContentRule', text: '数字治理类图书', reason: '证据支持' }],
  }), { proposals: [PROPOSAL], ruleSet: RULE_SET })
  assert.equal(plan.analysis, '现有规则没覆盖这类交叉研究')
  assert.equal(plan.operations.length, 1)
  assert.equal(plan.operations[0].op, 'addContentRule')
  assert.equal(plan.rejected.length, 0)
})

test('drops an operation the rule set cannot take', async () => {
  const plan = await analyzeProposals(fakeCtx({
    analysis: '想改一个参数',
    operations: [{ op: 'setParam', name: 'foo', value: 1 }],
  }), { proposals: [PROPOSAL], ruleSet: RULE_SET })
  assert.equal(plan.operations.length, 0)
  assert.equal(plan.rejected.length, 1)
  assert.match(plan.rejected[0].reason, /参数名/)
})

test('reports a model that returns no json', async () => {
  await assert.rejects(
    analyzeProposals(fakeCtx({ text: '我觉得应该排除区块链类图书' }), { proposals: [PROPOSAL], ruleSet: RULE_SET }),
    /可解析/,
  )
})

test('the plan json parser rejects a body without an object', () => {
  assert.throws(() => parsePlanJson('没有 JSON'), /可解析/)
  assert.deepEqual(parsePlanJson('```json\n{"analysis":"好","operations":[]}\n```').analysis, '好')
})
