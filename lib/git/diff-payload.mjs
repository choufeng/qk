#!/usr/bin/env bun

/**
 * Diff payload builder for AI prompts.
 *
 * Turns a raw `git diff main...HEAD` into a bounded, information-dense payload so
 * PR generation does not blow past provider token quotas (429) on large branches.
 *
 * Modes:
 *   full  - raw diff (legacy behaviour)
 *   smart - file list + hunk index + full diff for the most relevant files, within budget
 *   stat  - file list only
 *
 * @module lib/git/diff-payload
 */

import { $ } from 'zx'

$.verbose = false

/** Noise paths whose diff content rarely helps writing a PR description */
export const DEFAULT_EXCLUDES = [
  ':(exclude)**/node_modules/**',
  ':(exclude)**/dist/**',
  ':(exclude)**/build/**',
  ':(exclude)**/coverage/**',
  ':(exclude)**/*.min.js',
  ':(exclude)**/*.min.css',
  ':(exclude)**/*.map',
  ':(exclude)**/*.snap',
  ':(exclude)**/__snapshots__/**',
  ':(exclude)**/*.generated.*',
  ':(exclude)**/*.svg',
]

/** Lockfiles: never sent as diff content, only summarised in the preamble */
export const LOCK_EXCLUDES = [
  ':(exclude)**/bun.lock',
  ':(exclude)**/bun.lockb',
  ':(exclude)**/package-lock.json',
  ':(exclude)**/yarn.lock',
  ':(exclude)**/pnpm-lock.yaml',
  ':(exclude)**/composer.lock',
  ':(exclude)**/Gemfile.lock',
  ':(exclude)**/poetry.lock',
  ':(exclude)**/Cargo.lock',
  ':(exclude)**/go.sum',
  ':(exclude)**/*.lock',
]

const LOCK_PATTERNS = [
  /(^|\/)bun\.lockb?$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)composer\.lock$/,
  /(^|\/)Gemfile\.lock$/,
  /(^|\/)poetry\.lock$/,
  /(^|\/)Cargo\.lock$/,
  /(^|\/)go\.sum$/,
  /\.lock$/,
]

const GENERATED_PATTERN = /(^|\/)(dist|build|coverage|node_modules|__snapshots__)\//

const TEST_PATTERN = /(^|\/)(__tests__|tests?|specs?)\//i
const TEST_FILE_PATTERN = /\.(test|spec)\.[a-z]+$/i

const DOC_PATTERN = /(^|\/)docs?\//i
const DOC_FILE_PATTERN = /\.(md|mdx|txt|rst)$/i

/** Rough token estimate; code+prose mixed averages ~3.5 chars/token */
const CHARS_PER_TOKEN = 3.5

/**
 * Classify a changed file for payload prioritisation
 * @param {string} path
 * @returns {'lock'|'generated'|'test'|'doc'|'code'}
 */
export function classifyFile(path) {
  if (LOCK_PATTERNS.some(re => re.test(path))) return 'lock'
  if (GENERATED_PATTERN.test(path)) return 'generated'
  if (TEST_PATTERN.test(path) || TEST_FILE_PATTERN.test(path)) return 'test'
  if (DOC_PATTERN.test(path) || DOC_FILE_PATTERN.test(path)) return 'doc'
  return 'code'
}

/**
 * Priority order for including full diff content (lower = included first)
 * @param {string} kind
 * @returns {number}
 */
function kindPriority(kind) {
  switch (kind) {
    case 'code': return 0
    case 'test': return 1
    case 'doc': return 2
    default: return 9
  }
}

/**
 * Parse `git diff --numstat` output
 * @param {string} text
 * @returns {Array<{path: string, insertions: number, deletions: number, binary: boolean, kind: string, churn: number}>}
 */
export function parseNumstat(text) {
  return text
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [ins, del, ...rest] = line.split('\t')
      const rawPath = rest.join('\t')
      // Renames arrive as "old => new" / "dir/{old => new}/file"; keep the target side
      const path = rawPath.includes('=>')
        ? rawPath.replace(/\{([^{}]*?) => ([^{}]*?)\}/g, '$2').replace(/^.*? => /, '')
        : rawPath
      const binary = ins === '-' || del === '-'
      const insertions = binary ? 0 : Number(ins) || 0
      const deletions = binary ? 0 : Number(del) || 0
      const kind = classifyFile(path)
      return { path, insertions, deletions, binary, kind, churn: insertions + deletions }
    })
}

/**
 * Split a unified diff into per-file blocks
 * @param {string} diffText
 * @returns {Array<{path: string, text: string, hunks: string[]}>}
 */
export function splitDiffBlocks(diffText) {
  const lines = diffText.split('\n')
  const blocks = []
  let current = null

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) blocks.push(current)
      // "diff --git a/old b/new" — the target path after the last " b/"
      const marker = line.lastIndexOf(' b/')
      const fallback = marker === -1 ? line.slice(11) : line.slice(marker + 3)
      current = { path: null, fallback, lines: [line], hunks: [] }
      continue
    }
    if (!current) continue
    current.lines.push(line)
    if (line.startsWith('@@')) current.hunks.push(line.trim())
    else if (line.startsWith('+++ b/')) current.path = line.slice(6)
    else if (line.startsWith('--- a/') && !current.path) current.path = current.path || line.slice(6)
  }
  if (current) blocks.push(current)

  return blocks.map(b => ({ path: b.path || b.fallback, hunks: b.hunks, text: b.lines.join('\n') }))
}

/**
 * Estimate tokens for a text payload
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  return Math.ceil((text || '').length / CHARS_PER_TOKEN)
}

/**
 * Git pathspec globs with a leading double-star do not match root-level paths,
 * so expand each entry to cover both nested and root-level files.
 * @param {string[]} specs
 * @returns {string[]}
 */
export function expandRootGlobs(specs) {
  return specs.flatMap(spec => {
    const rootVersion = spec.replace(/:\(exclude\)\*\*\//, ':(exclude)')
    return rootVersion === spec ? [spec] : [spec, rootVersion]
  })
}

/**
 * Normalize user-supplied excludes into git pathspec magic
 * @param {string[]} exclude
 * @returns {string[]}
 */
export function normalizeExcludes(exclude = []) {
  return exclude.map(entry => {
    const value = String(entry).trim()
    if (!value) return null
    return value.startsWith(':(') ? value : `:(exclude)${value}`
  }).filter(Boolean)
}

/**
 * Build the "files changed" preamble, folding lockfiles and truncating long lists
 * @param {Array} files - parsed numstat entries
 * @param {number} [maxListed=40]
 * @returns {string}
 */
export function buildPreamble(files, maxListed = 40) {
  const totalIns = files.reduce((sum, f) => sum + f.insertions, 0)
  const totalDel = files.reduce((sum, f) => sum + f.deletions, 0)
  const locks = files.filter(f => f.kind === 'lock')
  const body = files.filter(f => f.kind !== 'lock')

  const listed = body
    .slice()
    .sort((a, b) => kindPriority(a.kind) - kindPriority(b.kind) || b.churn - a.churn)
    .slice(0, maxListed)

  const lines = [
    `Files changed: ${files.length} (+total ${totalIns} -${totalDel} lines)`,
  ]

  for (const f of listed) {
    const tag = f.kind === 'code' ? '' : ` [${f.kind}]`
    lines.push(`  ${f.path} +${f.insertions} -${f.deletions}${tag}`)
  }

  const restCount = body.length - listed.length
  if (restCount > 0) {
    const restIns = body.filter(f => !listed.includes(f)).reduce((s, f) => s + f.insertions, 0)
    const restDel = body.filter(f => !listed.includes(f)).reduce((s, f) => s + f.deletions, 0)
    lines.push(`  …and ${restCount} more files (+${restIns} -${restDel})`)
  }

  for (const f of locks) {
    lines.push(`  ${f.path}: dependency lockfile changed (+${f.insertions} -${f.deletions} lines, contents omitted)`)
  }

  if (files.some(f => f.binary)) {
    const binaries = files.filter(f => f.binary).map(f => f.path)
    lines.push(`  binary files changed: ${binaries.slice(0, 10).join(', ')}${binaries.length > 10 ? ` (+${binaries.length - 10} more)` : ''}`)
  }

  return lines.join('\n')
}

/**
 * Build a bounded diff payload for AI prompts
 * @param {Object} options
 * @param {string} options.base - Base branch (e.g. 'main')
 * @param {'full'|'smart'|'stat'} [options.mode='smart']
 * @param {string[]} [options.exclude=[]] - Extra exclude globs
 * @param {number} [options.maxChars=80000] - Budget for the diff section (~100 chars per line)
 * @param {number} [options.maxHunksPerFile=6]
 * @returns {Promise<{
 *   text: string, mode: string, fileCount: number, insertions: number, deletions: number,
 *   charCount: number, estimatedTokens: number, includedFiles: string[],
 *   skippedFiles: string[], noisyFiles: string[]
 * }>}
 */
export async function buildDiffPayload({
  base,
  mode = 'smart',
  exclude = [],
  maxChars = 80000,
  maxHunksPerFile = 6,
} = {}) {
  if (!base) throw new Error('buildDiffPayload: base branch is required')

  const userExcludes = normalizeExcludes(exclude)
  const result = (text, extra = {}) => ({
    text,
    mode,
    fileCount: 0,
    insertions: 0,
    deletions: 0,
    charCount: text.length,
    estimatedTokens: estimateTokens(text),
    includedFiles: [],
    skippedFiles: [],
    noisyFiles: [],
    ...extra,
  })

  if (mode === 'full') {
    const raw = await $`git diff ${base}...HEAD`
    const text = raw.stdout
    return result(text)
  }

  let statOut = ''
  try {
    const r = await $`git diff --numstat ${base}...HEAD -- . ${userExcludes}`
    statOut = r.stdout
  } catch {
    statOut = ''
  }

  const files = parseNumstat(statOut)
  const totals = {
    fileCount: files.length,
    insertions: files.reduce((s, f) => s + f.insertions, 0),
    deletions: files.reduce((s, f) => s + f.deletions, 0),
    noisyFiles: files.filter(f => f.kind === 'lock' || f.kind === 'generated').map(f => f.path),
  }

  if (files.length === 0) {
    return result('No diff available', totals)
  }

  const preamble = buildPreamble(files)

  if (mode === 'stat') {
    return result(preamble, totals)
  }

  // smart mode: gather one -U1 diff, then budget it
  const pathSpecs = ['.', ...expandRootGlobs(DEFAULT_EXCLUDES), ...expandRootGlobs(LOCK_EXCLUDES), ...userExcludes]
  let diffOut = ''
  try {
    const r = await $`git diff -U1 ${base}...HEAD -- ${pathSpecs}`
    diffOut = r.stdout
  } catch {
    diffOut = ''
  }

  const blocks = splitDiffBlocks(diffOut)
  const byPath = new Map(files.map(f => [f.path, f]))

  const candidates = blocks
    .filter(b => {
      const meta = byPath.get(b.path)
      const kind = meta ? meta.kind : classifyFile(b.path)
      return kind !== 'lock' && kind !== 'generated'
    })
    .map(b => {
      const meta = byPath.get(b.path)
      const kind = meta ? meta.kind : classifyFile(b.path)
      return { ...b, kind, churn: meta ? meta.churn : b.text.length }
    })
    .sort((a, b) => kindPriority(a.kind) - kindPriority(b.kind) || b.churn - a.churn)

  // If the noise-stripped diff already fits the budget, send it as-is:
  // a hunk index on top of a complete diff is pure duplication.
  if (diffOut.length + preamble.length + 200 <= maxChars) {
    const text = `${preamble}\n\nDiff:\n${diffOut}`
    return result(text, { ...totals, includedFiles: candidates.map(c => c.path) })
  }

  const hunkIndex = candidates
    .filter(b => b.hunks.length > 0)
    .map(b => {
      const shown = b.hunks.slice(0, maxHunksPerFile)
      const more = b.hunks.length - shown.length
      return [
        `  ${b.path} (${b.hunks.length} hunk${b.hunks.length === 1 ? '' : 's'})`,
        ...shown.map(h => `    ${h}`),
        ...(more > 0 ? [`    …+${more} more hunks`] : []),
      ].join('\n')
    })
    .join('\n')

  const smartHeader = [
    preamble,
    '',
    hunkIndex ? `Hunk index (what changed where):\n${hunkIndex}` : '',
  ].filter(Boolean).join('\n')

  let remaining = maxChars - smartHeader.length - 400
  const includedBlocks = []
  const includedFiles = []
  const skippedFiles = []

  for (const block of candidates) {
    if (block.text.length + 80 > remaining) {
      skippedFiles.push(block.path)
      continue
    }
    includedBlocks.push(block.text)
    includedFiles.push(block.path)
    remaining -= block.text.length + 80
  }

  const parts = [smartHeader]
  if (includedBlocks.length > 0) {
    parts.push(`Diff (full content, ${includedBlocks.length} file${includedBlocks.length === 1 ? '' : 's'}):`, includedBlocks.join('\n'))
  }
  if (skippedFiles.length > 0) {
    parts.push(
      `Note: ${skippedFiles.length} file diff(s) omitted for size: ${skippedFiles.slice(0, 20).join(', ')}${skippedFiles.length > 20 ? ' …' : ''}`
    )
  }

  const text = parts.join('\n')
  return result(text, { ...totals, includedFiles, skippedFiles })
}

export default { buildDiffPayload, classifyFile, parseNumstat, splitDiffBlocks, estimateTokens, buildPreamble, normalizeExcludes, DEFAULT_EXCLUDES }
