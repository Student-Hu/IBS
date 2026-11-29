import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const clientSource = await readFile(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
const hostSource = await readFile(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8')

/** The operation names the host half exposes over `/book-select/api/<name>`. */
function hostOperations() {
  const start = hostSource.indexOf('const operations = {')
  assert.ok(start > 0, 'the host half must declare an operations map')
  const end = hostSource.indexOf('\n  }\n', start)
  assert.ok(end > start, 'the operations map must be closed')
  const body = hostSource.slice(start, end)
  const names = new Set()
  for (const match of body.matchAll(/^ {4}([A-Za-z][A-Za-z0-9]*):/gm)) names.add(match[1])
  return names
}

/** The operation names the browser half asks for. */
function clientCalls() {
  const names = new Set()
  for (const match of clientSource.matchAll(/call\('([A-Za-z][A-Za-z0-9]*)'/g)) names.add(match[1])
  return names
}

test('every operation the browser calls exists on the host', () => {
  const operations = hostOperations()
  const missing = [...clientCalls()].filter((name) => !operations.has(name))
  assert.deepEqual(missing, [], `the browser calls operations the host does not expose: ${missing.join(', ')}`)
})

test('every operation the agent tool reaches exists on the host', () => {
  const operations = hostOperations()
  const missing = []
  for (const match of hostSource.matchAll(/operations\.([A-Za-z][A-Za-z0-9]*)/g)) {
    if (!operations.has(match[1])) missing.push(match[1])
  }
  assert.deepEqual([...new Set(missing)], [], `the tool reaches operations the host does not expose: ${[...new Set(missing)].join(', ')}`)
})

test('the candidate area reads the proposals through the host route', () => {
  assert.ok(/call\('listProposals', \{\}\)/.test(clientSource))
  assert.ok(/listProposals: async \(\) => \(\{ proposals/.test(hostSource))
})

/**
 * Mount the plugin against a fake host and keep the route handler.
 * @param {string} home - the DSH_HOME the plugin should use.
 * @returns {Function} the request handler of `/book-select/api`.
 */
function mountPlugin(home) {
  process.env.DSH_HOME = home
  let handler = null
  const ctx = {
    webServer: { register: (route) => { handler = route.handler } },
    tools: { register: () => {} },
    get: (name) => {
      if (name === 'webServer') return ctx.webServer
      if (name === 'tools') return ctx.tools
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'llm') return { stream: async function* () {} }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
    effect: (fn) => fn(),
    logger: { warn() {}, info() {}, error() {} },
  }
  return import('../index.js').then(({ apply }) => {
    apply(ctx)
    return handler
  })
}

/**
 * A request the JSON route can read.
 * @param {string} url - the request path.
 * @param {object} body - the JSON body.
 * @returns {object} the fake request.
 */
function fakeRequest(url, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  return {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield payload
    },
  }
}

/**
 * A response the JSON route can write.
 * @returns {object} the fake response.
 */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      this.headersSent = true
    },
    end(payload) {
      this.body = payload === undefined ? '' : Buffer.from(payload).toString('utf8')
    },
    destroy() {},
  }
}

test('the proposals route answers the browser with the filed proposals', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-contract-'))
  try {
    mkdirSync(join(home, 'book-select'), { recursive: true })
    writeFileSync(join(home, 'book-select', 'proposals.json'), JSON.stringify({
      updatedAt: '2026-11-29T00:00:00.000Z',
      proposals: [{ id: 'prop-1', kind: 'exclude-type', text: '过滤掉区块链相关的书籍', status: 'accepted' }],
    }), 'utf8')
    const handler = await mountPlugin(home)
    const res = fakeResponse()
    await handler(fakeRequest('/book-select/api/listProposals', {}), res)
    assert.equal(res.statusCode, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.equal(body.value.proposals.length, 1)
    assert.equal(body.value.proposals[0].id, 'prop-1')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the old route name would have answered 404 — that was the bug', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-contract-'))
  try {
    const handler = await mountPlugin(home)
    const res = fakeResponse()
    await handler(fakeRequest('/book-select/api/proposals', {}), res)
    assert.equal(res.statusCode, 404)
    assert.equal(JSON.parse(res.body).error.code, 'unknown-method')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
