import { describe, expect, test } from 'bun:test'
import { buildPrompt, parseArgs, parsePrContent } from './core.mjs'

describe('fpr arguments', () => {
  test('requires a PR URL or number and accepts dry-run', () => {
    expect(parseArgs([[{ name: 'fpr' }], '--dry-run', 'https://github.com/acme/app/pull/42'])).toEqual({
      target: 'https://github.com/acme/app/pull/42',
      dryRun: true,
    })
    expect(() => parseArgs([['--dry-run']])).toThrow('PR URL or number is required')
  })
})

describe('fpr prompt', () => {
  test('uses online PR content as the source and omits the full diff', () => {
    const prompt = buildPrompt({
      template: 'Language: {{LANGUAGE}}\nTicket: {{TICKET}}\n{{QA_SECTION}}\nCommits:\n{{COMMITS}}\nFiles:\n{{DIFF}}\n{{EXTRA_HINT}}',
      language: 'zh-CN',
      pr: {
        title: 'Patch:[APP-42] old title',
        body: '### Description\nExisting details\n\n### QA\n[QA: Verify]',
        commits: [{ messageHeadline: 'Fix login' }],
        files: [{ path: 'src/login.ts' }],
      },
    })

    expect(prompt).toContain('Language: zh-CN')
    expect(prompt).toContain('Ticket: APP-42')
    expect(prompt).toContain('Patch:[APP-42] old title')
    expect(prompt).toContain('Existing details')
    expect(prompt).toContain('Fix login')
    expect(prompt).toContain('src/login.ts')
    expect(prompt).not.toContain('{{')
  })
})

describe('fpr AI response', () => {
  test('parses title and multiline description', () => {
    expect(parsePrContent('title: Patch:[APP-42] New title\ndescription: ### Description\n- Fixed')).toEqual({
      title: 'Patch:[APP-42] New title',
      description: '### Description\n- Fixed',
    })
  })
})
