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

test('the rules panel no longer carries the human feedback card', () => {
  assert.ok(!/t\('feedbackTitle'\)/.test(source))
  assert.ok(!/feedback\.manualRejectionRate/.test(source))
  assert.ok(!/t\('feedbackRuleHits'\)/.test(source))
  assert.ok(!/summary\?\.feedback/.test(source))
})

test('the rules panel lists the filed proposals and can review them', () => {
  assert.ok(/t\('proposalsTitle'\)/.test(source))
  assert.ok(/visibleProposals\.map\(\(proposal\)/.test(source))
  assert.ok(/decideProposal\(proposal\.id, 'accepted'\)/.test(source))
  assert.ok(/decideProposal\(proposal\.id, 'rejected'\)/.test(source))
  assert.ok(/t\('proposalPatch'\)/.test(source))
})

test('a proposal is filed with the books the librarian ticked', () => {
  assert.ok(/t\('proposalFile'\)/.test(source))
  assert.ok(/call\('proposeRule', \{/.test(source))
  assert.ok(/const bookIds = Object\.keys\(evidence\)/.test(source))
  assert.ok(/call\('decideProposal', \{ sessionId, id, decision, comment: '' \}\)/.test(source))
})

test('the proposal form offers the four kinds', () => {
  assert.ok(/exclude-type/.test(source))
  assert.ok(/loosen/.test(source))
  assert.ok(/param/.test(source))
  assert.ok(/priority/.test(source))
})

test('the book table has an evidence column with a tick box', () => {
  assert.ok(/className: 'bsx-evidence-cell'/.test(source))
  assert.ok(/className: 'bsx-evidence-box'/.test(source))
  assert.ok(/type: 'checkbox'/.test(source))
  assert.ok(/checked: evidence\[item\.id\] === true/.test(source))
  assert.ok(/onChange: \(\) => toggleEvidence\(item\.id\)/.test(source))
  assert.ok(/t\('evidenceCol'\)|evidenceCol/.test(source))
})

test('the evidence column header can select or clear the page', () => {
  assert.ok(/t\('evidencePickPage'\)/.test(source))
  assert.ok(/t\('evidenceClear'\)/.test(source))
  assert.ok(/onClick: \(\) => togglePageEvidence\(pageIds\)/.test(source))
})

test('filing a proposal needs evidence and clears the ticks afterwards', () => {
  assert.ok(/t\('proposalEvidenceNone'\)/.test(source))
  assert.ok(/t\('proposalEvidenceSelected', \{ count: evidenceCount \}\)/.test(source))
  assert.ok(/disabled: evidenceCount === 0/.test(source))
  assert.ok(/disabled: proposalText\.trim\(\) === '' \|\| evidenceCount === 0/.test(source))
  assert.ok(/setEvidence\(\{\}\)/.test(source))
})

test('a proposal shows its evidence with the verdict of each book', () => {
  assert.ok(/t\('proposalEvidenceCount', \{ count: evidenceCount \}\)/.test(source))
  assert.ok(/proposal\.evidence\?\.details/.test(source))
  assert.ok(/entry\.reason/.test(source))
})

test('a long evidence list can be folded away', () => {
  assert.ok(/proposalExpanded\[proposal\.id\] === true/.test(source))
  assert.ok(/t\('proposalShowAll', \{ count: evidenceCount \}\)/.test(source))
  assert.ok(/t\('proposalShowLess'\)/.test(source))
})

test('each proposal kind carries its own mark and tint', () => {
  assert.ok(/PROPOSAL_KIND_ICON = \{/.test(source))
  assert.ok(/className: `bsx-proposal-kind \$\{proposal\.kind/.test(source))
  assert.ok(/\.bsx-proposal-kind\.exclude-type/.test(source))
  assert.ok(/\.bsx-proposal-kind\.loosen/.test(source))
  assert.ok(/\.bsx-proposal-kind\.param/.test(source))
  assert.ok(/\.bsx-proposal-kind\.priority/.test(source))
})

test('a title is only wrapped in 《》 once', () => {
  assert.ok(/const quoteTitle = \(title\) =>/.test(source))
  assert.ok(/text\.startsWith\('《'\) \? text : `《\$\{text\}》`/.test(source))
  assert.ok(/quoteTitle\(entry\.title\)/.test(source))
  assert.ok(/quoteTitle\(title\)/.test(source))
})

test('a long evidence list stops at a readable number and says so', () => {
  assert.ok(/const EVIDENCE_SHOWN_MAX = 50/.test(source))
  assert.ok(/Math\.min\(total, EVIDENCE_SHOWN_MAX\)/.test(source))
  assert.ok(/t\('proposalEvidenceMore', \{ count: hiddenCount \}\)/.test(source))
})

test('an old proposal filed with the whole filter says so', () => {
  assert.ok(/t\('proposalEvidenceLegacy'\)/.test(source))
  assert.ok(/details\.length === 0 && titles\.length > 0/.test(source))
})

test('a proposal can be withdrawn', () => {
  assert.ok(/t\('proposalWithdraw'\)/.test(source))
  assert.ok(/t\('proposalWithdrawConfirm'\)/.test(source))
  assert.ok(/call\('deleteProposal', \{ sessionId, id \}\)/.test(source))
  assert.ok(/setNotice\(t\('proposalWithdrawn'\)\)/.test(source))
})

test('the candidate area filters by status', () => {
  assert.ok(/const PROPOSAL_FILTERS = \[/.test(source))
  assert.ok(/proposalFilter === 'all'/.test(source))
  assert.ok(/proposals\.filter\(\(entry\) => filter\.id === 'all' \|\| entry\.status === filter\.id\)/.test(source))
  assert.ok(/label: 'proposalFilterAll'/.test(source))
})

test('filing the same proposal twice says it updated the old one', () => {
  assert.ok(/value\?\.updated === true \? t\('proposalUpdated'\) : t\('proposalFiled'\)/.test(source))
})

test('an empty candidate area explains which filter hides the proposals', () => {
  assert.ok(/t\('proposalsFilteredEmpty', \{/.test(source))
  assert.ok(/t\('proposalsShowAll'\)/.test(source))
  assert.ok(/onClick: \(\) => setProposalFilter\('all'\)/.test(source))
  assert.ok(/proposals\.length === 0/.test(source))
})

test('decided proposals stay visible instead of disappearing from the area', () => {
  assert.ok(/setProposalFilter\(decision === 'accepted' \? 'accepted' : decision === 'rejected' \? 'rejected' : 'pending'\)/.test(source))
  assert.ok(/filterAutoTuned\.current/.test(source))
  assert.ok(/!list\.some\(\(entry\) => entry\.status === 'pending'\)/.test(source))
})
