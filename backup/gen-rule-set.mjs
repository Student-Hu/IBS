/**
 * Generate plugins/dsh-book-select/rules/rule-set.json from the rules that
 * live in lib/rules.js today. The class/content rule texts are parsed out of
 * the prompt verbatim, so the rendered prompt stays byte-identical.
 *
 *   node backup/gen-rule-set.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AI_RULES,
  BANNED_KEYWORDS,
  I_CLASS_WHITELIST,
} from '../plugins/dsh-book-select/lib/rules.js'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, '..', 'plugins', 'dsh-book-select', 'rules', 'rule-set.json')

const classBlock = AI_RULES.split('三、按分类号的内容判断规则\n\n')[1].split('\n\n四、')[0]
const contentBlock = AI_RULES
  .split('四、内容排除规则（大模型语义精准判断·满足任意一条即排除）\n\n')[1]
  .split('\n\n五、')[0]

const classRules = classBlock
  .split('\n')
  .map((line) => /^([A-Z])类：(.*)$/.exec(line))
  .filter(Boolean)
  .map((match) => ({ code: match[1], text: match[2] }))

const contentRules = contentBlock
  .split('\n')
  .map((line) => /^(\d+)\.\s(.*)$/.exec(line))
  .filter(Boolean)
  .map((match) => ({ n: Number(match[1]), text: match[2] }))

// The upstream workflow shipped two publishers inside one string, so the
// whitelist lookup never matched them. Split them apart and record the fix.
const whitelist = []
for (const name of I_CLASS_WHITELIST) {
  if (name.includes('、')) whitelist.push(...name.split('、'))
  else whitelist.push(name)
}

const ruleSet = {
  version: 1,
  updatedAt: '2026-11-29T00:00:00+08:00',
  author: 'dsh-book-select',
  note: '规则集 v1：把 lib/rules.js 里的内置规则搬到数据文件，团队共享、随版本发布。',
  changes: [
    {
      op: 'fix',
      target: 'whitelist',
      before: '青岛出版社、新世界出版社',
      after: ['青岛出版社', '新世界出版社'],
      note: '白名单里两家出版社挤在一个字符串里，全等比较永远匹配不上，会被「规则二-2」误杀；沿袭自原工作流 doc/extracted/预过滤.js:19。',
    },
  ],
  params: { minPages: 20, maxPrice: 500, reprintWords: ['影印'] },
  whitelist,
  keywords: BANNED_KEYWORDS,
  classRules,
  contentRules,
}

mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, `${JSON.stringify(ruleSet, null, 2)}\n`, 'utf8')
console.log('wrote', out)
console.log('class rules', classRules.length, 'content rules', contentRules.length)
console.log('whitelist', whitelist.length, 'keywords', BANNED_KEYWORDS.length)
