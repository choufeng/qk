#!/usr/bin/env bun

/**
 * Tests for lib/git/diff-payload.mjs
 *
 * Run with: bun test lib/git/diff-payload.test.mjs
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { $ } from 'zx'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  expandRootGlobs,
  classifyFile,
  parseNumstat,
  splitDiffBlocks,
  buildPreamble,
  estimateTokens,
  normalizeExcludes,
  buildDiffPayload,
  DEFAULT_EXCLUDES,
} from './diff-payload.mjs'

$.verbose = false

describe('classifyFile', () => {
  test('detects lockfiles', () => {
    expect(classifyFile('bun.lock')).toBe('lock')
    expect(classifyFile('bun.lockb')).toBe('lock')
    expect(classifyFile('package-lock.json')).toBe('lock')
    expect(classifyFile('nested/dir/yarn.lock')).toBe('lock')
    expect(classifyFile('pnpm-lock.yaml')).toBe('lock')
  })

  test('detects generated artifacts', () => {
    expect(classifyFile('dist/app.js')).toBe('generated')
    expect(classifyFile('src/__snapshots__/a.snap')).toBe('generated')
    expect(classifyFile('coverage/lcov.info')).toBe('generated')
  })

  test('detects tests, docs and code', () => {
    expect(classifyFile('src/a.test.ts')).toBe('test')
    expect(classifyFile('src/__tests__/a.ts')).toBe('test')
    expect(classifyFile('README.md')).toBe('doc')
    expect(classifyFile('src/lock-service.ts')).toBe('code')
    expect(classifyFile('commands/gpr/script.mjs')).toBe('code')
  })
})

describe('parseNumstat', () => {
  test('parses insertions, deletions and kind', () => {
    const [file] = parseNumstat('12\t3\tsrc/a.ts')
    expect(file).toMatchObject({ path: 'src/a.ts', insertions: 12, deletions: 3, binary: false, kind: 'code', churn: 15 })
  })

  test('marks binary files', () => {
    const [file] = parseNumstat('-\t-\tassets/logo.png')
    expect(file.binary).toBe(true)
    expect(file.insertions).toBe(0)
    expect(file.churn).toBe(0)
  })

  test('resolves rename paths to the target side', () => {
    expect(parseNumstat('5\t2\told/name.ts => new/name.ts')[0].path).toBe('new/name.ts')
    expect(parseNumstat('5\t2\tsrc/{old => new}/file.ts')[0].path).toBe('src/new/file.ts')
  })
})

describe('splitDiffBlocks', () => {
  test('splits files and collects hunk headers', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 111..222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,4 @@ function foo()',
      ' const a = 1',
      '+const b = 2',
      '@@ -10,2 +11,2 @@',
      '-old',
      '+new',
      'diff --git a/src/b/x.ts b/src/b/x.ts',
      '--- a/src/b/x.ts',
      '+++ b/src/b/x.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
    ].join('\n')

    const blocks = splitDiffBlocks(diff)
    expect(blocks).toHaveLength(2)
    expect(blocks[0].text.startsWith('diff --git a/src/a.ts b/src/a.ts')).toBe(true)
    expect(blocks[0].path).toBe('src/a.ts')
    expect(blocks[0].hunks).toHaveLength(2)
    expect(blocks[0].hunks[0]).toContain('function foo()')
    expect(blocks[1].path).toBe('src/b/x.ts')
    expect(blocks[1].hunks).toHaveLength(1)
  })

  test('handles deleted files (+++ /dev/null)', () => {
    const diff = [
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
    ].join('\n')

    expect(splitDiffBlocks(diff)[0].path).toBe('gone.ts')
  })
})

describe('buildPreamble', () => {
  const files = parseNumstat([
    '100\t5\tsrc/main.ts',
    '2\t0\tREADME.md',
    '900\t10\tbun.lock',
    '-\t-\tassets/logo.png',
  ].join('\n'))

  test('lists code files and folds lockfiles into one line', () => {
    const text = buildPreamble(files)
    expect(text).toContain('src/main.ts +100 -5')
    expect(text).toContain('dependency lockfile changed (+900 -10 lines, contents omitted)')
    expect(text).not.toContain('900\t10')
    expect(text).toContain('binary files changed: assets/logo.png')
  })

  test('truncates long file lists', () => {
    const many = parseNumstat(
      Array.from({ length: 60 }, (_, i) => `1\t0\tsrc/f${i}.ts`).join('\n')
    )
    const text = buildPreamble(many, 40)
    expect(text).toContain('…and 20 more files')
  })
})

describe('estimateTokens / normalizeExcludes', () => {
  test('estimates tokens from char count', () => {
    expect(estimateTokens('a'.repeat(350))).toBe(100)
    expect(estimateTokens('')).toBe(0)
  })

  test('expands `**/` globs so root-level paths are excluded too', () => {
    expect(expandRootGlobs([':(exclude)**/bun.lock'])).toEqual([
      ':(exclude)**/bun.lock',
      ':(exclude)bun.lock',
    ])
    expect(expandRootGlobs([':(exclude)src/x.ts'])).toEqual([':(exclude)src/x.ts'])
  })

  test('normalizes exclude globs into pathspec magic', () => {
    expect(normalizeExcludes(['*.snap', ':(exclude)*.map', '  '])).toEqual([
      ':(exclude)*.snap',
      ':(exclude)*.map',
    ])
    expect(DEFAULT_EXCLUDES.every(e => e.startsWith(':(exclude)'))).toBe(true)
  })
})

describe('buildDiffPayload (integration, temp repo)', () => {
  let repo

  const lines = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join('\n')

  beforeAll(async () => {
    repo = mkdtempSync(join(tmpdir(), 'qk-diff-payload-'))
    const git = (...args) => $`git ${args}`
    const commit = () => $`git -c user.email=t@t -c user.name=t commit -m msg`

    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x' }))
    writeFileSync(join(repo, 'src', 'main.ts'), lines(20, 'const a = '))

    $.cwd = repo
    await git('init', '-b', 'main')
    await git('add', '.')
    await commit()

    await git('checkout', '-b', 'feature')
    writeFileSync(join(repo, 'src', 'main.ts'), lines(20, 'const a = ') + '\n// changed\n')
    writeFileSync(join(repo, 'docs.md'), '# docs')
    writeFileSync(
      join(repo, 'package-lock.json'),
      JSON.stringify({ deps: Array.from({ length: 200 }, (_, i) => ({ name: `pkg-${i}`, v: i })) }, null, 2)
    )
    await git('add', '.')
    await commit()
  })

  afterAll(() => {
    $.cwd = undefined
    rmSync(repo, { recursive: true, force: true })
  })

  test('smart mode includes code diff but folds the lockfile', async () => {
    const payload = await buildDiffPayload({ base: 'main', mode: 'smart', maxChars: 8000 })
    expect(payload.mode).toBe('smart')
    expect(payload.includedFiles).toContain('src/main.ts')
    expect(payload.text).toContain('// changed')
    expect(payload.text).toContain('dependency lockfile changed')
    // Lockfile body must never reach the prompt
    expect(payload.text).not.toContain('pkg-150')
    expect(payload.noisyFiles).toContain('package-lock.json')
    expect(estimateTokens(payload.text)).toBeLessThanOrEqual(2400)
  })

  test('smart mode hides the lockfile even when everything fits', async () => {
    const payload = await buildDiffPayload({ base: 'main', mode: 'smart', maxChars: 200000 })
    expect(payload.text).toContain('src/main.ts')
    expect(payload.text).toContain('dependency lockfile changed')
    expect(payload.text).not.toContain('pkg-150')
    expect(payload.text).not.toContain('package-lock.json\n')
  })

  test('smart mode drops files that exceed the budget', async () => {
    const payload = await buildDiffPayload({ base: 'main', mode: 'smart', maxChars: 600 })
    expect(payload.text).toContain('omitted for size')
    expect(payload.text.length).toBeLessThan(2000)
  })

  test('stat mode carries no diff content', async () => {
    const payload = await buildDiffPayload({ base: 'main', mode: 'stat' })
    expect(payload.text).toContain('src/main.ts')
    expect(payload.text).not.toContain('// changed')
    expect(payload.estimatedTokens).toBeLessThan(200)
  })

  test('full mode keeps the legacy raw diff', async () => {
    const payload = await buildDiffPayload({ base: 'main', mode: 'full' })
    expect(payload.text).toContain('// changed')
    expect(payload.text).toContain('pkg-150')
  })

  test('excludes user-specified paths', async () => {
    const payload = await buildDiffPayload({ base: 'main', mode: 'smart', exclude: ['docs.md'] })
    expect(payload.text).toContain('src/main.ts')
    expect(payload.text).not.toContain('docs.md')
    expect(payload.includedFiles).not.toContain('docs.md')
  })
})
