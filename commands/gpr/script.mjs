#!/usr/bin/env bun

import { readFileSync, writeFileSync, unlinkSync } from 'fs'
import { spawnSync } from 'child_process'
import { $ } from 'zx'
import chalk from 'chalk'
import * as p from '@clack/prompts'
import { launch } from '../../lib/ai/index.mjs'
import { ConfigManager } from '../../lib/config/index.mjs'
import {
  isGitRepo,
  getCurrentBranch,
  getMainBranch,
  getBranchCommits,
  extractTicket,
  pushBranch,
  hasGhCli,
  hasRemoteTracking,
  remoteBranchExists,
} from '../../lib/git/index.mjs'
import { buildDiffPayload } from '../../lib/git/diff-payload.mjs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

$.verbose = false

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROMPTS_DIR = join(__dirname, '../../configs/prompts')

/**
 * Check if package version was upgraded in current branch
 * @returns {{upgraded: boolean, oldVersion: string|null, newVersion: string|null}}
 */
async function checkVersionUpgrade() {
  try {
    const mainBranch = await getMainBranch()
    
    let mainVersion = null
    let currentVersion = null
    
    try {
      const mainPkg = await $`git show ${mainBranch}:package.json`
      const mainPkgJson = JSON.parse(mainPkg.stdout.trim())
      mainVersion = mainPkgJson.version
    } catch {
      return { upgraded: false, oldVersion: null, newVersion: null }
    }
    
    try {
      const currentPkg = await $`git show HEAD:package.json`
      const currentPkgJson = JSON.parse(currentPkg.stdout.trim())
      currentVersion = currentPkgJson.version
    } catch {
      return { upgraded: false, oldVersion: null, newVersion: null }
    }
    
    if (mainVersion && currentVersion && mainVersion !== currentVersion) {
      return {
        upgraded: true,
        oldVersion: mainVersion,
        newVersion: currentVersion
      }
    }
    
    return { upgraded: false, oldVersion: null, newVersion: null }
  } catch {
    return { upgraded: false, oldVersion: null, newVersion: null }
  }
}

/**
 * @description AI-powered Pull Request generator
 */
export async function run(args) {
  // Parse flags from args; remaining positional arg = extra hint for the LLM
  const flatArgs = args.flat().filter(a => typeof a === 'string' && !a.includes('Command') && !a.startsWith('{'))
  const flags = ['--dry-run', '-n', '--no-verify', '-nv', '--no-edit', '--full-diff']
  const hint = flatArgs.find(a => !flags.includes(a)) || ''
  const dryRun = flatArgs.includes('--dry-run') || flatArgs.includes('-n')
  const noVerify = flatArgs.includes('--no-verify') || flatArgs.includes('-nv')
  const noEdit = flatArgs.includes('--no-edit')
  const forceFullDiff = flatArgs.includes('--full-diff')

  p.intro(chalk.bgCyan.black(' QK · GPR '))

  try {
    // 1. Validate git repo
    if (!(await isGitRepo())) {
      p.cancel('Not a git repository.')
      process.exit(1)
    }

    // 2. Check not on main branch
    const currentBranch = await getCurrentBranch()
    const mainBranch = await getMainBranch()

    if (currentBranch === mainBranch) {
      p.cancel(`Currently on main branch '${mainBranch}'. Switch to a feature branch first.`)
      process.exit(1)
    }

    // 3. Get branch data (diff is compressed to a bounded payload to avoid 429s)
    const config = new ConfigManager()
    const autoPR = config.get('git.autoPR')
    const diffMode = forceFullDiff ? 'full' : (config.get('git.diffMode') || 'smart')
    const diffExclude = config.get('git.diffExclude') || []
    const maxDiffChars = config.get('git.maxDiffChars') || 80000

    const analyzeSpinner = p.spinner()
    analyzeSpinner.start(`Analyzing branch '${currentBranch}'...`)
    const commits = await getBranchCommits()
    // `payload` may be downgraded (smart → stat) if the provider rate-limits us
    let payload = await buildDiffPayload({
      base: mainBranch,
      mode: diffMode,
      exclude: diffExclude,
      maxChars: maxDiffChars,
    })
    analyzeSpinner.stop(`Branch '${currentBranch}' analyzed · ${describePayload(payload)}`)

    const hasDiff = payload.mode === 'full' ? payload.text.trim().length > 0 : payload.fileCount > 0
    if (commits.length === 0 && !hasDiff) {
      p.cancel('No changes found vs main branch. Nothing to PR.')
      process.exit(0)
    }

    // 4. Extract ticket
    const ticket = await extractTicket()

    // 5. Load prompt template
    const templatePath = join(PROMPTS_DIR, 'pr.md')
    let template
    try {
      template = readFileSync(templatePath, 'utf-8')
    } catch {
      console.error(`Error: prompt template not found at ${templatePath}`)
      process.exit(1)
    }

    // 6. Build commit summary
    const commitSummary = commits.length > 0
      ? commits.map(c => `- ${c.hash}: ${c.message}`).join('\n')
      : 'No commits found'

    // 7. Build QA section placeholder
    const qaSection = noVerify
      ? '[QA: None]'
      : '{{Based on code changes, determine QA: Verify (UI/user-visible changes) or QA: None (backend/config/docs)}}'

    // 8. Inject placeholders (diff injected per attempt so it can be downgraded)
    const language = config.get('ai.language') || 'en'
    const provider = config.get('ai.provider')
    const buildPrompt = (diffText) => template
      .replace(/\{\{LANGUAGE\}\}/g, language)
      .replace(/\{\{TICKET\}\}/g, ticket || 'No ticket found')
      .replace(/\{\{COMMITS\}\}/g, commitSummary)
      .replace(/\{\{DIFF\}\}/g, diffText || 'No diff available')
      .replace(/\{\{QA_SECTION\}\}/g, qaSection)
      .replace(/\{\{EXTRA_HINT\}\}/g, hint)

    // 9. Push branch first (needed to check if PR exists)
    const shouldPush = !(await remoteBranchExists(currentBranch))
    const pushSpinner = p.spinner()
    pushSpinner.start(shouldPush ? 'Pushing branch to remote...' : 'Ensuring branch is up-to-date...')
    const pushed = await pushBranch()
    if (!pushed) {
      pushSpinner.stop('Failed to push branch.', 1)
      p.cancel('Push failed. Check your remote connection.')
      process.exit(1)
    }
    pushSpinner.stop(shouldPush ? 'Branch pushed.' : 'Branch updated.')

    // 10. Check if PR already exists (any state: OPEN / CLOSED / MERGED)
    let prUrl = null
    let prState = null
    try {
      const existing = await $`gh pr view ${currentBranch} --json url,state --jq '[.url, .state] | join(" ")'`
      const parts = existing.stdout.trim().split(' ')
      prUrl = parts[0]
      prState = parts[1]
    } catch {
      // No existing PR
    }

    // 10.1 Decide what to do with an existing PR
    let prAction = 'create' // 'create' | 'update' | 'reopen'
    if (prState === 'OPEN') {
      prAction = 'update'
    } else if (prState === 'CLOSED' || prState === 'MERGED') {
      if (autoPR === true) {
        prAction = 'create' // non-interactive: a closed/merged PR cannot be reused
      } else {
        p.note(prUrl, `Existing ${prState === 'CLOSED' ? 'closed' : 'merged'} PR for this branch`)
        const options = [
          { value: 'create', label: 'Create a new PR', hint: 'previous PR stays as-is' },
        ]
        if (prState === 'CLOSED') {
          options.push({ value: 'reopen', label: 'Reopen & update that PR', hint: 'resume the closed PR' })
        }
        const choice = await p.select({
          message: 'What do you want to do?',
          options,
        })
        if (p.isCancel(choice)) { p.cancel('Cancelled.'); process.exit(0) }
        prAction = choice
      }
    }

    // 11. Reuse existing PR content when updating / reopening; generate fresh for new PR
    let prContent
    let aiRateLimited = false
    if (prAction !== 'create') {
      const fetchSpinner = p.spinner()
      fetchSpinner.start('Pull Request already exists, fetching current content...')
      try {
        const prInfo = await $`gh pr view ${currentBranch} --json title,body --jq '.title, .body'`
        const [title, ...bodyLines] = prInfo.stdout.trim().split('\n')
        prContent = {
          title: title.trim(),
          description: bodyLines.join('\n').trim()
        }
        fetchSpinner.stop('Existing PR content loaded.')
      } catch {
        fetchSpinner.stop('Could not fetch PR content, using defaults.')
        prContent = { title: 'Update: codebase changes', description: '' }
      }
    } else {
      // 12. Call AI with spinner (only for new PR)
      const aiSpinner = p.spinner()
      if (hint) p.log.info(`Extra hint: ${chalk.cyan(hint)}`)

      // Attempt chain: current diff → `stat` diff on rate limit
      const modesToTry = payload.mode === 'stat' ? ['stat'] : [payload.mode, 'stat']
      let lastError = null

      for (let i = 0; i < modesToTry.length; i++) {
        const mode = modesToTry[i]
        if (i > 0) {
          payload = await buildDiffPayload({ base: mainBranch, mode, exclude: diffExclude, maxChars: maxDiffChars })
        }
        aiSpinner.start(`Generating PR content via ${provider} · ${describePayload(payload)}`)
        try {
          const response = await launch(buildPrompt(payload.text), { temperature: 0.3 })
          aiSpinner.stop('PR content generated.')
          prContent = parsePrContent(response.content)
          if (i > 0) p.log.info(`Recovered after rate limit using the ${mode} diff.`)
          lastError = null
          break
        } catch (err) {
          lastError = err
          if (!isRateLimitError(err) || mode === modesToTry[modesToTry.length - 1]) {
            aiSpinner.stop('AI generation failed.', 1)
            break
          }
          aiSpinner.stop(`AI rate limited (429) with ${mode} diff — retrying with a smaller one...`, 1)
          await new Promise(resolve => setTimeout(resolve, 1500))
        }
      }

      if (!prContent) {
        if (isRateLimitError(lastError) && autoPR !== true) {
          p.log.warn('AI rate limit persists. Opening an empty editor so you can write the PR yourself.')
          prContent = { title: '', description: '' }
          aiRateLimited = true
        } else {
          throw lastError
        }
      }
    }

    // 12.1 E2E tag selection (only for new PRs)
    const e2eTags = config.get('git.e2eTags') || []
    if (e2eTags.length > 0 && prAction === 'create' && autoPR !== true && !dryRun) {
      const selectedTags = await p.multiselect({
        message: 'Select E2E tags for this PR (optional):',
        options: e2eTags.map(tag => ({ label: tag, value: tag })),
        required: false,
      })
      if (p.isCancel(selectedTags)) { p.cancel('Cancelled.'); process.exit(0) }

      if (selectedTags.length > 0) {
        const e2eLine = `[E2E: ${selectedTags.join(', ')}]`
        if (prContent.description) {
          prContent.description = prContent.description.trimEnd() + '\n\n' + e2eLine
        } else {
          prContent.description = e2eLine
        }
      }
    }

    // 12.2 Label selection (only for new PRs)
    const prLabels = config.get('git.prLabels') || []
    let selectedLabels = []
    if (prLabels.length > 0 && prAction === 'create' && autoPR !== true && !dryRun) {
      let remoteLabels = []
      try {
        const labelResult = await $`gh label list --json name --jq '.[].name'`
        remoteLabels = labelResult.stdout.trim().split('\n').filter(Boolean)
      } catch {
        // Silently skip if gh label list fails
      }

      const availableLabels = remoteLabels.filter(name => prLabels.includes(name))

      if (availableLabels.length > 0) {
        const chosen = await p.multiselect({
          message: 'Select labels for this PR (optional):',
          options: availableLabels.map(tag => ({ label: tag, value: tag })),
          required: false,
        })
        if (p.isCancel(chosen)) { p.cancel('Cancelled.'); process.exit(0) }
        selectedLabels = chosen
      }
    }

    // 12.3 Open editor (unless --no-edit, --dry-run, autoPR, or PR already exists).
    // On AI rate limit, always open an empty editor so the user can write manually.
    const shouldOpenEditor = aiRateLimited
      ? autoPR !== true
      : (!noEdit && !dryRun && autoPR !== true && prAction === 'create')
    if (shouldOpenEditor) {
      const tmpFile = `/tmp/qk-pr-${Date.now()}.md`
      const editorContent = [
        `<!-- diff sent to AI: ${describePayload(payload)} -->`,
        '',
        '# PR Title',
        prContent.title,
        '',
        '# PR Description',
        prContent.description,
      ].join('\n')

      writeFileSync(tmpFile, editorContent, 'utf-8')

      const editor = process.env.EDITOR || 'vim'
      spawnSync(editor, [tmpFile], { stdio: 'inherit' })

      const edited = readFileSync(tmpFile, 'utf-8')
      unlinkSync(tmpFile)

      const parsedEdit = parseEditorContent(edited)
      if (!parsedEdit.title.trim()) {
        console.log('PR title is empty, cancelled.')
        process.exit(0)
      }
      prContent = parsedEdit
    }

    // 11. Preview
    const descPreview = prContent.description.length > 300
      ? prContent.description.slice(0, 300) + '\n…'
      : prContent.description
    p.note(
      `${chalk.bold('Title:')} ${chalk.green(prContent.title)}\n\n${chalk.bold('Description:')}\n${descPreview}`,
      'PR Preview'
    )

    if (dryRun) {
      p.outro(chalk.yellow('--dry-run: preview only, no PR created.'))
      process.exit(0)
    }

    // 12. Check gh CLI
    if (!(await hasGhCli())) {
      p.cancel(`GitHub CLI (gh) not found. Install from https://cli.github.com/\nBranch: ${currentBranch} → ${mainBranch}`)
      process.exit(0)
    }

    // 12.5 Ask PR type (always ask for new PR)
    let isDraft = false
    if (prAction === 'create') {
      const prType = await p.select({
        message: 'Create a draft or ready PR?',
        options: [
          { value: 'draft', label: 'Draft PR', hint: 'not ready for review' },
          { value: 'ready', label: 'Ready PR', hint: 'open for review immediately' },
        ],
      })
      if (p.isCancel(prType)) { p.cancel('Cancelled.'); process.exit(0) }
      isDraft = prType === 'draft'
    }

    // 13. Confirm (skip if autoPR is true or PR already exists)
    if (autoPR !== true && prAction === 'create') {
      const ok = await p.confirm({ message: 'Create Pull Request?', initialValue: true })
      if (p.isCancel(ok) || !ok) {
        p.cancel('Cancelled.')
        process.exit(0)
      }
    }

    // 14. Create or update PR
    const bodyFile = `/tmp/qk-pr-body-${Date.now()}.md`
    writeFileSync(bodyFile, prContent.description, 'utf-8')

    const actionSpinner = p.spinner()
    if (prAction === 'reopen') {
      actionSpinner.start('Reopening existing Pull Request...')
      await $`gh pr reopen ${currentBranch}`
      actionSpinner.stop('Pull Request reopened.')
    }
    if (prAction !== 'create') {
      actionSpinner.start('Updating existing Pull Request...')
      await $`gh pr edit ${currentBranch} --title ${prContent.title} --body-file ${bodyFile}`
      actionSpinner.stop('Pull Request updated.')
    } else {
      actionSpinner.start('Creating Pull Request...')
      const labelArgs = selectedLabels.flatMap(l => ['--label', l])
      const createCmd = isDraft
        ? $`gh pr create --title ${prContent.title} --body-file ${bodyFile} --head ${currentBranch} --draft ${labelArgs}`
        : $`gh pr create --title ${prContent.title} --body-file ${bodyFile} --head ${currentBranch} ${labelArgs}`
      const result = await createCmd
      prUrl = result.stdout.trim()
      actionSpinner.stop('Pull Request created.')
    }

    try { unlinkSync(bodyFile) } catch {}
    p.outro(`PR URL: ${chalk.cyan.underline(prUrl)}`)

  } catch (error) {
    p.cancel(`Error: ${error.message}`)
    process.exit(1)
  }
}

/**
 * Short human-readable summary of a diff payload
 * @param {{mode: string, fileCount: number, insertions: number, deletions: number, estimatedTokens: number, skippedFiles?: string[], noisyFiles?: string[]}} payload
 * @returns {string}
 */
function describePayload(payload) {
  const parts = [`${payload.fileCount} files (+${payload.insertions} -${payload.deletions})`]
  parts.push(`~${formatTokens(payload.estimatedTokens)} tokens`)
  if (payload.mode !== 'full') parts.push(`${payload.mode} diff`)
  if (payload.skippedFiles?.length) parts.push(`${payload.skippedFiles.length} omitted`)
  if (payload.noisyFiles?.length) parts.push(`${payload.noisyFiles.length} noise hidden`)
  return parts.join(' · ')
}

/**
 * Format a token count for display
 * @param {number} tokens
 * @returns {string}
 */
function formatTokens(tokens) {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
}

/**
 * Detect AI provider rate-limit (429) errors
 * @param {Error} err
 * @returns {boolean}
 */
function isRateLimitError(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status
  if (status === 429) return true
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`
  return /\b429\b|rate limit|rate_limit|RESOURCE_EXHAUSTED|too many requests|quota exceeded/i.test(msg)
}

/**
 * Parse AI response to extract title and description
 * @param {string} raw
 * @returns {{title: string, description: string}}
 */
function parsePrContent(raw) {
  const lines = raw.trim().split('\n')
  let title = ''
  const descLines = []
  let titleFound = false

  for (const line of lines) {
    if (!titleFound && line.trim().toLowerCase().startsWith('title:')) {
      title = line.trim().slice(6).trim()
      titleFound = true
      continue
    }
    if (titleFound) {
      // Skip leading blank lines after title
      if (!descLines.length && !line.trim()) continue
      // Skip "description:" prefix line if present
      if (!descLines.length && line.trim().toLowerCase().startsWith('description:')) {
        const rest = line.trim().slice(12).trim()
        if (rest) descLines.push(rest)
        continue
      }
      descLines.push(line)
    }
  }

  return {
    title: title || 'Update: codebase changes',
    description: descLines.join('\n').trim(),
  }
}

/**
 * Parse editor temp file content (# PR Title / # PR Description sections)
 * @param {string} content
 * @returns {{title: string, description: string}}
 */
function parseEditorContent(content) {
  const lines = content.split('\n')
  let section = null
  const titleLines = []
  const descLines = []

  for (const line of lines) {
    if (line.trim() === '# PR Title') { section = 'title'; continue }
    if (line.trim() === '# PR Description') { section = 'description'; continue }

    if (section === 'title' && line.trim()) {
      titleLines.push(line.trim())
      section = null // only first non-empty line
    } else if (section === 'description') {
      descLines.push(line)
    }
  }

  return {
    title: titleLines.join(' '),
    description: descLines.join('\n').trim(),
  }
}

export default run
