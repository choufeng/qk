#!/usr/bin/env bun

/**
 * Provider default values for interactive set command
 */
export const PROVIDER_DEFAULTS = {
  ollama: {
    endpoint: 'http://localhost:11434',
    model: 'qwen3-coder-next:cloud',
  },
  vertex: {
    model: 'gemini-3-flash-preview',
    // Auth via env vars: GOOGLE_CLOUD_PROJECT, GOOGLE_CLOUD_LOCATION
  },
  litellm: {
    endpoint: 'http://localhost:4000',
    apiKey: '',
    model: 'claude-haiku-4-5',
  },
  deepseek: {
    endpoint: 'https://api.deepseek.com', // optional, official default
    apiKey: '',
    model: 'deepseek-chat',
  },
}

/**
 * Default configuration schema for qk
 */
export const DEFAULT_CONFIG = {
  ai: {
    provider: 'ollama',       // 'ollama' | 'vertex' | 'litellm' | 'deepseek'
    language: 'en',           // 'en' | 'zh-CN' | 'zh-TW'
    ...PROVIDER_DEFAULTS,
  },
  git: {
    useLazygit: true,       // 优先工具；未安装时回退 useGitUI
    useGitUI: true,         // fallback 备选
    autoCommit: false,
    autoPR: false,
    e2eTags: [],
    prLabels: [],
    diffMode: 'smart',      // 'smart' | 'full' | 'stat' — how much diff qk gpr sends to the AI
    diffExclude: [],        // extra globs to hide from the AI diff, e.g. ['**/fixtures/**']
    maxDiffChars: 80000,    // hard budget for the diff section (~23k tokens)
  },
}

export default DEFAULT_CONFIG
