import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WebViewActionError } from '../shared/errors.js'

export interface ChromeAttachTarget {
  readonly url: string
  readonly source: 'explicit' | 'devtools-active-port'
  readonly portFilePath?: string
}

export type ReadPortFileResult =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly code?: string }

export interface ResolveChromeAttachOptions {
  readonly cdpUrl?: string
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly env?: Record<string, string | undefined>
  readonly readText?: (filePath: string) => string | null
  readonly readFile?: (filePath: string) => ReadPortFileResult
}

function defaultReadFile(filePath: string): ReadPortFileResult {
  try {
    return { ok: true, content: readFileSync(filePath, 'utf8') }
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
    return code ? { ok: false, code } : { ok: false }
  }
}

export function candidateDevToolsActivePortPaths(options?: {
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly env?: Record<string, string | undefined>
}): readonly string[] {
  const platform = options?.platform ?? process.platform
  const home = options?.homeDir ?? homedir()
  const env = options?.env ?? process.env

  if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    return [
      join(appSupport, 'Google', 'Chrome', 'DevToolsActivePort'),
      join(appSupport, 'Google', 'Chrome Canary', 'DevToolsActivePort'),
      join(appSupport, 'Google', 'Chrome Beta', 'DevToolsActivePort'),
      join(appSupport, 'Chromium', 'DevToolsActivePort'),
      join(appSupport, 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort'),
      join(appSupport, 'Microsoft Edge', 'DevToolsActivePort'),
    ]
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    return [
      join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Google', 'Chrome Beta', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Google', 'Chrome SxS', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Chromium', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'),
    ]
  }

  const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  return [
    join(configHome, 'google-chrome', 'DevToolsActivePort'),
    join(configHome, 'google-chrome-beta', 'DevToolsActivePort'),
    join(configHome, 'google-chrome-unstable', 'DevToolsActivePort'),
    join(configHome, 'chromium', 'DevToolsActivePort'),
    join(configHome, 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort'),
    join(configHome, 'microsoft-edge', 'DevToolsActivePort'),
  ]
}

export function parseDevToolsActivePort(content: string): string | null {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length < 2) return null

  const portText = lines[0]!
  const wsPath = lines[1]!
  if (!/^\d+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (!wsPath.startsWith('/') || /\s/.test(wsPath)) return null

  return `ws://127.0.0.1:${port}${wsPath}`
}

export function resolveChromeAttachTarget(options: ResolveChromeAttachOptions = {}): ChromeAttachTarget {
  const explicit = options.cdpUrl?.trim()
  if (explicit) {
    if (!/^wss?:\/\/\S+$/i.test(explicit)) {
      throw new WebViewActionError({
        message: `Invalid Chrome attach URL "${explicit}". Expected a ws:// or wss:// DevTools WebSocket URL.`,
        method: 'open',
      })
    }
    return {
      url: explicit,
      source: 'explicit',
    }
  }

  const readFile: (filePath: string) => ReadPortFileResult = options.readFile
    ? options.readFile
    : options.readText
      ? (filePath) => {
          const text = options.readText!(filePath)
          return text === null ? { ok: false, code: 'ENOENT' } : { ok: true, content: text }
        }
      : defaultReadFile

  const candidates = candidateDevToolsActivePortPaths({
    platform: options.platform,
    homeDir: options.homeDir,
    env: options.env,
  })

  const permissionDeniedPaths: string[] = []

  for (const portFilePath of candidates) {
    const result = readFile(portFilePath)
    if (!result.ok) {
      if (result.code === 'EPERM' || result.code === 'EACCES') {
        permissionDeniedPaths.push(portFilePath)
      }
      continue
    }
    const wsUrl = parseDevToolsActivePort(result.content)
    if (wsUrl) {
      return {
        url: wsUrl,
        source: 'devtools-active-port',
        portFilePath,
      }
    }
  }

  if (permissionDeniedPaths.length > 0) {
    throw new WebViewActionError({
      message: `Permission denied (${permissionDeniedPaths[0]}) while reading Chrome's DevToolsActivePort file. On macOS, grant Full Disk Access to the host app (System Settings -> Privacy & Security -> Full Disk Access) and restart it, or set DSH_WEBVIEW_CDP_URL.`,
      method: 'open',
    })
  }

  throw new WebViewActionError({
    message:
      'Chrome attach mode could not find an active DevToolsActivePort file. Open chrome://inspect/#remote-debugging in Chrome and enable remote debugging, or set DSH_WEBVIEW_CDP_URL to a ws:// DevTools URL.',
    method: 'open',
  })
}

export function isChromeAttachTransportError(message: string): boolean {
  const normalized = message.toLowerCase()
  return (
    normalized.includes('chrome websocket') ||
    normalized.includes('websocket closed') ||
    normalized.includes('econnrefused') ||
    normalized.includes('etimedout') ||
    normalized.includes('failed to connect') ||
    normalized.includes('webview closed')
  )
}
