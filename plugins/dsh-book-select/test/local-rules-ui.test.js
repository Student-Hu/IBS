import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const source = await readFile(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

test('the rules panel shows the local rule overlay', () => {
  assert.ok(/t\('localRulesTitle'\)/.test(source))
  assert.ok(/localSummary\.source === 'local'/.test(source))
  assert.ok(/t\('localRulesVersion', \{ version: localSummary\.version \}\)/.test(source))
  assert.ok(/t\('localRulesChanges', \{ count: localSummary\.changesCount \}\)/.test(source))
  assert.ok(/t\('localRulesBaseOutdated'/.test(source))
})

test('the local overlay can be rolled back, rebuilt and located', () => {
  assert.ok(/call\('rollbackLocalRules', \{\}\)/.test(source))
  assert.ok(/call\('rebuildLocalRules', \{\}\)/.test(source))
  assert.ok(/call\('localRules', \{\}\)/.test(source))
  assert.ok(/t\('localRulesRollback'\)/.test(source))
  assert.ok(/t\('localRulesRebuild'\)/.test(source))
  assert.ok(/t\('localRulesCopyPath'\)/.test(source))
})

test('an accepted proposal can be turned into a change plan', () => {
  assert.ok(/t\('localPlanAsk'\)/.test(source))
  assert.ok(/call\('analyzeProposal', \{ sessionId, proposalIds: \[id\] \}\)/.test(source))
  assert.ok(/t\('localPlanBusy'\)/.test(source))
})

test('a change plan is shown as a diff before anything is written', () => {
  assert.ok(/t\('localPlanAnalysis'\)/.test(source))
  assert.ok(/t\('localPlanChanges'\)/.test(source))
  assert.ok(/plans\[proposal\.id\]\.diff\.map\(\(change, index\)/.test(source))
  assert.ok(/t\('localPlanRejected'\)/.test(source))
  assert.ok(/t\('localPlanNone'\)/.test(source))
})

test('only the librarian confirms a plan, and then the local rules change', () => {
  assert.ok(/call\('applyProposalPlan', \{/.test(source))
  assert.ok(/proposalId: id,/.test(source))
  assert.ok(/operations: plan\.operations,/.test(source))
  assert.ok(/t\('localPlanApply'\)/.test(source))
  assert.ok(/t\('localPlanDiscard'\)/.test(source))
  assert.ok(/t\('localRulesApplied'\)/.test(source))
})

test('the local layer keeps its own styles and no new colours', () => {
  assert.ok(/\.bsx-local-path \{/.test(source))
  assert.ok(/\.bsx-local-plan \{/.test(source))
  assert.ok(/\.bsx-local-change \{/.test(source))
  assert.ok(/\.bsx-local-warn \{/.test(source))
  const localBlock = source.split('.bsx-local-path {')[1]?.split('.bsx-local-rejected')[0] ?? ''
  assert.ok(!/color-mix\([^)]*transparent\)/.test(localBlock), '文字色不应混透明')
})
