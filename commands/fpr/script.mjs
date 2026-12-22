#!/usr/bin/env bun

import { readFileSync, writeFileSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { $ } from 'zx'
import chalk from 'chalk'
import * as p from '@clack/prompts'
import { launch } from '../../lib/ai/index.mjs'
import { ConfigManager } from '../../lib/config/index.mjs'
import { hasGhCli } from '../../lib/git/index.mjs'
import { buildPrompt, parseArgs, parsePrContent } from './core.mjs'

$.verbose = false
const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * @description Optimize an existing Pull Request title and description with AI
 */
export async function run(args) {
  let options
  try {
    options = parseArgs(args)
  } catch (error) {
    p.cancel(error.message)
    process.exit(1)
  }

  p.intro(chalk.bgCyan.black(' QK · FPR '))
  let bodyFile

  try {
    if (!(await hasGhCli())) {
      p.cancel('GitHub CLI (gh) not found. Install from https://cli.github.com/')
      process.exit(1)
    }

    const fetchSpinner = p.spinner()
    fetchSpinner.start('Fetching online Pull Request content...')
    let pr
    try {
      const result = await $`gh pr view ${options.target} --json url,state,title,body,commits,files`
      pr = JSON.parse(result.stdout)
    } catch (error) {
      fetchSpinner.stop('Could not fetch Pull Request.', 1)
      throw new Error(`Unable to read PR '${options.target}'. Check the URL/number and gh authentication.\n${error.message}`)
    }
    fetchSpinner.stop('Online Pull Request content loaded.')

    if (pr.state !== 'OPEN') {
      p.cancel(`PR is ${pr.state}. Only open Pull Requests can be optimized.`)
      process.exit(1)
    }

    const templatePath = join(__dirname, '../../configs/prompts/pr.md')
    const template = readFileSync(templatePath, 'utf-8')
    const config = new ConfigManager()
    const prompt = buildPrompt({
      template,
      language: config.get('ai.language') || 'en',
      pr,
    })

    const aiSpinner = p.spinner()
    aiSpinner.start(`Optimizing PR content via ${config.get('ai.provider')}...`)
    let response
    try {
      response = await launch(prompt, { temperature: 0.3 })
    } catch (error) {
      aiSpinner.stop('AI generation failed.', 1)
      throw error
    }
    aiSpinner.stop('PR content generated.')

    const content = parsePrContent(response.content)
    const descPreview = content.description.length > 300
      ? content.description.slice(0, 300) + '\n…'
      : content.description
    p.note(
      `${chalk.bold('Title:')} ${chalk.green(content.title)}\n\n${chalk.bold('Description:')}\n${descPreview}`,
      'PR Preview'
    )

    if (options.dryRun) {
      p.outro(chalk.yellow('--dry-run: preview only, no PR updated.'))
      process.exit(0)
    }

    const confirmed = await p.confirm({ message: 'Update Pull Request?', initialValue: true })
    if (p.isCancel(confirmed) || !confirmed) {
      p.cancel('Cancelled.')
      process.exit(0)
    }

    bodyFile = `/tmp/qk-fpr-body-${Date.now()}.md`
    writeFileSync(bodyFile, content.description, 'utf-8')
    const actionSpinner = p.spinner()
    actionSpinner.start('Updating Pull Request...')
    try {
      await $`gh pr edit ${options.target} --title ${content.title} --body-file ${bodyFile}`
    } catch (error) {
      actionSpinner.stop('Could not update Pull Request.', 1)
      throw error
    }
    actionSpinner.stop('Pull Request updated.')
    p.outro(`PR URL: ${chalk.cyan.underline(pr.url)}`)
  } catch (error) {
    p.cancel(`Error: ${error.message}`)
    process.exit(1)
  } finally {
    if (bodyFile) {
      try { unlinkSync(bodyFile) } catch {}
    }
  }
}

export default run
