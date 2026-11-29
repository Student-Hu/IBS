/**
 * Rule-set loader and prompt renderer.
 *
 * The screening policy lives in `rules/rule-set.json` so it can be reviewed in
 * the repository like any other document. `lib/rules.js` keeps the same rules
 * as the built-in seed; when the file cannot be read the plugin falls back to
 * it, and `renderPrompt(SEED_RULE_SET)` reproduces the original prompt byte
 * for byte.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  AI_RULES,
  CLASS_HEADER,
  CLASS_RULE_TEXTS,
  CONTENT_HEADER,
  CONTENT_RULE_TEXTS,
  SEED_RULE_SET,
  TAIL_HEADER,
} from './rules.js'

/** Absolute path of the rule-set document shipped with the package. */
export const RULE_SET_PATH = fileURLToPath(new URL('../rules/rule-set.json', import.meta.url))

/**
 * Split the built-in prompt into the three parts the rule set owns: the head
 * (sections 一/二), the class rules, and the content rules plus the tail
 * (section 五, the output contract).
 * @returns {{head: string, mid: string, tail: string}}
 */
function promptParts() {
  const classStart = AI_RULES.indexOf(CLASS_HEADER)
  const contentStart = AI_RULES.indexOf(CONTENT_HEADER)
  const tailStart = AI_RULES.indexOf(TAIL_HEADER)
  if (classStart < 0 || contentStart < 0 || tailStart < 0) {
    throw new Error('内置提示词缺少规则区块，无法渲染规则集')
  }
  return {
    head: AI_RULES.slice(0, classStart + CLASS_HEADER.length + 2),
    mid: AI_RULES.slice(contentStart - 2, contentStart + CONTENT_HEADER.length + 2),
    tail: AI_RULES.slice(tailStart - 2),
  }
}

/**
 * Normalize a parsed rule-set document: every list keeps its shape, missing
 * entries fall back to the built-in ones, and the parameter block keeps sane
 * numbers.
 * @param {unknown} raw - parsed JSON or the raw string.
 * @returns {object} a rule set with the same shape as {@link SEED_RULE_SET}.
 */
export function parseRuleSet(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('规则集必须是一个 JSON 对象')
  }
  const params = { ...SEED_RULE_SET.params, ...(data.params ?? {}) }
  params.minPages = Number(params.minPages)
  params.maxPrice = Number(params.maxPrice)
  if (!Number.isFinite(params.minPages) || params.minPages < 0) params.minPages = SEED_RULE_SET.params.minPages
  if (!Number.isFinite(params.maxPrice) || params.maxPrice < 0) params.maxPrice = SEED_RULE_SET.params.maxPrice
  if (!Array.isArray(params.reprintWords) || params.reprintWords.length === 0) {
    params.reprintWords = SEED_RULE_SET.params.reprintWords
  }
  const classRules = Array.isArray(data.classRules) && data.classRules.length > 0
    ? data.classRules
      .filter((rule) => rule && typeof rule.code === 'string' && typeof rule.text === 'string')
      .map((rule) => ({ code: rule.code.trim(), text: rule.text.trim() }))
    : CLASS_RULE_TEXTS
  const contentRules = Array.isArray(data.contentRules) && data.contentRules.length > 0
    ? data.contentRules
      .filter((rule) => rule && Number.isFinite(Number(rule.n)) && typeof rule.text === 'string')
      .map((rule) => ({ n: Number(rule.n), text: rule.text.trim() }))
    : CONTENT_RULE_TEXTS
  return {
    version: Number.isFinite(Number(data.version)) ? Number(data.version) : 0,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : '',
    author: typeof data.author === 'string' ? data.author : '',
    note: typeof data.note === 'string' ? data.note : '',
    changes: Array.isArray(data.changes) ? data.changes : [],
    params,
    whitelist: Array.isArray(data.whitelist) && data.whitelist.length > 0
      ? data.whitelist.map((name) => String(name).trim()).filter(Boolean)
      : SEED_RULE_SET.whitelist,
    keywords: Array.isArray(data.keywords) && data.keywords.length > 0
      ? data.keywords.map((word) => String(word).trim()).filter(Boolean)
      : SEED_RULE_SET.keywords,
    classRules,
    contentRules,
  }
}

/**
 * Read the rule-set document that ships with the package. A missing or broken
 * file is not fatal: the plugin keeps working with the built-in rules and says
 * so in the log.
 * @param {{warn?: Function}} [logger] - host logger.
 * @returns {object} the active rule set, with `source` set to 'file' or 'seed'.
 */
export function loadRuleSet(logger) {
  try {
    const text = readFileSync(RULE_SET_PATH, 'utf8')
    const ruleSet = parseRuleSet(text)
    ruleSet.source = 'file'
    ruleSet.path = RULE_SET_PATH
    return ruleSet
  } catch (error) {
    logger?.warn?.(`[book-select] 规则集读取失败（${error?.message ?? error}），已回退到内置规则`)
    return { ...SEED_RULE_SET, source: 'seed' }
  }
}

/**
 * Render the model prompt for a rule set. The class rules and the content
 * rules come from the rule set; everything else stays the built-in wording.
 * @param {object} [ruleSet] - active rule set; defaults to the built-in one.
 * @returns {string} the system prompt handed to the model.
 */
export function renderPrompt(ruleSet = SEED_RULE_SET) {
  const { head, mid, tail } = promptParts()
  const classLines = (ruleSet?.classRules ?? []).map((rule) => `${rule.code}类：${rule.text}`)
  const contentLines = (ruleSet?.contentRules ?? []).map((rule) => `${rule.n}. ${rule.text}`)
  return head + classLines.join('\n') + mid + contentLines.join('\n') + tail
}

/**
 * A short description of a rule set for the rules panel.
 * @param {object} ruleSet - active rule set.
 * @returns {object} version, counts and change log.
 */
export function ruleSetSummary(ruleSet) {
  return {
    version: ruleSet?.version ?? 0,
    updatedAt: ruleSet?.updatedAt ?? '',
    author: ruleSet?.author ?? '',
    note: ruleSet?.note ?? '',
    source: ruleSet?.source ?? 'seed',
    changes: Array.isArray(ruleSet?.changes) ? ruleSet.changes : [],
    classRules: ruleSet?.classRules?.length ?? 0,
    contentRules: ruleSet?.contentRules?.length ?? 0,
    keywords: ruleSet?.keywords?.length ?? 0,
    whitelist: ruleSet?.whitelist?.length ?? 0,
    params: ruleSet?.params ?? SEED_RULE_SET.params,
    promptChars: renderPrompt(ruleSet).length,
  }
}
