import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

// The sidebar panel styles the verdict column with theme tokens. Mixing a
// foreground colour with `transparent` lowers its alpha, which pushed the
// light-theme contrast down to ~3.6:1 (WCAG AA wants 4.5:1 for body text).
// These checks lock the readable variants in place.
const clientSource = await readFile(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

test('[contrast] the faint token is opaque so secondary text keeps its contrast', () => {
  assert.ok(
    clientSource.includes('--bsx-faint: var(--dsw-alias-label-secondary);'),
    'expected --bsx-faint to be the opaque secondary label colour',
  )
  assert.ok(
    !/--bsx-faint:[^;]*transparent/.test(clientSource),
    'expected --bsx-faint to no longer be mixed with transparent',
  )
})

test('[contrast] the verdict reason is rendered in the primary label colour', () => {
  const rule = clientSource.match(/\.bsx-reason\s*\{([^}]*)\}/)
  assert.ok(rule, 'expected a .bsx-reason rule')
  assert.ok(rule[1].includes('color: var(--dsw-alias-label-primary)'), 'expected the reason text to use the primary label colour')
  assert.ok(rule[1].includes('font-size:12px'), 'expected the reason text to be 12px')
  assert.ok(rule[1].includes('line-height:1.5'), 'expected the reason text to use a 1.5 line height')
  assert.ok(!rule[1].includes('--bsx-faint'), 'expected the reason text to no longer use the faint token')
})

test('[contrast] secondary cell lines use the muted metadata class', () => {
  assert.ok(/\.bsx-meta\s*\{[^}]*color: var\(--dsw-alias-label-secondary\)/.test(clientSource), 'expected a .bsx-meta rule')
  const author = clientSource.match(/item\.author === '' \? null : h\('div', \{ className: '([^']+)' \}, item\.author\)/)
  const hint = clientSource.match(/item\.hint === '' \? null : h\('div', \{ className: '([^']+)' \},/)
  const source = clientSource.match(/item\.source === '' \? null : h\('div', \{ className: '([^']+)' \},/)
  for (const match of [author, hint, source]) {
    assert.ok(match, 'expected to find the metadata cell line')
    assert.equal(match[1], 'bsx-meta', 'expected metadata cell lines to use bsx-meta')
  }
})

test('[contrast] an empty verdict keeps a muted placeholder', () => {
  assert.ok(
    /item\.reason === ''\s*\?\s*h\('div', \{ className: 'bsx-meta' \}, '—'\)/.test(clientSource),
    'expected the empty verdict placeholder to stay muted',
  )
})
