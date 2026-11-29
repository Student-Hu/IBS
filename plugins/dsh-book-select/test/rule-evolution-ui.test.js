import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const source = await readFile(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

test('the rules panel shows which rule set is in force', () => {
  assert.ok(/t\('ruleSetTitle'\)/.test(source))
  assert.ok(/rules\.ruleSet\?\.version/.test(source))
  assert.ok(/t\('ruleSetChanges'\)/.test(source))
  assert.ok(/t\('ruleSetParams'/.test(source))
})

test('the rules panel shows the human feedback', () => {
  assert.ok(/t\('feedbackTitle'\)/.test(source))
  assert.ok(/feedback\.manualRejectionRate/.test(source))
  assert.ok(/t\('feedbackRuleHits'\)/.test(source))
  assert.ok(/feedback\.ruleHits/.test(source))
  assert.ok(/const feedback = summary\?\.feedback \?\? null/.test(source))
})

test('the rules panel lists the filed proposals and can review them', () => {
  assert.ok(/t\('proposalsTitle'\)/.test(source))
  assert.ok(/proposals\.map\(\(proposal\)/.test(source))
  assert.ok(/decideProposal\(proposal\.id, 'accepted'\)/.test(source))
  assert.ok(/decideProposal\(proposal\.id, 'rejected'\)/.test(source))
  assert.ok(/t\('proposalPatch'\)/.test(source))
})

test('a proposal is filed with the books the filter shows', () => {
  assert.ok(/t\('proposalFile'\)/.test(source))
  assert.ok(/call\('proposeRule', \{/.test(source))
  assert.ok(/bookIds,/.test(source))
  assert.ok(/call\('decideProposal', \{ sessionId, id, decision, comment: '' \}\)/.test(source))
})

test('the proposal form offers the four kinds', () => {
  assert.ok(/exclude-type/.test(source))
  assert.ok(/loosen/.test(source))
  assert.ok(/param/.test(source))
  assert.ok(/priority/.test(source))
})
