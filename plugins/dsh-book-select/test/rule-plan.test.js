import test from 'node:test'
import assert from 'node:assert/strict'
import { applyOperations, describeOperations, validateOperation } from '../lib/ruleplan.js'

const RULE_SET = {
  version: 1,
  baseVersion: 1,
  updatedAt: '',
  author: '',
  note: '',
  changes: [],
  params: { minPages: 20, maxPrice: 500, reprintWords: ['影印'] },
  whitelist: ['人民文学出版社'],
  keywords: ['风水'],
  classRules: [{ code: 'I', text: '只保留白名单出版社的文学作品' }],
  contentRules: [{ n: 1, text: '所有年鉴、地方志' }, { n: 2, text: '论文集' }],
}

test('adds a content rule with the next number', () => {
  const result = applyOperations(RULE_SET, [
    { op: 'addContentRule', text: '数字治理类图书', reason: '证据支持' },
  ])
  assert.equal(result.applied.length, 1)
  assert.equal(result.rejected.length, 0)
  const rules = result.ruleSet.contentRules
  assert.equal(rules.length, 3)
  assert.equal(rules[2].n, 3)
  assert.equal(rules[2].text, '数字治理类图书')
})

test('rejects an unknown operation', () => {
  const result = applyOperations(RULE_SET, [{ op: 'removeContentRule', n: 1 }])
  assert.equal(result.applied.length, 0)
  assert.equal(result.rejected.length, 1)
  assert.match(result.rejected[0].reason, /不支持的改动类型/)
})

test('rejects a parameter outside the allowed names', () => {
  const result = applyOperations(RULE_SET, [{ op: 'setParam', name: 'minWords', value: 3 }])
  assert.equal(result.applied.length, 0)
  assert.match(result.rejected[0].reason, /参数名/)
})

test('rejects a negative price', () => {
  const result = applyOperations(RULE_SET, [{ op: 'setParam', name: 'maxPrice', value: -1 }])
  assert.equal(result.applied.length, 0)
  assert.match(result.rejected[0].reason, /不能为负/)
})

test('rejects a whitelist name that is already listed', () => {
  const result = applyOperations(RULE_SET, [{ op: 'addWhitelist', name: '人民文学出版社' }])
  assert.equal(result.applied.length, 0)
  assert.match(result.rejected[0].reason, /已经在白名单/)
})

test('rejects a class rule code that does not exist', () => {
  const result = applyOperations(RULE_SET, [{ op: 'editClassRule', code: 'Z', text: '随便改写' }])
  assert.equal(result.applied.length, 0)
  assert.match(result.rejected[0].reason, /不存在/)
})

test('rejects a class rule text that is identical', () => {
  const result = applyOperations(RULE_SET, [
    { op: 'editClassRule', code: 'I', text: '只保留白名单出版社的文学作品' },
  ])
  assert.equal(result.applied.length, 0)
  assert.match(result.rejected[0].reason, /与现有措辞相同/)
})

test('leaves the input rule set untouched', () => {
  applyOperations(RULE_SET, [
    { op: 'addContentRule', text: '数字治理类图书' },
    { op: 'addWhitelist', name: '某某出版社' },
    { op: 'setParam', name: 'maxPrice', value: 300 },
  ])
  assert.equal(RULE_SET.contentRules.length, 2)
  assert.equal(RULE_SET.whitelist.length, 1)
  assert.equal(RULE_SET.params.maxPrice, 500)
})

test('describes the change in words', () => {
  const described = describeOperations(RULE_SET, [{ op: 'setParam', name: 'maxPrice', value: 300 }])
  assert.equal(described.applied.length, 1)
  assert.match(described.applied[0].label, /价格上限/)
  assert.match(described.applied[0].before, /500/)
  assert.match(described.applied[0].after, /300/)
})

test('validates a single operation without touching anything', () => {
  const ok = validateOperation({ op: 'addContentRule', text: '数字治理类图书' }, RULE_SET)
  assert.equal(ok.ok, true)
  const bad = validateOperation({ op: 'addContentRule', text: '  ' }, RULE_SET)
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /规则文本/)
})
