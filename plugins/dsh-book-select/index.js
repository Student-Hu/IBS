/**
 * Book-selection workbench — host half.
 *
 * Responsibilities:
 * - keep one screening session per conversation (imported books, statuses, job);
 * - expose it to the browser view through a small JSON route at
 *   `/book-select/api/*` (the view has no other channel to the Host);
 * - run batches through {@link screenBatch} so a run can be cancelled and
 *   resumed like the workflow's breakpoint check;
 * - register `book_select` so the same operations are reachable from the model.
 *
 * The operations are implemented once below and shared by both entry points.
 */

import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  CLASS_RULES,
  CONTENT_RULES,
  I_CLASS_WHITELIST,
  BANNED_KEYWORDS,
  PREFILTER_RULES,
  countPrefilterHits,
} from './lib/rules.js'
import { importBooks, sampleBooks } from './lib/parse.js'
import { renderPrompt, ruleSetSummary } from './lib/ruleset.js'
import {
  activeRuleSet,
  baseRuleSet,
  invalidateRuleSet,
  localRulesSummary,
  readLocalRules,
  rollbackLocalRules as rollbackLocalRuleFile,
  writeLocalRules,
} from './lib/localrules.js'
import { analyzeProposals } from './lib/ruleanalysis.js'
import { applyOperations, describeOperations } from './lib/ruleplan.js'
import { createCooldownGate, runPool, splitBatches } from './lib/scheduler.js'
import { answerDesignQuestion, modelLabel, normalizeNo, screenBatch } from './lib/screening.js'
import { buildXlsx } from './lib/xlsx.js'

/**
 * The rule set in force: the user's local overlay when it exists, otherwise the
 * baseline shipped with the plugin.
 * @param {object} [ctx] - plugin context, for the logger.
 * @returns {object} the rule set every decision reads from.
 */
function ruleSetOf(ctx) {
  return activeRuleSet(ctx?.logger)
}

/** Loader identity (must equal the package name). */
export const name = 'dsh-book-select'

/**
 * Services the plugin mounts with. Every `ctx.get(name)` below must appear here:
 * this Cordis declares dependencies as an array, so an undeclared service read
 * fails activation instead of resolving to `undefined`.
 */
export const inject = ['webServer', 'tools', 'connection', 'llm', 'agentDefaultModel']

/** Route prefix owned by this plugin. */
const ROUTE = '/book-select/api'

/** Hard ceiling on one session's book count, to keep the view responsive. */
const MAX_BOOKS = 5_000

/** Batch-size bounds accepted from the UI. */
const BATCH_MIN = 5
const BATCH_MAX = 40
const BATCH_DEFAULT = 15

/** How many batches may be screened at the same time. */
const CONCURRENCY_MIN = 1
const CONCURRENCY_MAX = 6
const CONCURRENCY_DEFAULT = 6

/** Ceilings for one Excel export request, so a huge list cannot exhaust memory. */
const EXPORT_MAX_ROWS = 20_000
const EXPORT_MAX_COLUMNS = 200

/**
 * Where finished lists are kept between restarts: one JSON file per import,
 * written when books arrive and again after every judged batch.
 */
const HISTORY_DIR = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'book-select', 'history')

/** How many past lists stay on disk. */
const HISTORY_LIMIT = 40

/** History ids double as file names, so only harmless characters are allowed. */
const HISTORY_ID_RE = /^[A-Za-z0-9._-]{1,80}$/

/**
 * Where rule proposals live: one file next to the history, holding every
 * candidate a librarian has filed.
 */
const PROPOSAL_DIR = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'book-select')
const PROPOSAL_FILE = join(PROPOSAL_DIR, 'proposals.json')

/** What a proposal asks for. */
const PROPOSAL_KINDS = ['exclude-type', 'loosen', 'param', 'priority']

/** How long a proposal's text may be. */
const PROPOSAL_TEXT_MAX = 500

/** How many books one proposal may point at. */
const PROPOSAL_EVIDENCE_MAX = 200

/** How many evidence books keep their verdict details. */
const PROPOSAL_DETAIL_MAX = 50

/** An error that maps onto a specific HTTP status for the JSON route. */
class RequestError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * Read and parse a JSON request body.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @param {number} limit - maximum accepted body size in bytes.
 * @returns {Promise<object>} the parsed body (`{}` for an empty body).
 */
async function readJsonBody(req, limit = 8 * 1024 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new RequestError(413, 'payload-too-large', '请求体过大：一次最多导入 8 MB 的书目数据。')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new RequestError(400, 'invalid-json', '请求体不是合法 JSON。')
  }
}

/** Write one JSON response. */
function writeJson(res, status, body) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/** Write the `{ok:true,value}` envelope the client expects. */
function writeOk(res, value) {
  writeJson(res, 200, { ok: true, value })
}

/** Write an error envelope, mapping unknown failures to 500. */
function writeError(res, error) {
  if (error instanceof RequestError) {
    writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  writeJson(res, 500, { ok: false, error: { code: 'internal', message: error?.message ?? String(error) } })
}

/** Clamp a batch size into the accepted range. */
function clampBatch(value) {
  const size = Number.isFinite(Number(value)) ? Math.round(Number(value)) : BATCH_DEFAULT
  return Math.min(BATCH_MAX, Math.max(BATCH_MIN, size))
}

/** Clamp a concurrency into the accepted range. */
function clampConcurrency(value) {
  const count = Number.isFinite(Number(value)) ? Math.round(Number(value)) : CONCURRENCY_DEFAULT
  return Math.min(CONCURRENCY_MAX, Math.max(CONCURRENCY_MIN, count))
}

/** Token fields the panel adds up; anything else is ignored. */
const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']

/**
 * Add one provider usage report to a running total.
 *
 * The `llm` service reports usage per call, so a batch that was split or
 * retried contributes several reports; the panel wants one number per batch
 * and one for the whole run.
 * @param {object|null} target - the total so far.
 * @param {object} usage - one usage report.
 * @returns {object|null} the new total.
 */
function addUsage(target, usage) {
  if (usage === null || usage === undefined || typeof usage !== 'object') return target
  const total = target === null || target === undefined ? {} : { ...target }
  for (const field of USAGE_FIELDS) {
    const value = usage[field]
    if (typeof value === 'number' && Number.isFinite(value)) total[field] = (total[field] ?? 0) + value
  }
  return total
}

/** New history id: ISO time first so the directory sorts chronologically. */
function newHistoryId() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

/** Absolute path of one history file. */
function historyFile(id) {
  return join(HISTORY_DIR, `${id}.json`)
}

/** Empty state for one conversation. */
function createState(key) {
  return {
    key,
    items: [],
    revision: 1,
    job: null,
    abort: null,
    options: { batchSize: BATCH_DEFAULT, concurrency: CONCURRENCY_DEFAULT },
    lastError: null,
    note: '',
    filename: '',
    historyId: '',
    importedAt: null,
    stats: null,
    columns: [],
  }
}

/** Count books per status. */
function countsOf(items) {
  const counts = { total: items.length, pending: 0, passed: 0, rejected: 0, review: 0, failed: 0, ruleRejected: 0, aiJudged: 0 }
  for (const item of items) {
    if (item.status in counts) counts[item.status]++
    if (item.source === 'rule') counts.ruleRejected++
    else if (item.source === 'ai' && item.status !== 'failed') counts.aiJudged++
  }
  return counts
}

/**
 * The serialisable summary the view polls while a run is active.
 * @param {object} state - the session state.
 * @param {object|null} ctx - plugin context, for the model label.
 * @returns {object} summary without items.
 */
function summaryOf(state, ctx) {
  const ruleSet = ruleSetOf(ctx)
  return {
    revision: state.revision,
    counts: countsOf(state.items),
    hits: state.items.length === 0 ? null : countPrefilterHits(state.items, ruleSet),
    job: state.job,
    options: state.options,
    lastError: state.lastError,
    note: state.note,
    filename: state.filename ?? '',
    historyId: state.historyId ?? '',
    importedAt: state.importedAt,
    columns: state.columns ?? [],
    model: ctx === null ? null : modelLabel(ctx),
    // Which rule set decided this list: the version travels with the verdicts
    // so a later run can be compared against the rules that produced it.
    rules: ruleSetSummary(ruleSet),
  }
}

/** Public projection of one book for the table. */
function bookOf(item) {
  return {
    id: item.id,
    no: item.no,
    title: item.title,
    price: item.price,
    publisher: item.publisher,
    isbn: item.isbn,
    author: item.author,
    year: item.year,
    cls: item.cls,
    summary: item.summary,
    edition: item.edition,
    pages: item.pages,
    hint: item.hint ?? '',
    // Untouched source cells, aligned with the import's `columns`, so an export
    // carries every original field rather than the eleven the rules inspect.
    cells: Array.isArray(item.cells) ? item.cells : [],
    status: item.status,
    reason: item.reason,
    source: item.source,
    // The librarian's own remark on this book: free text, independent of the
    // verdict, written by hand and kept with the record.
    note: item.note ?? '',
  }
}

/**
 * Write a status change onto a book and keep the trail.
 *
 * Every change is appended to `statusHistory`, and the automatic verdict is
 * preserved: a manual override replaces what the panel shows, but the model's
 * own answer stays available so its accuracy can be measured afterwards.
 * @param {object} book - the book to change.
 * @param {string} status - the new status.
 * @param {string} source - who decided: 'rule', 'ai' or 'manual'.
 * @param {string} reason - why.
 * @param {{keepAuto?: boolean}} [options] - set keepAuto to also record the
 *   previous verdict as the automatic one.
 */
function setBookStatus(book, status, source, reason, options = {}) {
  const previous = { status: book.status, source: book.source, reason: book.reason }
  if (options.keepAuto === true && (book.autoStatus === undefined || book.autoStatus === null)) {
    book.autoStatus = previous.status ?? null
    book.autoReason = previous.reason ?? ''
  }
  book.status = status
  book.source = source
  book.reason = reason
  if (!Array.isArray(book.statusHistory)) book.statusHistory = []
  book.statusHistory.push({
    at: new Date().toISOString(),
    from: previous.status ?? null,
    to: status,
    source,
    reason,
  })
}

/**
 * Put one model verdict onto its input book. Matching tries 序号 first (the
 * contract's key) then 题名, and ignores entries that match nothing or repeat.
 * @param {object[]} batch - the batch sent to the model.
 * @param {{passed: object[], rejected: object[], review: object[]}} outcome - decoded verdicts.
 */
function applyOutcome(batch, outcome) {
  // Queues, not single slots: a source table may repeat a 序号 (or leave the
  // column out, in which case row numbers are used), and each verdict must claim
  // a *different* book rather than overwriting the same one.
  const byNo = new Map()
  const byTitle = new Map()
  for (const book of batch) {
    const key = normalizeNo(book.no)
    const queue = byNo.get(key)
    if (queue === undefined) byNo.set(key, [book])
    else queue.push(book)
    byTitle.set(String(book.title).trim(), book)
  }
  const seen = new Set()
  const assign = (status) => (entry) => {
    const key = normalizeNo(entry.序号 ?? entry.no)
    let book = byNo.get(key)?.shift()
    if (book === undefined) book = byTitle.get(String(entry.题名 ?? entry.title ?? '').trim())
    if (book === undefined || seen.has(book.id)) return
    seen.add(book.id)
    const reason = status === 'passed'
      ? String(entry.通过理由 ?? '').trim()
      : status === 'rejected'
        ? String(entry.排除原因 ?? '').trim()
        : String(entry.待复审原因 ?? '').trim()
    // The model's own verdict, kept even when a human overrides it later.
    book.autoStatus = status
    book.autoReason = reason
    setBookStatus(book, status, 'ai', reason)
  }
  outcome.passed.forEach(assign('passed'))
  outcome.rejected.forEach(assign('rejected'))
  outcome.review.forEach(assign('review'))
  for (const book of batch) {
    if (seen.has(book.id)) continue
    setBookStatus(book, 'review', 'ai', '模型未给出判定，转入待复审')
  }
}

/**
 * Read every filed rule proposal.
 * @returns {Promise<object[]>} the proposals, newest first.
 */
async function readProposals() {
  try {
    const raw = JSON.parse(await readFile(PROPOSAL_FILE, 'utf8'))
    const list = Array.isArray(raw) ? raw : Array.isArray(raw.proposals) ? raw.proposals : []
    return list
  } catch {
    // No file yet, or an unreadable one: an empty list is the safe answer.
    return []
  }
}

/**
 * Write the proposals back to disk.
 * @param {object[]} list - the proposals.
 * @returns {Promise<void>} resolves when the file is written.
 */
async function writeProposals(list) {
  await mkdir(PROPOSAL_DIR, { recursive: true })
  await writeFile(
    PROPOSAL_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), proposals: list }, null, 2),
    'utf8',
  )
}

/**
 * Summarise the books a proposal points at: how many, which publishers, which
 * classes. The profile is what tells two proposals apart.
 * @param {object[]} books - the evidence books.
 * @returns {object} counts, top publishers and top classes.
 */
function profileOf(books) {
  const publishers = new Map()
  const classes = new Map()
  for (const book of books) {
    const publisher = String(book.publisher ?? '').trim()
    if (publisher !== '') publishers.set(publisher, (publishers.get(publisher) ?? 0) + 1)
    const cls = String(book.cls ?? '').trim().toUpperCase()
    if (cls !== '') classes.set(cls, (classes.get(cls) ?? 0) + 1)
  }
  const top = (map) => [...map.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 5)
    .map(([name, count]) => ({ name, count }))
  return { count: books.length, publishers: top(publishers), classes: top(classes) }
}

/**
 * Put a book title between 《》 — unless it already carries them, which the
 * imported lists often do.
 * @param {string} title - the raw title.
 * @returns {string} the quoted title.
 */
function quoteTitle(title) {
  const text = String(title ?? '').trim()
  if (text === '') return ''
  return text.startsWith('《') ? text : `《${text}》`
}

/**
 * Build the markdown patch a reviewer copies into the rule set file. The
 * plugin never edits the live rule set itself: the rule set is a document in
 * the repository, and changing it is a reviewed act.
 * @param {object} proposal - the accepted proposal.
 * @param {object} ruleSet - the rule set the proposal was filed against.
 * @returns {string} a markdown patch.
 */
function proposalPatch(proposal, ruleSet) {
  const kind = proposal.kind
  const heading = {
    'exclude-type': '新增内容排除规则',
    loosen: '放宽现有规则',
    param: '调整规则参数',
    priority: '调整出版社/分类号优先级',
  }[kind] ?? kind
  let suggestion = ''
  if (kind === 'exclude-type') {
    const next = Math.max(0, ...ruleSet.contentRules.map((rule) => rule.n)) + 1
    suggestion = `  "contentRules": [\n    ...现有 ${ruleSet.contentRules.length} 条,\n    { "n": ${next}, "text": ${JSON.stringify(proposal.text)} }\n  ]`
  } else if (kind === 'param') {
    suggestion = `  "params": { ...现有参数, "minPages": 20, "maxPrice": 500 }  // 按提案调整`
  } else if (kind === 'loosen') {
    suggestion = `  // 从现有规则中删去或放宽对应条目：${proposal.text}`
  } else {
    suggestion = `  // 调整 classRules / whitelist 中对应条目：${proposal.text}`
  }
  const details = proposal.evidence?.details ?? []
  const evidence = details.length > 0
    ? details.slice(0, 8).map((entry) => {
      const verdict = String(entry.reason ?? '').trim()
      return `${quoteTitle(entry.title)}${verdict === '' ? '' : `（${verdict}）`}`
    }).join('、')
    : (proposal.evidence?.titles ?? []).slice(0, 8).map((title) => quoteTitle(title)).join('、')
  return `# 规则提案 ${proposal.id}

- 类型：${kind}（${heading}）
- 提出时间：${proposal.createdAt}
- 证据：${proposal.evidence?.bookIds?.length ?? 0} 本${evidence === '' ? '' : `，例如 ${evidence}`}
- 证据画像：${(proposal.profile?.publishers ?? []).map((entry) => `${entry.name}×${entry.count}`).join('、') || '无'}

## 提案内容

${proposal.text}

## 建议改动（rules/rule-set.json）

\`\`\`json
${suggestion}
\`\`\`

## 审阅

- 状态：${proposal.status === 'accepted' ? '已采纳（待提交仓库）' : proposal.status === 'rejected' ? '已否决' : '待审阅'}
- 审阅意见：${proposal.decision?.comment ?? ''}
`
}

/**
 * Mount the plugin.
 * @param {object} ctx - plugin context.
 */
export function apply(ctx) {
  /** @type {Map<string, ReturnType<typeof createState>>} */
  const states = new Map()

  /** Resolve (or create) one conversation's state. */
  const stateFor = (sessionId) => {
    const key = String(sessionId ?? '').trim() || 'default'
    let state = states.get(key)
    if (state === undefined) {
      state = createState(key)
      states.set(key, state)
    }
    return state
  }

  /** Drop the oldest history files once the directory grows past the limit. */  const pruneHistory = async () => {
    try {
      const names = (await readdir(HISTORY_DIR)).filter((entry) => entry.endsWith('.json')).sort()
      const extra = names.slice(0, Math.max(0, names.length - HISTORY_LIMIT))
      for (const name of extra) await unlink(join(HISTORY_DIR, name))
    } catch {
      // No directory yet, or a file vanished: nothing to prune.
    }
  }

  /**
   * Serialises history writes. Parallel workers must not write the same file
   * at the same time — two interleaved writes would leave a corrupt JSON file.
   */
  let writeChain = Promise.resolve()

  /**
   * Write one list to disk. Called on import and after every judged batch, so a
   * crash mid-run still leaves the batches already judged on disk.
   * @param {object} state - the session state.
   */
  const writeHistory = async (state) => {
    if (state.items.length === 0) return
    try {
      if (typeof state.historyId !== 'string' || state.historyId === '') state.historyId = newHistoryId()
      const record = {
        id: state.historyId,
        filename: state.filename ?? '',
        note: state.note,
        importedAt: state.importedAt,
        updatedAt: new Date().toISOString(),
        columns: state.columns ?? [],
        stats: state.stats,
        job: state.job,
        counts: countsOf(state.items),
        items: state.items,
        // The rule set the verdicts were made with, so a later run can be
        // compared against the rules that produced them.
        rulesVersion: ruleSetOf(ctx).version ?? 0,
        rulesSource: ruleSetOf(ctx).source ?? 'seed',
      }
      await mkdir(HISTORY_DIR, { recursive: true })
      await writeFile(historyFile(state.historyId), JSON.stringify(record), 'utf8')
      await pruneHistory()
    } catch (error) {
      ctx.logger?.warn?.(`[book-select] 历史记录未保存：${error?.message ?? error}`)
    }
  }

  /**
   * Queue one history write behind the previous ones.
   * @param {object} state - the session state.
   * @returns {Promise<void>} resolves when this write is on disk.
   */
  const persist = (state) => {
    writeChain = writeChain.then(() => writeHistory(state))
    return writeChain
  }

  /** Read the history index: newest first, without the book rows. */
  const listHistory = async () => {
    let names = []
    try {
      names = (await readdir(HISTORY_DIR)).filter((entry) => entry.endsWith('.json')).sort().reverse()
    } catch {
      names = []
    }
    const entries = []
    for (const name of names.slice(0, HISTORY_LIMIT)) {
      try {
        const record = JSON.parse(await readFile(join(HISTORY_DIR, name), 'utf8'))
        const items = Array.isArray(record.items) ? record.items : []
        entries.push({
          id: record.id ?? name.replace(/\.json$/, ''),
          filename: record.filename || record.note || '导入记录',
          note: record.note ?? '',
          importedAt: record.importedAt ?? null,
          updatedAt: record.updatedAt ?? null,
          columns: Array.isArray(record.columns) ? record.columns : [],
          counts: record.counts ?? countsOf(items),
          total: items.length,
          job: record.job === null || record.job === undefined
            ? null
            : { ...record.job, running: false },
        })
      } catch {
        // Unreadable file: skip it rather than failing the whole list.
      }
    }
    return { entries, dir: HISTORY_DIR, limit: HISTORY_LIMIT }
  }

  /** Restore one stored list, verdicts included, into the live workbench. */
  const loadHistory = async (state, payload) => {
    const id = String(payload.id ?? '').trim()
    if (!HISTORY_ID_RE.test(id)) throw new RequestError(400, 'invalid-id', '历史记录编号无效。')
    let record
    try {
      record = JSON.parse(await readFile(historyFile(id), 'utf8'))
    } catch {
      throw new RequestError(404, 'history-not-found', `找不到历史记录：${id}`)
    }
    state.abort?.abort(new Error('载入历史记录替换了当前任务'))
    state.abort = null
    state.items = Array.isArray(record.items) ? record.items.map((item) => ({ ...item })) : []
    state.columns = Array.isArray(record.columns) ? record.columns : []
    state.stats = record.stats ?? null
    state.note = record.note ?? ''
    state.filename = record.filename ?? ''
    state.importedAt = record.importedAt ?? null
    state.historyId = record.id ?? id
    state.lastError = null
    state.job = record.job === null || record.job === undefined ? null : { ...record.job, running: false }
    state.revision++
    return { ...summaryOf(state, ctx), items: state.items.map(bookOf) }
  }

  /** Delete one stored list. */
  const deleteHistory = async (state, payload) => {
    const id = String(payload.id ?? '').trim()
    if (!HISTORY_ID_RE.test(id)) throw new RequestError(400, 'invalid-id', '历史记录编号无效。')
    try {
      await unlink(historyFile(id))
    } catch {
      throw new RequestError(404, 'history-not-found', `找不到历史记录：${id}`)
    }
    if (state.historyId === id) state.historyId = ''
    return listHistory()
  }

  /**
   * Replace the book list with a freshly imported one, keeping the previous job
   * out of the way.
   * @param {object} state - the session state.
   * @param {{books: object[], stats: object, note: string}} imported - import result.
   */
  const adoptImport = (state, imported) => {
    if (imported.books.length > MAX_BOOKS) {
      throw new RequestError(413, 'too-many-books', `一次最多导入 ${MAX_BOOKS} 条书目，请先拆分文件。`)
    }
    state.abort?.abort(new Error('新的导入替换了当前任务'))
    state.abort = null
    // The prefilter already decided some books; record that as the first step
    // of each book's trail.
    state.items = imported.books.map((book) => {
      const projected = bookOf(book)
      setBookStatus(projected, book.status ?? 'pending', book.source ?? '', book.reason ?? '')
      return projected
    })
    state.stats = imported.stats
    state.columns = Array.isArray(imported.stats?.columns) ? imported.stats.columns : []
    state.note = imported.note
    state.filename = String(imported.filename ?? '').trim()
    state.historyId = newHistoryId()
    state.importedAt = new Date().toISOString()
    state.lastError = null
    state.job = null
    state.revision++
    void persist(state)
    return state
  }

  /**
   * Start the screening job in the background: batches of one phase run
   * concurrently, per-batch isolation so one failure cannot abort the run.
   * @param {object} state - the session state.
   * @param {number} requestedBatch - requested batch size.
   * @param {number} requestedConcurrency - how many batches to screen at once.
   * @returns {object} the summary right after the job started.
   */
  const startRun = (state, requestedBatch, requestedConcurrency) => {
    if (state.job !== null && state.job.running) {
      throw new RequestError(409, 'busy', '已有判定任务在运行，请等待完成或先取消。')
    }
    // Only books without a verdict: a second run continues where the last one
    // stopped instead of re-judging (and re-billing) verdicts it already has.
    const pending = state.items.filter((item) => item.status === 'pending')
    // Books whose batch failed on the model side. Snapshotted before the run so
    // a batch that fails *now* is not retried in the same run — otherwise a dead
    // provider would be hammered twice and the retry could never settle.
    const retries = state.items.filter((item) => item.status === 'failed')
    if (pending.length === 0 && retries.length === 0) {
      throw new RequestError(400, 'no-pending', '没有待判定的图书：请先导入书目，或用「改判」把书改回「待判定」后重试。')
    }
    const size = clampBatch(requestedBatch ?? state.options.batchSize)
    const concurrency = clampConcurrency(requestedConcurrency ?? state.options.concurrency)
    state.options.batchSize = size
    state.options.concurrency = concurrency
    const controller = new AbortController()
    state.abort = controller
    // The rule set this run decides with. It is read once, so a run never mixes
    // two rule versions, and the version is recorded with the verdicts.
    const ruleSet = ruleSetOf(ctx)
    // One gate for the whole run: a rate-limited worker holds the others back
    // instead of everyone hammering the provider at once.
    const gate = createCooldownGate()
    const phases = [
      { key: 'pending', books: pending },
      { key: 'retry', books: retries },
    ].filter((phase) => phase.books.length > 0)
    // Batch numbers are handed out across both phases, so the report reads
    // "batch 7" instead of restarting the count after the retry phase.
    let batchBase = 0
    const total = pending.length + retries.length
    const job = {
      id: `job-${Date.now().toString(36)}`,
      running: true,
      total,
      done: 0,
      failed: 0,
      phase: phases[0].key,
      retries: retries.length,
      batches: Math.ceil(pending.length / size) + Math.ceil(retries.length / size),
      batchesDone: 0,
      batchSize: size,
      concurrency,
      // Which rule set produced this run's verdicts.
      rulesVersion: ruleSet.version ?? 0,
      rulesSource: ruleSet.source ?? 'seed',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      cancelled: false,
      // Per-batch progress report: what each batch is doing, how long it took
      // and what it cost in tokens. Travels with `job`, so it lands in the
      // history archive as well.
      batchLog: [],
      usage: null,
    }
    state.job = job
    state.lastError = null
    state.revision++
    void (async () => {
      try {
        for (const phase of phases) {
          job.phase = phase.key
          const batches = splitBatches(phase.books, size)
          // Batch numbers run across both phases, so the panel can say "batch 7"
          // without the reader having to know which phase it belonged to.
          const base = batchBase
          batchBase += batches.length
          const pool = await runPool(batches, concurrency, async (batch, index) => {
            const record = {
              no: base + index + 1,
              phase: phase.key,
              bookCount: batch.length,
              titles: batch.slice(0, 2).map((book) => String(book.title ?? '')),
              status: 'running',
              stage: 'calling',
              stageInfo: null,
              startedAt: new Date().toISOString(),
              endedAt: null,
              elapsedMs: null,
              retry: 0,
              split: 0,
              counts: null,
              usage: null,
              error: null,
            }
            job.batchLog.push(record)
            const startedAt = Date.now()
            try {
              const outcome = await screenBatch(ctx, batch, {
                signal: controller.signal,
                gate,
                ruleSet,
                onStage: (stage, info) => {
                  record.stage = stage
                  record.stageInfo = info ?? null
                  if (stage === 'cooling') record.retry += 1
                  if (stage === 'splitting') record.split += 1
                  state.revision++
                },
                onUsage: (usage) => {
                  record.usage = addUsage(record.usage, usage)
                  job.usage = addUsage(job.usage, usage)
                  state.revision++
                },
              })
              record.stage = 'applying'
              applyOutcome(batch, outcome)
              record.status = 'done'
              record.counts = {
                passed: outcome.passed.length,
                rejected: outcome.rejected.length,
                review: outcome.review.length,
              }
            } catch (error) {
              if (controller.signal.aborted) {
                // Cancelled mid-flight: leave the batch pending so the next run
                // picks it up — a cancelled run is not a failed batch.
                job.cancelled = true
                record.status = 'cancelled'
                record.endedAt = new Date().toISOString()
                record.elapsedMs = Date.now() - startedAt
                state.revision++
                return
              }
              // A model/transport error is not a verdict: park the batch in its
              // own bucket so the librarian can retry it instead of reviewing it.
              job.failed += batch.length
              const reason = error?.message ?? String(error)
              record.status = 'failed'
              record.error = reason
              for (const book of batch) {
                setBookStatus(book, 'failed', 'ai', `AI 判定失败：${reason}`)
              }
            }
            record.endedAt = new Date().toISOString()
            record.elapsedMs = Date.now() - startedAt
            job.done += batch.length
            job.batchesDone++
            state.revision++
            // Save after every batch: a stopped run keeps what it already judged.
            await persist(state)
          }, {
            signal: controller.signal,
            beforeBatch: () => gate.wait(controller.signal),
          })
          if (pool.aborted || job.cancelled) {
            job.cancelled = true
            break
          }
        }
      } catch (error) {
        job.error = error?.message ?? String(error)
        state.lastError = job.error
      } finally {
        job.running = false
        job.finishedAt = new Date().toISOString()
        state.abort = null
        state.revision++
        await persist(state)
      }
    })()
    return summaryOf(state, ctx)
  }

  /** Import from a paste or an upload, then prefilter. */
  const doImport = (state, payload) => {
    const imported = importBooks(
      { text: payload.text, base64: payload.base64, filename: payload.filename },
      { ruleSet: ruleSetOf(ctx) },
    )
    adoptImport(state, { ...imported, filename: payload.filename })
    return { ...summaryOf(state, ctx), items: state.items.map(bookOf) }
  }

  /** Load the built-in demo records. */
  const doSample = (state) => {
    const sample = sampleBooks()
    adoptImport(state, { ...sample, filename: '内置示例数据' })
    return { ...summaryOf(state, ctx), items: state.items.map(bookOf) }
  }

  /** Filtered result rows, newest filter applied. */
  const doResults = (state, payload) => {
    const status = String(payload.status ?? '').trim()
    const query = String(payload.query ?? '').trim().toLowerCase()
    const limit = Math.min(2_000, Math.max(1, Number(payload.limit ?? 500) || 500))
    let items = state.items
    if (status !== '' && status !== 'all') items = items.filter((item) => item.status === status)
    if (query !== '') {
      items = items.filter((item) => [item.title, item.author, item.publisher, item.cls, item.reason, item.note]
        .some((value) => String(value ?? '').toLowerCase().includes(query)))
    }
    return {
      total: items.length,
      returned: Math.min(items.length, limit),
      items: items.slice(0, limit).map(bookOf),
    }
  }

  /**
   * Manual override of one book's verdict — the librarian's final say. Also
   * serves the batch override: the browser hands over the ids it selected
   * (the books the current filter shows) and every one of them is overridden
   * in a single call, so a hundred books cost one request instead of a
   * hundred.
   * @param {object} state - the session state.
   * @param {{id?: string, ids?: string[], status: string, reason?: string}} payload - the books and the new verdict.
   * @returns {object} the summary after the override, with the number of books changed.
   */
  const doSetStatus = (state, payload) => {
    const status = String(payload.status ?? '')
    if (!['pending', 'passed', 'rejected', 'review', 'failed'].includes(status)) {
      throw new RequestError(400, 'invalid-status', `不支持的状态：${status}`)
    }
    const ids = Array.isArray(payload.ids)
      ? payload.ids.map((value) => String(value ?? '')).filter((value) => value !== '')
      : []
    const single = String(payload.id ?? '')
    const targets = ids.length > 0 ? ids : single === '' ? [] : [single]
    if (targets.length === 0) throw new RequestError(400, 'missing-target', '没有指定要改判的图书。')
    const wanted = new Set(targets)
    const books = state.items.filter((item) => wanted.has(item.id))
    if (books.length === 0) {
      throw new RequestError(404, 'not-found', targets.length === 1
        ? `找不到编号为 ${targets[0]} 的图书。`
        : `找不到要改判的图书（共 ${targets.length} 个编号）。`)
    }
    const reason = typeof payload.reason === 'string' ? payload.reason.trim() : ''
    for (const book of books) {
      // The automatic verdict is kept: the panel shows the human's call, the
      // record still knows what the model said.
      setBookStatus(book, status, 'manual', reason === '' ? book.reason : reason, { keepAuto: true })
    }
    state.revision++
    void persist(state)
    return { ...summaryOf(state, ctx), updated: books.length }
  }

  /**
   * The librarian's own note on one book. Free text, independent of the
   * verdict: it never changes the status, only records the human reading.
   * @param {object} state - the session state.
   * @param {{id: string, note?: string}} payload - the book id and the text.
   * @returns {object} the summary after the note is stored.
   */
  const doSetNote = (state, payload) => {
    const id = String(payload.id ?? '')
    const book = state.items.find((item) => item.id === id)
    if (book === undefined) throw new RequestError(404, 'not-found', `找不到编号为 ${id} 的图书。`)
    book.note = String(payload.note ?? '').replace(/\r\n/g, '\n').trim()
    state.revision++
    void persist(state)
    return summaryOf(state, ctx)
  }

  /**
   * Build a real `.xlsx` file from the table the browser shows. The browser
   * owns the table (status tab, search box, column order and labels); the
   * Host only encodes it, because a ZIP container needs zlib.
   * @param {{sheetName?: string, filename?: string, header?: unknown[], rows?: unknown[][]}} payload - the table to write.
   * @returns {{filename: string, base64: string}} the file name and its bytes, base64 encoded.
   */
  const doExportXlsx = (payload) => {
    const header = Array.isArray(payload.header) ? payload.header : []
    const rows = Array.isArray(payload.rows) ? payload.rows : []
    if (header.length === 0) throw new RequestError(400, 'empty-table', '没有可导出的表头。')
    if (header.length > EXPORT_MAX_COLUMNS) {
      throw new RequestError(400, 'too-many-columns', `导出列数超过上限（${EXPORT_MAX_COLUMNS} 列）。`)
    }
    if (rows.length > EXPORT_MAX_ROWS) {
      throw new RequestError(400, 'too-many-rows', `导出行数超过上限（${EXPORT_MAX_ROWS} 行）。`)
    }
    const bytes = buildXlsx({
      sheetName: String(payload.sheetName ?? '选书结果'),
      header,
      rows,
    })
    return {
      filename: String(payload.filename ?? 'book-selection.xlsx'),
      base64: bytes.toString('base64'),
    }
  }

  /** Static rule documentation for the rules panel. */
  const ruleDigest = () => {
    const ruleSet = ruleSetOf(ctx)
    return {
      prefilter: PREFILTER_RULES,
      classes: CLASS_RULES,
      content: CONTENT_RULES,
      keywords: BANNED_KEYWORDS,
      whitelist: I_CLASS_WHITELIST,
      aiPrompt: renderPrompt(ruleSet),
      batch: { min: BATCH_MIN, max: BATCH_MAX, default: BATCH_DEFAULT },
      sample: '内置示例：12 条记录，覆盖页码、价格、影印、I 类白名单、关键词与语义判定各条路径。',
      // The rule set as data: version, change log and the counts the panel shows.
      ruleSet: ruleSetSummary(ruleSet),
      // The user's own overlay, when they have one.
      local: localRulesSummary(ruleSet, baseRuleSet(ctx?.logger)),
    }
  }

  /**
   * Shared operation table: the HTTP route and the agent tool both call these,
   * so behaviour cannot drift between them.
   */
  const operations = {
    state: (payload) => {
      const state = stateFor(payload.sessionId)
      const summary = summaryOf(state, ctx)
      return payload.withItems === false ? summary : { ...summary, items: state.items.map(bookOf) }
    },
    import: (payload) => doImport(stateFor(payload.sessionId), payload),
    sample: (payload) => doSample(stateFor(payload.sessionId)),
    run: (payload) => {
      const state = stateFor(payload.sessionId)
      return startRun(state, payload.batchSize, payload.concurrency)
    },
    cancel: (payload) => {
      const state = stateFor(payload.sessionId)
      if (state.job !== null && state.job.running && state.abort !== null) {
        state.abort.abort(new Error('用户取消了判定任务'))
      }
      return summaryOf(state, ctx)
    },
    results: (payload) => doResults(stateFor(payload.sessionId), payload),
    setStatus: (payload) => doSetStatus(stateFor(payload.sessionId), payload),
    setNote: (payload) => doSetNote(stateFor(payload.sessionId), payload),
    exportXlsx: (payload) => doExportXlsx(payload),
    reset: (payload) => {
      const state = stateFor(payload.sessionId)
      state.abort?.abort(new Error('用户重置了会话'))
      states.delete(state.key)
      return summaryOf(createState(state.key), ctx)
    },
    rules: () => ruleDigest(),
    // Rule proposals: candidates a librarian files for the rule set. They are
    // stored outside the rule set on purpose — the rule set is a document in
    // the repository, and changing it is a reviewed act.
    proposeRule: async (payload) => {
      const state = stateFor(payload.sessionId)
      const kind = String(payload.kind ?? '').trim()
      if (!PROPOSAL_KINDS.includes(kind)) {
        throw new RequestError(400, 'invalid-kind', `不支持的提案类型：${kind}`)
      }
      const text = String(payload.text ?? '').trim()
      if (text === '') throw new RequestError(400, 'missing-text', '请写清楚这条提案要解决什么。')
      if (text.length > PROPOSAL_TEXT_MAX) {
        throw new RequestError(400, 'text-too-long', `提案内容不超过 ${PROPOSAL_TEXT_MAX} 字。`)
      }
      const ids = Array.isArray(payload.bookIds) ? payload.bookIds.map((value) => String(value)) : []
      if (ids.length === 0) {
        throw new RequestError(400, 'missing-evidence', '提案必须带证据：请在书目表里勾选相关的书，再记为规则问题。')
      }
      if (ids.length > PROPOSAL_EVIDENCE_MAX) {
        throw new RequestError(400, 'too-much-evidence', `一次最多 ${PROPOSAL_EVIDENCE_MAX} 本证据，请挑最相关的几本或分批提出。`)
      }
      const wanted = new Set(ids)
      const books = state.items.filter((item) => wanted.has(item.id))
      if (books.length === 0) throw new RequestError(404, 'not-found', '找不到提案引用的图书。')
      const proposal = {
        id: `prop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        kind,
        text,
        evidence: {
          bookIds: books.map((book) => book.id),
          titles: books.map((book) => String(book.title ?? '')),
          // Why the model said what it said: without this a reviewer cannot
          // tell whether the evidence backs the proposal.
          details: books.slice(0, PROPOSAL_DETAIL_MAX).map((book) => ({
            id: book.id,
            title: String(book.title ?? ''),
            status: String(book.status ?? ''),
            reason: String(book.reason ?? ''),
            source: String(book.source ?? ''),
          })),
        },
        profile: profileOf(books),
        author: String(payload.author ?? '').trim() || '馆员',
        createdAt: new Date().toISOString(),
        status: 'pending',
        decision: null,
        ruleSetVersion: ruleSetOf(ctx).version ?? 0,
      }
      const list = await readProposals()
      // Filing the same idea twice must update the pending proposal instead of
      // stacking another card in the candidate area.
      const twin = list.find((entry) => entry.status === 'pending'
        && entry.kind === kind
        && String(entry.text ?? '').trim() === text)
      if (twin !== undefined) {
        twin.evidence = proposal.evidence
        twin.profile = proposal.profile
        twin.updatedAt = proposal.createdAt
        twin.ruleSetVersion = proposal.ruleSetVersion
        await writeProposals(list)
        return { proposals: list, proposal: twin, updated: true }
      }
      list.unshift(proposal)
      await writeProposals(list)
      return { proposals: list, proposal, updated: false }
    },
    listProposals: async () => ({ proposals: await readProposals(), path: PROPOSAL_FILE }),
    // Withdraw a proposal the librarian filed: it leaves the candidate area
    // entirely, unlike a rejection which stays on file as a review outcome.
    deleteProposal: async (payload) => {
      const id = String(payload.id ?? '').trim()
      const list = await readProposals()
      const index = list.findIndex((entry) => entry.id === id)
      if (index < 0) throw new RequestError(404, 'not-found', `找不到提案：${id}`)
      const [removed] = list.splice(index, 1)
      await writeProposals(list)
      return { proposals: list, removed }
    },
    decideProposal: async (payload) => {
      const id = String(payload.id ?? '').trim()
      const decision = String(payload.decision ?? '').trim()
      if (!['accepted', 'rejected', 'pending'].includes(decision)) {
        throw new RequestError(400, 'invalid-decision', `不支持的审阅结果：${decision}`)
      }
      const list = await readProposals()
      const proposal = list.find((entry) => entry.id === id)
      if (proposal === undefined) throw new RequestError(404, 'not-found', `找不到提案：${id}`)
      proposal.status = decision
      proposal.decision = {
        comment: String(payload.comment ?? '').trim(),
        decidedAt: new Date().toISOString(),
      }
      await writeProposals(list)
      // An accepted proposal comes with a patch to apply by hand; the plugin
      // never edits the rule set behind the librarian's back.
      const patch = decision === 'accepted' ? proposalPatch(proposal, ruleSetOf(ctx)) : ''
      return { proposals: list, proposal, patch }
    },
    // The local rule overlay: the librarian's own edits, kept next to the
    // session instead of inside the package. The baseline stays read-only.
    localRules: async () => {
      const active = ruleSetOf(ctx)
      const base = baseRuleSet(ctx?.logger)
      return localRulesSummary(active, base)
    },
    // Ask the model for a change plan. It only reads; nothing is written until
    // a librarian confirms the diff.
    analyzeProposal: async (payload) => {
      const ids = Array.isArray(payload.proposalIds) ? payload.proposalIds.map((value) => String(value)) : []
      if (ids.length === 0) throw new RequestError(400, 'missing-proposal', '请先选择要分析的提案。')
      const list = await readProposals()
      const wanted = new Set(ids)
      const proposals = list.filter((entry) => wanted.has(entry.id))
      if (proposals.length === 0) throw new RequestError(404, 'not-found', '找不到提案。')
      const ruleSet = ruleSetOf(ctx)
      const plan = await analyzeProposals(ctx, { proposals, ruleSet })
      const diff = describeOperations(ruleSet, plan.operations)
      return {
        proposals,
        analysis: plan.analysis,
        operations: plan.operations,
        rejected: plan.rejected,
        diff,
      }
    },
    // Write the confirmed plan into the local overlay.
    applyProposalPlan: async (payload) => {
      const id = String(payload.proposalId ?? '').trim()
      const list = await readProposals()
      const proposal = list.find((entry) => entry.id === id)
      if (proposal === undefined) throw new RequestError(404, 'not-found', `找不到提案：${id}`)
      const ruleSet = ruleSetOf(ctx)
      const result = applyOperations(ruleSet, Array.isArray(payload.operations) ? payload.operations : [])
      if (result.applied.length === 0) {
        throw new RequestError(400, 'empty-plan', '没有可应用的改动：请先让模型给出方案并确认。')
      }
      const author = String(payload.author ?? '').trim() || '馆员'
      const at = new Date().toISOString()
      // The overlay keeps its own change log: the baseline's history belongs to
      // the baseline, and mixing the two would make "local edits" unreadable.
      const localChanges = ruleSet.source === 'local' ? [...(ruleSet.changes ?? [])] : []
      const next = {
        version: (ruleSet.version ?? 0) + 1,
        updatedAt: at,
        author,
        note: String(ruleSet.note ?? ''),
        changes: [
          ...localChanges,
          ...result.applied.map((entry) => ({
            at,
            author,
            op: entry.op.op,
            label: entry.label,
            before: entry.before,
            after: entry.after,
          })),
        ],
        params: { ...result.ruleSet.params },
        whitelist: [...result.ruleSet.whitelist],
        keywords: [...result.ruleSet.keywords],
        classRules: result.ruleSet.classRules.map((entry) => ({ ...entry })),
        contentRules: result.ruleSet.contentRules.map((entry) => ({ ...entry })),
        baseVersion: baseRuleSet(ctx?.logger).version ?? 0,
      }
      writeLocalRules(next, ctx?.logger)
      invalidateRuleSet()
      return {
        local: localRulesSummary(activeRuleSet(ctx?.logger), baseRuleSet(ctx?.logger)),
        applied: result.applied,
        rejected: result.rejected,
        proposal,
      }
    },
    // Undo the last local change: the previous overlay is kept as a backup.
    rollbackLocalRules: async () => {
      const ok = rollbackLocalRuleFile(ctx?.logger)
      if (!ok) throw new RequestError(400, 'no-backup', '没有可回滚的本地规则版本。')
      invalidateRuleSet()
      return {
        local: localRulesSummary(activeRuleSet(ctx?.logger), baseRuleSet(ctx?.logger)),
        rolledBack: true,
      }
    },
    // Re-anchor the overlay on the current baseline after the package was
    // upgraded. The old overlay is backed up before it is replaced.
    rebuildLocalRules: async () => {
      const base = baseRuleSet(ctx?.logger)
      const next = {
        version: (base.version ?? 0) + 1,
        updatedAt: new Date().toISOString(),
        author: '馆员',
        note: String(base.note ?? ''),
        changes: [],
        params: { ...base.params },
        whitelist: [...base.whitelist],
        keywords: [...base.keywords],
        classRules: base.classRules.map((entry) => ({ ...entry })),
        contentRules: base.contentRules.map((entry) => ({ ...entry })),
        baseVersion: base.version ?? 0,
      }
      writeLocalRules(next, ctx?.logger)
      invalidateRuleSet()
      return {
        local: localRulesSummary(activeRuleSet(ctx?.logger), baseRuleSet(ctx?.logger)),
        rebuilt: true,
      }
    },
    history: async (payload) => listHistory(),
    loadHistory: (payload) => loadHistory(stateFor(payload.sessionId), payload),
    deleteHistory: (payload) => deleteHistory(stateFor(payload.sessionId), payload),
    ask: async (payload) => {
      const state = stateFor(payload.sessionId)
      const question = String(payload.question ?? '')
      const answer = await answerDesignQuestion(ctx, {
        question,
        history: Array.isArray(payload.history) ? payload.history : [],
        stats: state.stats,
      })
      return { answer, model: modelLabel(ctx) }
    },
  }

  /**
   * HTTP handler: POST only, same-origin browser only, one method per path
   * segment.
   */
  const handler = async (req, res) => {
    try {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '只接受 POST。' } })
        return
      }
      const rejection = ctx.get('connection')?.requestRejection?.(req)
      if (rejection !== undefined) {
        writeJson(res, rejection, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const method = pathname.startsWith(`${ROUTE}/`) ? pathname.slice(ROUTE.length + 1) : ''
      const operation = Object.hasOwn(operations, method) ? operations[method] : undefined
      if (operation === undefined) {
        writeJson(res, 404, { ok: false, error: { code: 'unknown-method', message: `未知接口：${method || '(空)'}` } })
        return
      }
      const payload = await readJsonBody(req)
      const value = await operation(payload)
      writeOk(res, value ?? null)
    } catch (error) {
      writeError(res, error)
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler }),
    'book-select: /book-select/api routes',
  )

  /**
   * Agent-facing tool: identical operations, JSON summaries only. The session
   * key comes from the calling session so the view shows the same books.
   */
  const tool = {
    name: 'book_select',
    description: 'Acquisition screening for the sidebar "选书 / Book Select" panel. The panel holds one shared book list for the whole app: import an acquisition list (pasted table text, CSV, TSV, JSON array, or base64 .xlsx), run the deterministic prefilter plus model screening, read the verdicts, or ask about the selection rules themselves. `run` starts a background job and returns immediately; poll `status` (or `results`) until `job.running` is false. A run only screens books still in `pending`, then retries books parked in `failed` (a model/transport error, not a verdict); it never re-judges a book that already has a verdict. `run` screens up to `concurrency` batches at once (1-6, default 6). Statuses are pending/passed/rejected/review/failed; `set_status` overrides one book manually (or several, with `book_ids`); `set_note` stores the librarian\'s own remark on one book without changing its verdict.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'import', 'sample', 'run', 'cancel', 'results', 'set_status', 'set_note', 'rules', 'history', 'load_history', 'delete_history', 'propose_rule', 'proposals', 'decide_proposal', 'delete_proposal', 'local_rules', 'analyze_proposal', 'ask', 'reset'],
          description: 'status: session summary + books. import: load text/tsv/csv/json book list. sample: load the 12 demo records. run: screen books still pending, then retry failed ones. cancel: stop the running job. results: filtered verdict list. set_status: override one book. set_note: write the librarian\'s own note on one book. rules: rule documentation (the rule set version, its change log and the prompt). history: list saved lists. load_history: restore one saved list. delete_history: drop one saved list. propose_rule: file a rule proposal with evidence (the rule set itself is never edited by the plugin). proposals: list the filed proposals. decide_proposal: accept or reject a proposal (accepting returns a patch to apply by hand). delete_proposal: withdraw a proposal you filed (it leaves the candidate area). local_rules: report the rule overlay in force (the librarian\'s own edits, if any). analyze_proposal: ask the model for a change plan for the given proposals; it only proposes, the panel is where a change is confirmed and written. ask: question about the rules or the design. reset: clear the session.',
        },
        session_id: { type: 'string', description: 'Target list key. Defaults to the shared workbench list that the sidebar panel shows.' },
        text: { type: 'string', description: 'For import: pasted table text (TSV from Excel), CSV, or a JSON array of books.' },
        base64: { type: 'string', description: 'For import: base64 content of an .xlsx / .csv / .txt file.' },
        filename: { type: 'string', description: 'For import: original filename, used to pick the parser.' },
        status: { type: 'string', description: 'For results: all (default) | pending | passed | rejected | review | failed. For set_status: pending | passed | rejected | review | failed.' },
        query: { type: 'string', description: 'For results: substring filter over title/author/publisher/classification/reason/note.' },
        limit: { type: 'integer', description: 'For results: maximum rows to return (1-2000, default 500).' },
        batch_size: { type: 'integer', description: 'For run: books per model call (5-40, default 15).' },
        concurrency: { type: 'integer', description: 'For run: how many batches to screen at once (1-6, default 6).' },
        book_id: { type: 'string', description: 'For set_status / set_note: the book id from status/results.' },
        book_ids: { type: 'array', items: { type: 'string' }, description: 'For set_status: several book ids to override in one call (the batch override the panel uses).' },
        history_id: { type: 'string', description: 'For load_history / delete_history: the id from the history list.' },
        reason: { type: 'string', description: 'For set_status: optional evidence/reason to record.' },
        note: { type: 'string', description: 'For set_note: the remark to store on that book (empty string clears it).' },
        question: { type: 'string', description: 'For ask: the question about the rules or the design.' },
        proposal_kind: {
          type: 'string',
          enum: PROPOSAL_KINDS,
          description: 'For propose_rule: what the proposal asks for — exclude-type (a new content exclusion), loosen (relax an existing rule), param (a threshold), priority (publisher/class priority).',
        },
        proposal_id: { type: 'string', description: 'For decide_proposal / delete_proposal: the id of the proposal.' },
        proposal_ids: { type: 'array', items: { type: 'string' }, description: 'For analyze_proposal: the proposals the model should turn into a change plan.' },
        decision: { type: 'string', enum: ['accepted', 'rejected', 'pending'], description: 'For decide_proposal: the review outcome.' },
        comment: { type: 'string', description: 'For decide_proposal: the review note.' },
        author: { type: 'string', description: 'For propose_rule: who files the proposal.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        description: 'Session summary, verdict list, rule documentation, or an answer.',
      },
      render(_args, value) {
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
        return [{ type: 'text', text: text.length > 20_000 ? `${text.slice(0, 20_000)}\n…(truncated)` : text }]
      },
    },
    async execute(args, exec) {
      const sessionId = String(args.session_id ?? '').trim() || 'workbench'
      const base = { sessionId }
      switch (args.action) {
        case 'status':
          return operations.state(base)
        case 'import':
          return operations.import({ ...base, text: args.text, base64: args.base64, filename: args.filename })
        case 'sample':
          return operations.sample(base)
        case 'run':
          return operations.run({ ...base, batchSize: args.batch_size, concurrency: args.concurrency })
        case 'cancel':
          return operations.cancel(base)
        case 'results':
          return operations.results({ ...base, status: args.status, query: args.query, limit: args.limit })
        case 'set_status':
          return operations.setStatus({ ...base, id: args.book_id, ids: args.book_ids, status: args.status, reason: args.reason })
        case 'set_note':
          return operations.setNote({ ...base, id: args.book_id, note: args.note })
        case 'rules':
          return operations.rules()
        case 'history':
          return operations.history(base)
        case 'load_history':
          return operations.loadHistory({ ...base, id: args.history_id })
        case 'delete_history':
          return operations.deleteHistory({ ...base, id: args.history_id })
        case 'propose_rule':
          return operations.proposeRule({
            ...base,
            kind: args.proposal_kind,
            text: args.text,
            bookIds: args.book_ids,
            author: args.author,
          })
        case 'proposals':
          return operations.listProposals(base)
        case 'decide_proposal':
          return operations.decideProposal({ ...base, id: args.proposal_id, decision: args.decision, comment: args.comment })
        case 'delete_proposal':
          return operations.deleteProposal({ ...base, id: args.proposal_id })
        case 'local_rules':
          return operations.localRules()
        case 'analyze_proposal':
          return operations.analyzeProposal({ ...base, proposalIds: args.proposal_ids })
        case 'ask':
          return operations.ask({ ...base, question: args.question })
        case 'reset':
          return operations.reset(base)
        default:
          throw new RequestError(400, 'unknown-action', `未知操作：${String(args.action)}`)
      }
    },
  }

  if (ctx.get('tools') !== undefined) {
    ctx.effect(() => ctx.tools.register(tool), 'book-select: book_select tool')
  }
}
