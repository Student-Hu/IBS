/**
 * Ask the model for a rule-change plan.
 *
 * A librarian files a proposal with evidence; the model turns that proposal
 * into a small set of structured changes against the rule set. The plan is
 * checked by `lib/ruleplan.js` before anything is shown or written, so an
 * out-of-order or unsupported change never reaches the rule set.
 */
import { completeText } from './screening.js'
import { validateOperation } from './ruleplan.js'

/** Temperature for the planning call: a touch above zero, so the model may reason. */
const PLAN_TEMPERATURE = 0.2

/** Token budget for one planning call. */
const PLAN_MAX_TOKENS = 3_000

/**
 * Build the prompt that asks the model for a rule-change plan.
 * @param {object} ruleSet - the rule set the changes would land on.
 * @param {object[]} proposals - the proposals to plan for.
 * @returns {{system: string, user: string}} the prompt.
 */
export function buildPlanPrompt(ruleSet, proposals) {
  const params = ruleSet?.params ?? {}
  const classLines = (ruleSet?.classRules ?? []).map((rule) => `${rule.code}类：${rule.text}`)
  const contentLines = (ruleSet?.contentRules ?? []).map((rule) => `${rule.n}. ${rule.text}`)
  const system = `你是图书馆选书规则的维护助手。馆员提出了一条问题（提案），并附上了相关书目作为证据。你的任务是把这条提案翻译成对筛选规则的具体改动。

# 允许的改动类型（只能用这四种）
- addContentRule：新增一条内容排除规则，参数 {op:"addContentRule", text:"规则原文", reason:"依据"}。
- setParam：调整阈值参数，参数 {op:"setParam", name:"minPages"|"maxPrice"|"reprintWords", value:数值或字符串数组, reason:"依据"}。
- addWhitelist：把一家出版社加入 I 类白名单，参数 {op:"addWhitelist", name:"出版社名称", reason:"依据"}。
- editClassRule：改写某条分类号规则的措辞，参数 {op:"editClassRule", code:"现有分类号", text:"新措辞", reason:"依据"}。

# 不允许的改动
不允许删除规则、不允许修改已有内容排除规则的编号、不允许改关键词表、不允许新增未列出的改动类型。没有证据支持的想法不要写进来。

# 当前生效的规则集
阈值：页数下限 ${params.minPages ?? '未知'}，价格上限 ${params.maxPrice ?? '未知'}，影印词 ${JSON.stringify(params.reprintWords ?? [])}。
白名单：${(ruleSet?.whitelist ?? []).join('、') || '（空）'}

分类号规则：
${classLines.join('\n')}

内容排除规则：
${contentLines.join('\n')}

# 输出格式
只输出一个 JSON 对象，不要代码块围栏，不要任何解释文字，形如：
{"analysis":"为什么这样改，一两句话","operations":[{"op":"addContentRule","text":"…","reason":"…"}]}
analysis 用中文说明判断依据；operations 里每一条都要写 reason，指向具体证据。`
  const blocks = (Array.isArray(proposals) ? proposals : []).map((proposal) => {
    const evidence = proposal?.evidence ?? {}
    const details = Array.isArray(evidence.details) ? evidence.details : []
    const books = details.length > 0
      ? details.map((entry) => `- 《${entry.title}》｜判定：${entry.status}｜依据：${entry.reason || '（无）'}`).join('\n')
      : (Array.isArray(evidence.titles) ? evidence.titles : []).map((title) => `- 《${title}》`).join('\n')
    const publishers = Array.isArray(proposal?.profile?.publishers)
      ? proposal.profile.publishers.map((entry) => `${entry.name}×${entry.count}`).join('、')
      : ''
    return [
      `提案 ${proposal?.id ?? ''}（类型 ${proposal?.kind ?? ''}，提出人 ${proposal?.author ?? ''}）`,
      `内容：${proposal?.text ?? ''}`,
      books === '' ? '证据：（无）' : `证据书目：\n${books}`,
      publishers === '' ? '' : `证据出版社分布：${publishers}`,
    ].filter((line) => line !== '').join('\n')
  })
  const user = blocks.join('\n\n')
  return { system, user }
}

/**
 * Parse the model's answer into a plan object.
 * @param {string} text - the model's raw text.
 * @returns {object} the parsed plan.
 */
export function parsePlanJson(text) {
  const cleaned = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new Error('模型没有给出可解析的规则改动方案。')
  }
  let parsed
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    throw new Error('模型没有给出可解析的规则改动方案。')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.operations)) {
    throw new Error('模型没有给出可解析的规则改动方案。')
  }
  return parsed
}

/**
 * Ask the model for a rule-change plan and check every proposed change.
 * @param {object} ctx - plugin context.
 * @param {{proposals: object[], ruleSet: object, signal?: AbortSignal}} options - what to plan for.
 * @returns {Promise<{analysis: string, operations: object[], rejected: {op: object, reason: string}[]}>}
 */
export async function analyzeProposals(ctx, options) {
  const proposals = Array.isArray(options?.proposals) ? options.proposals : []
  const ruleSet = options?.ruleSet
  if (proposals.length === 0) throw new Error('没有要分析的提案。')
  const prompt = buildPlanPrompt(ruleSet, proposals)
  const text = await completeText(ctx, {
    system: prompt.system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
    temperature: PLAN_TEMPERATURE,
    maxTokens: PLAN_MAX_TOKENS,
    signal: options?.signal,
  })
  const parsed = parsePlanJson(text)
  const operations = []
  const rejected = []
  for (const raw of parsed.operations) {
    const verdict = validateOperation(raw, ruleSet)
    if (verdict.ok) operations.push(verdict.op)
    else rejected.push({ op: raw, reason: verdict.reason })
  }
  return {
    analysis: String(parsed.analysis ?? ''),
    operations,
    rejected,
  }
}
