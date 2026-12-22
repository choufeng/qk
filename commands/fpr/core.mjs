#!/usr/bin/env bun

const FLAGS = ['--dry-run', '-n']

export function parseArgs(args) {
  const values = args.flat().filter(arg => typeof arg === 'string' && !arg.includes('Command') && !arg.startsWith('{'))
  const positional = values.filter(arg => !FLAGS.includes(arg))
  if (!positional[0]) throw new Error('PR URL or number is required. Usage: qk fpr <pr-url-or-number> [--dry-run]')

  return {
    target: positional[0],
    dryRun: values.includes('--dry-run') || values.includes('-n'),
  }
}

export function buildPrompt({ template, language, pr }) {
  const ticket = `${pr.title}\n${pr.body}`.match(/[A-Z][A-Z0-9]*-\d+/)?.[0] || 'No ticket found'
  const commits = pr.commits?.length
    ? pr.commits.map(commit => `- ${commit.messageHeadline}`).join('\n')
    : 'No commits found'
  const files = pr.files?.length
    ? pr.files.map(file => `- ${file.path}`).join('\n')
    : 'No changed files found'
  const replacements = {
    '{{LANGUAGE}}': language,
    '{{TICKET}}': ticket,
    '{{COMMITS}}': commits,
    '{{DIFF}}': `Changed files (full diff intentionally omitted):\n${files}`,
    '{{QA_SECTION}}': 'Preserve the existing QA section and tag when present; otherwise infer it from the supplied context.',
    '{{EXTRA_HINT}}': `Current online PR title:\n${pr.title}\n\nCurrent online PR description:\n${pr.body || '(empty)'}\n\nUse this content as the source of truth. Improve clarity and formatting without inventing changes. Preserve existing ticket references, related issue links, E2E tags, and QA information.`,
  }

  return template.replace(/\{\{[A-Z_]+\}\}/g, placeholder => replacements[placeholder] ?? '')
}

export function parsePrContent(raw) {
  const lines = raw.trim().split('\n')
  let title = ''
  const description = []
  let titleFound = false

  for (const line of lines) {
    if (!titleFound && line.trim().toLowerCase().startsWith('title:')) {
      title = line.trim().slice(6).trim()
      titleFound = true
      continue
    }
    if (!titleFound || !line.trim()) continue
    if (!description.length && line.trim().toLowerCase().startsWith('description:')) {
      const rest = line.trim().slice(12).trim()
      if (rest) description.push(rest)
      continue
    }
    description.push(line)
  }

  if (!title) throw new Error('AI response did not contain a PR title')
  return { title, description: description.join('\n').trim() }
}
