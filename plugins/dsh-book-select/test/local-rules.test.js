import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'bs-local-'))
process.env.DSH_HOME = HOME

const {
  activeRuleSet,
  backupRulesPath,
  baseRuleSet,
  hasLocalBackup,
  invalidateRuleSet,
  localRulesPath,
  localRulesSummary,
  readLocalRules,
  rollbackLocalRules,
  writeLocalRules,
} = await import('../lib/localrules.js')

const logger = { warn() {} }

/** Start every case from a clean data directory. */
function clearLocal() {
  rmSync(localRulesPath(), { force: true })
  rmSync(backupRulesPath(), { force: true })
  invalidateRuleSet()
}

function localRuleSet(version) {
  return {
    version,
    baseVersion: 1,
    updatedAt: '2026-11-29T00:00:00.000Z',
    author: '馆员',
    note: '测试',
    changes: [],
    params: { minPages: 20, maxPrice: 500, reprintWords: ['影印'] },
    whitelist: ['人民文学出版社'],
    keywords: ['风水'],
    classRules: [{ code: 'I', text: '只保留白名单出版社的文学作品' }],
    contentRules: [{ n: 1, text: '所有年鉴、地方志' }],
  }
}

test('no local file means the base rules are used', () => {
  clearLocal()
  const active = activeRuleSet(logger)
  assert.notEqual(active.source, 'local')
})

test('writing the local rules creates the file and reports the path', () => {
  clearLocal()
  const result = writeLocalRules(localRuleSet(1), logger)
  assert.equal(result.path, localRulesPath())
  assert.equal(existsSync(localRulesPath()), true)
  const stored = readLocalRules(logger)
  assert.equal(stored.version, 1)
  assert.equal(stored.source, 'local')
})

test('writing the local rules backs up the previous version', () => {
  clearLocal()
  writeLocalRules(localRuleSet(1), logger)
  writeLocalRules(localRuleSet(2), logger)
  assert.equal(hasLocalBackup(), true)
  const backup = JSON.parse(readFileSync(backupRulesPath(), 'utf8'))
  assert.equal(backup.version, 1)
})

test('rollback restores the previous version', () => {
  clearLocal()
  writeLocalRules(localRuleSet(1), logger)
  writeLocalRules(localRuleSet(2), logger)
  assert.equal(rollbackLocalRules(logger), true)
  assert.equal(readLocalRules(logger).version, 1)
})

test('a broken local file falls back to the base rules', () => {
  clearLocal()
  writeFileSync(localRulesPath(), '{ not json', 'utf8')
  assert.equal(readLocalRules(logger), null)
  invalidateRuleSet()
  assert.notEqual(activeRuleSet(logger).source, 'local')
})

test('the summary reports the base version and whether it is current', () => {
  clearLocal()
  writeLocalRules(localRuleSet(3), logger)
  writeLocalRules(localRuleSet(4), logger)
  invalidateRuleSet()
  const active = activeRuleSet(logger)
  const base = baseRuleSet(logger)
  const summary = localRulesSummary(active, base)
  assert.equal(summary.source, 'local')
  assert.equal(summary.baseVersion, 1)
  assert.equal(summary.baseVersionCurrent, base.version === 1)
  assert.equal(summary.hasBackup, true)
})

test('invalidating the cache reloads the file', () => {
  clearLocal()
  assert.notEqual(activeRuleSet(logger).source, 'local')
  writeLocalRules(localRuleSet(4), logger)
  invalidateRuleSet()
  assert.equal(activeRuleSet(logger).source, 'local')
})
