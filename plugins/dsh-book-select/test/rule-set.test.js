import assert from 'node:assert/strict'
import test from 'node:test'

const {
  AI_RULES,
  SEED_RULE_SET,
  prefilterBook,
  prefilterBooks,
  countPrefilterHits,
} = await import('../lib/rules.js')
const { loadRuleSet, parseRuleSet, renderPrompt, ruleSetSummary } = await import('../lib/ruleset.js')

test('the built-in rule set renders the original prompt byte for byte', () => {
  assert.equal(renderPrompt(SEED_RULE_SET), AI_RULES)
})

test('the rule set file renders the original prompt byte for byte', () => {
  const ruleSet = loadRuleSet()
  assert.equal(ruleSet.source, 'file')
  assert.equal(renderPrompt(ruleSet), AI_RULES)
})

test('the rule set file keeps every rule the prompt spells out', () => {
  const summary = ruleSetSummary(loadRuleSet())
  assert.equal(summary.version, 1)
  assert.equal(summary.classRules, 9)
  assert.equal(summary.contentRules, 24)
  assert.equal(summary.whitelist, 16)
  assert.equal(summary.keywords, 56)
  assert.deepEqual(summary.params, { minPages: 20, maxPrice: 500, reprintWords: ['影印'] })
})

test('the rule set file documents the whitelist fix', () => {
  const ruleSet = loadRuleSet()
  const change = ruleSet.changes.find((entry) => entry.target === 'whitelist')
  assert.ok(change, 'expected a recorded whitelist change')
  assert.equal(change.op, 'fix')
  assert.ok(ruleSet.whitelist.includes('青岛出版社'))
  assert.ok(ruleSet.whitelist.includes('新世界出版社'))
})

test('an incomplete rule set falls back to the built-in rules', () => {
  const ruleSet = parseRuleSet('{}')
  assert.equal(ruleSet.classRules.length, 9)
  assert.equal(ruleSet.contentRules.length, 24)
  assert.equal(ruleSet.whitelist.length, 16)
  assert.equal(ruleSet.params.minPages, 20)
  assert.equal(ruleSet.params.maxPrice, 500)
})

test('a broken rule set file is rejected instead of half-applied', () => {
  assert.throws(() => parseRuleSet('{ not json'))
  assert.throws(() => parseRuleSet('[]'))
})

test('the rule set really drives the prompt', () => {
  const ruleSet = parseRuleSet({
    version: 2,
    contentRules: [{ n: 1, text: '排除所有讲星座运势的书' }],
  })
  const prompt = renderPrompt(ruleSet)
  assert.ok(prompt.includes('1. 排除所有讲星座运势的书'))
  assert.ok(!prompt.includes('排除所有论文集'))
  assert.ok(prompt.includes('五、关于"预筛提示"字段'))
})

test('the prefilter reads its thresholds from the rule set', () => {
  const ruleSet = parseRuleSet({ version: 3, params: { maxPrice: 300, minPages: 50 } })
  const book = { price: 400, pages: '300页', edition: '', cls: 'B', publisher: '科学出版社' }
  assert.equal(prefilterBook(book, ruleSet), '规则二-1：图书定价>300元')
  assert.equal(prefilterBook({ ...book, price: 100, pages: '30页' }, ruleSet), '图书页码小于50')
  assert.equal(prefilterBook({ ...book, price: 100 }, ruleSet), null)
})

test('the default thresholds keep the original wording', () => {
  const book = { price: 600, pages: '300页', edition: '', cls: 'B', publisher: '科学出版社' }
  assert.equal(prefilterBook(book), '规则二-1：图书定价>500元')
  assert.equal(prefilterBook({ ...book, price: 100, pages: '12页' }), '图书页码小于20')
})

test('the two publishers that shared one string now survive the prefilter', () => {
  const base = { price: 50, pages: '300页', edition: '', cls: 'I207' }
  assert.equal(prefilterBook({ ...base, publisher: '青岛出版社' }), null)
  assert.equal(prefilterBook({ ...base, publisher: '新世界出版社' }), null)
  assert.equal(prefilterBook({ ...base, publisher: '某野出版社' }), '规则二-2：I类分类号且出版社不在白名单')
})

test('the prefilter still counts hits per rule', () => {
  const books = [
    { price: 50, pages: '300页', edition: '', cls: 'B', publisher: '科学出版社', title: '甲', summary: '' },
    { price: 600, pages: '300页', edition: '', cls: 'B', publisher: '科学出版社', title: '乙', summary: '' },
    { price: 50, pages: '10页', edition: '', cls: 'B', publisher: '科学出版社', title: '丙', summary: '' },
    { price: 50, pages: '300页', edition: '影印版', cls: 'B', publisher: '科学出版社', title: '丁', summary: '' },
    { price: 50, pages: '300页', edition: '', cls: 'I207', publisher: '某野出版社', title: '戊', summary: '' },
  ]
  const counts = countPrefilterHits(books)
  assert.equal(counts.pages, 1)
  assert.equal(counts.price, 1)
  assert.equal(counts.reprint, 1)
  assert.equal(counts.literature, 1)
  const split = prefilterBooks(books)
  assert.equal(split.needsAI.length, 1)
  assert.equal(split.rejected.length, 4)
})
