/**
 * The local rule set.
 *
 * `rules/rule-set.json` ships with the package and stays the baseline. A
 * librarian who wants a different policy does not edit the repository: the
 * plugin writes a same-shaped document to `$DSH_HOME/book-select/local-rules.json`
 * and that document wins. The previous version is kept as
 * `local-rules.backup.json` so a bad change can be rolled back.
 *
 * A broken or unreadable local file is never fatal — the plugin falls back to
 * the baseline rules and says so in the log.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadRuleSet, parseRuleSet } from './ruleset.js'

/** File names inside the plugin's data directory. */
const LOCAL_FILE = 'local-rules.json'
const BACKUP_FILE = 'local-rules.backup.json'

/**
 * The directory the plugin keeps its data in.
 * @returns {string} `$DSH_HOME/book-select`.
 */
function dataDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'book-select')
}

/**
 * @returns {string} absolute path of the local rule set.
 */
export function localRulesPath() {
  return join(dataDir(), LOCAL_FILE)
}

/**
 * @returns {string} absolute path of the previous local rule set.
 */
export function backupRulesPath() {
  return join(dataDir(), BACKUP_FILE)
}

/** The active rule set and the baseline, cached until something invalidates them. */
let cachedActive = null
let cachedActiveStamp = null
let cachedBase = null

/**
 * A cheap fingerprint of the local rule file on disk.
 *
 * The cache has to notice edits made outside this process — the librarian
 * editing `local-rules.json` by hand, or another process writing it — because
 * reloading the plugin does not reset a module-level variable. Comparing the
 * file's modification time and size is enough.
 * @returns {string} a stamp that changes whenever the file changes.
 */
function localFileStamp() {
  try {
    const stat = statSync(localRulesPath())
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return 'missing'
  }
}

/**
 * Drop the cached rule sets, so the next read sees what is on disk.
 * @returns {void}
 */
export function invalidateRuleSet() {
  cachedActive = null
  cachedActiveStamp = null
  cachedBase = null
}

/**
 * Read the local rule set.
 * @param {{warn?: Function}} [logger] - host logger.
 * @returns {object | null} the local rule set, or null when there is none or it is broken.
 */
export function readLocalRules(logger) {
  const path = localRulesPath()
  if (!existsSync(path)) return null
  try {
    const text = readFileSync(path, 'utf8')
    const ruleSet = parseRuleSet(text)
    const raw = JSON.parse(text)
    ruleSet.source = 'local'
    ruleSet.path = path
    ruleSet.baseVersion = Number.isFinite(Number(raw?.baseVersion)) ? Number(raw.baseVersion) : 0
    return ruleSet
  } catch (error) {
    logger?.warn?.(`[book-select] 本地规则集读取失败（${error?.message ?? error}），已回退到内置规则`)
    return null
  }
}

/**
 * Write the local rule set, keeping the previous version as a backup.
 *
 * The new document is written to a temporary file and moved into place, so a
 * failed write cannot leave a half-written rule set behind.
 * @param {object} ruleSet - the rule set to store.
 * @param {{warn?: Function}} [logger] - host logger.
 * @returns {{path: string, backupPath: string | null}} where the files are.
 */
export function writeLocalRules(ruleSet, logger) {
  const path = localRulesPath()
  const backup = backupRulesPath()
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path)) copyFileSync(path, backup)
  const record = { ...ruleSet }
  delete record.source
  delete record.path
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
  invalidateRuleSet()
  return { path, backupPath: existsSync(backup) ? backup : null }
}

/**
 * Restore the previous local rule set.
 * @param {{warn?: Function}} [logger] - host logger.
 * @returns {boolean} whether a backup was restored.
 */
export function rollbackLocalRules(logger) {
  const path = localRulesPath()
  const backup = backupRulesPath()
  if (!existsSync(backup)) return false
  copyFileSync(backup, path)
  invalidateRuleSet()
  return true
}

/**
 * @returns {boolean} whether a previous local rule set is kept.
 */
export function hasLocalBackup() {
  return existsSync(backupRulesPath())
}

/**
 * The rule set every decision reads from: the local one when it is readable,
 * the packaged baseline otherwise.
 * @param {{warn?: Function}} [logger] - host logger.
 * @returns {object} the active rule set.
 */
export function activeRuleSet(logger) {
  const stamp = localFileStamp()
  if (cachedActive === null || stamp !== cachedActiveStamp) {
    cachedActive = readLocalRules(logger) ?? loadRuleSet(logger)
    cachedActiveStamp = stamp
  }
  return cachedActive
}

/**
 * The packaged baseline rule set.
 * @param {{warn?: Function}} [logger] - host logger.
 * @returns {object} the baseline rule set.
 */
export function baseRuleSet(logger) {
  if (cachedBase === null) cachedBase = loadRuleSet(logger)
  return cachedBase
}

/**
 * A short description of the local layer for the rules panel.
 * @param {object} active - the active rule set.
 * @param {object} base - the packaged baseline rule set.
 * @returns {object} what the panel shows about the local layer.
 */
export function localRulesSummary(active, base) {
  const isLocal = active?.source === 'local'
  const baseVersion = isLocal ? (active.baseVersion ?? 0) : (base?.version ?? 0)
  return {
    source: active?.source ?? 'seed',
    version: active?.version ?? 0,
    baseVersion,
    baseVersionCurrent: (base?.version ?? 0) === baseVersion,
    baseVersionNumber: base?.version ?? 0,
    path: isLocal ? (active.path ?? localRulesPath()) : localRulesPath(),
    exists: isLocal,
    hasBackup: hasLocalBackup(),
    updatedAt: active?.updatedAt ?? '',
    author: active?.author ?? '',
    changesCount: Array.isArray(active?.changes) ? active.changes.length : 0,
    contentRules: active?.contentRules?.length ?? 0,
    classRules: active?.classRules?.length ?? 0,
    whitelist: active?.whitelist?.length ?? 0,
    params: active?.params ?? {},
  }
}
