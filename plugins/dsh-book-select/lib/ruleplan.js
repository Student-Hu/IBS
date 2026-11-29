/**
 * Rule-change operations: validate, apply, describe.
 *
 * The model may only propose a small set of changes to the screening policy.
 * This module is the gate: it decides whether a proposed change is legal
 * against the current rule set, applies the legal ones to a copy of the rule
 * set, and turns them into a human-readable before/after for the panel.
 *
 * Nothing here touches the file system — the host owns writing.
 */

/** The change types a model plan may use. */
export const ALLOWED_OPS = ['addContentRule', 'setParam', 'addWhitelist', 'editClassRule']

/** The threshold parameters a plan may change, with their Chinese labels. */
const PARAM_LABELS = {
  minPages: '页数下限',
  maxPrice: '价格上限',
  reprintWords: '影印词',
}

/** Longest rule text a plan may introduce. */
const MAX_RULE_TEXT = 200

/**
 * @param {unknown} value
 * @returns {string} the trimmed string, or '' for anything that is not one.
 */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Check one proposed change against the rule set it would be applied to.
 * @param {object} op - the proposed change.
 * @param {object} ruleSet - the rule set the change would land on.
 * @returns {{ok: true, op: object} | {ok: false, reason: string}} the verdict.
 */
export function validateOperation(op, ruleSet) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) {
    return { ok: false, reason: '改动必须是一个对象。' }
  }
  const kind = String(op.op ?? '').trim()
  if (!ALLOWED_OPS.includes(kind)) {
    return { ok: false, reason: `不支持的改动类型：${kind || '未知'}` }
  }
  if (kind === 'addContentRule') {
    const text = textOf(op.text)
    if (text === '' || text.length > MAX_RULE_TEXT) {
      return { ok: false, reason: `新增排除规则需要 1–${MAX_RULE_TEXT} 字的规则文本` }
    }
    return { ok: true, op: { op: kind, text, reason: textOf(op.reason) } }
  }
  if (kind === 'setParam') {
    const name = String(op.name ?? '').trim()
    if (!Object.hasOwn(PARAM_LABELS, name)) {
      return { ok: false, reason: '参数名只能是页数下限、价格上限或影印词' }
    }
    if (name === 'reprintWords') {
      const words = Array.isArray(op.value) ? op.value.map((word) => textOf(word)).filter(Boolean) : []
      if (words.length === 0) return { ok: false, reason: '影印词必须是非空的字符串数组' }
      return { ok: true, op: { op: kind, name, value: words, reason: textOf(op.reason) } }
    }
    const value = Number(op.value)
    if (!Number.isFinite(value)) return { ok: false, reason: `${PARAM_LABELS[name]}必须是数字` }
    if (value < 0) return { ok: false, reason: `${PARAM_LABELS[name]}不能为负` }
    return { ok: true, op: { op: kind, name, value, reason: textOf(op.reason) } }
  }
  if (kind === 'addWhitelist') {
    const name = textOf(op.name)
    if (name === '' || name.length > 40) return { ok: false, reason: '出版社名称不能为空' }
    const current = Array.isArray(ruleSet?.whitelist) ? ruleSet.whitelist : []
    if (current.includes(name)) return { ok: false, reason: '这家出版社已经在白名单里' }
    return { ok: true, op: { op: kind, name, reason: textOf(op.reason) } }
  }
  const code = String(op.code ?? '').trim()
  const rules = Array.isArray(ruleSet?.classRules) ? ruleSet.classRules : []
  const existing = rules.find((rule) => rule.code === code)
  if (existing === undefined) return { ok: false, reason: `分类号规则 ${code || '(空)'} 不存在` }
  const text = textOf(op.text)
  if (text === '' || text.length > MAX_RULE_TEXT) {
    return { ok: false, reason: `分类号规则需要 1–${MAX_RULE_TEXT} 字的新措辞` }
  }
  if (text === existing.text) return { ok: false, reason: '与现有措辞相同，没有改动' }
  return { ok: true, op: { op: kind, code, text, reason: textOf(op.reason) } }
}

/**
 * Copy a rule set so the caller never sees its own object change.
 * @param {object} ruleSet
 * @returns {object} a shallow copy with fresh arrays.
 */
function copyRuleSet(ruleSet) {
  return {
    ...ruleSet,
    params: { ...(ruleSet?.params ?? {}) },
    whitelist: [...(ruleSet?.whitelist ?? [])],
    keywords: [...(ruleSet?.keywords ?? [])],
    classRules: (ruleSet?.classRules ?? []).map((rule) => ({ ...rule })),
    contentRules: (ruleSet?.contentRules ?? []).map((rule) => ({ ...rule })),
    changes: [...(ruleSet?.changes ?? [])],
  }
}

/**
 * Apply proposed changes to a copy of the rule set.
 * @param {object} ruleSet - the rule set to change.
 * @param {object[]} operations - proposed changes.
 * @returns {{ruleSet: object, applied: object[], rejected: {op: object, reason: string}[]}}
 */
export function applyOperations(ruleSet, operations) {
  const next = copyRuleSet(ruleSet)
  const applied = []
  const rejected = []
  for (const raw of Array.isArray(operations) ? operations : []) {
    const verdict = validateOperation(raw, next)
    if (!verdict.ok) {
      rejected.push({ op: raw, reason: verdict.reason })
      continue
    }
    const op = verdict.op
    if (op.op === 'addContentRule') {
      const numbers = next.contentRules.map((rule) => Number(rule.n) || 0)
      const n = (numbers.length === 0 ? 0 : Math.max(...numbers)) + 1
      next.contentRules.push({ n, text: op.text })
      applied.push({
        op,
        label: '新增内容排除规则',
        before: `内容排除规则 ${next.contentRules.length - 1} 条`,
        after: `内容排除规则 ${next.contentRules.length} 条：${op.text}`,
      })
      continue
    }
    if (op.op === 'setParam') {
      const before = Array.isArray(next.params[op.name])
        ? next.params[op.name].join('、')
        : String(next.params[op.name] ?? '')
      next.params[op.name] = op.value
      const after = Array.isArray(op.value) ? op.value.join('、') : String(op.value)
      applied.push({ op, label: PARAM_LABELS[op.name], before, after })
      continue
    }
    if (op.op === 'addWhitelist') {
      next.whitelist.push(op.name)
      applied.push({
        op,
        label: '白名单',
        before: `白名单 ${next.whitelist.length - 1} 家`,
        after: `白名单 ${next.whitelist.length} 家：${op.name}`,
      })
      continue
    }
    const index = next.classRules.findIndex((rule) => rule.code === op.code)
    const before = next.classRules[index].text
    next.classRules[index].text = op.text
    applied.push({ op, label: `分类号规则 ${op.code}`, before, after: op.text })
  }
  return { ruleSet: next, applied, rejected }
}

/**
 * Describe proposed changes without keeping the result, for the panel to show
 * a librarian before anything is written.
 * @param {object} ruleSet - the rule set the changes would land on.
 * @param {object[]} operations - proposed changes.
 * @returns {{applied: {label: string, before: string, after: string}[], rejected: {reason: string}[]}}
 */
export function describeOperations(ruleSet, operations) {
  const { applied, rejected } = applyOperations(ruleSet, operations)
  return {
    applied: applied.map((entry) => ({
      label: entry.label,
      before: entry.before,
      after: entry.after,
      op: entry.op,
    })),
    rejected: rejected.map((entry) => ({ reason: entry.reason, op: entry.op })),
  }
}
