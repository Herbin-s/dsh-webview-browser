import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const STALE_FILES_TO_CLEAN = ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie'] as const

export interface ManagedHeadedChromeHandle {
  readonly pid?: number
  readonly port: number
  readonly cdpUrl: string
  readonly profileDir: string
  readonly initialUrl?: string
  readonly startedAt: string
  readonly queryActivePageUrl: () => Promise<string | null>
  readonly onExit: (listener: () => void) => void
  readonly close: () => Promise<void>
}

export interface LaunchHeadedChromeOptions {
  readonly profileDir: string
  readonly initialUrl?: string
  readonly chromePath?: string
  readonly timeoutMs?: number
}

export type HeadedChromeLauncher = (options: LaunchHeadedChromeOptions) => Promise<ManagedHeadedChromeHandle>

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveChromeExecutable(options?: {
  readonly preferredPath?: string
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly env?: Record<string, string | undefined>
  readonly isExecutable?: (filePath: string) => boolean
}): string {
  const platform = options?.platform ?? process.platform
  const home = options?.homeDir ?? homedir()
  const env = options?.env ?? process.env
  const check = options?.isExecutable ?? isExecutableFile

  const candidates: string[] = []
  const push = (value: string | undefined) => {
    const trimmed = value?.trim()
    if (trimmed) candidates.push(trimmed)
  }

  push(options?.preferredPath)
  push(env.DSH_WEBVIEW_CHROME_PATH)
  push(env.BUN_CHROME_PATH)

  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else if (platform === 'win32') {
    const programFiles = env.PROGRAMFILES?.trim() || 'C:\\Program Files'
    const programFilesX86 = env['PROGRAMFILES(X86)']?.trim() || 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    candidates.push(
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    )
  } else {
    const pathEnv = env.PATH ?? ''
    const names = [
      'google-chrome-stable',
      'google-chrome',
      'chromium-browser',
      'chromium',
      'brave-browser',
      'microsoft-edge',
      'chrome',
    ]
    for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
      for (const name of names) {
        candidates.push(join(dir, name))
      }
    }
    candidates.push(
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      '/snap/bin/chromium',
    )
  }

  for (const candidate of candidates) {
    if (check(candidate)) return candidate
  }

  throw new Error(
    'Could not find a Chrome-family browser executable. Install Google Chrome or set DSH_WEBVIEW_CHROME_PATH.',
  )
}

export function parseHeadedDevToolsActivePort(content: string): { readonly port: number; readonly wsUrl: string } | null {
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

  return { port, wsUrl: `ws://127.0.0.1:${port}${wsPath}` }
}

async function queryHeadedActivePageUrl(port: number): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: controller.signal })
    if (!response.ok) return null
    const targets = (await response.json()) as Array<{ type?: unknown; url?: unknown }>
    if (!Array.isArray(targets)) return null
    for (const target of targets) {
      if (target?.type === 'page' && typeof target.url === 'string' && /^https?:\/\//i.test(target.url)) {
        return target.url
      }
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function launchManagedHeadedChrome(options: LaunchHeadedChromeOptions): Promise<ManagedHeadedChromeHandle> {
  const chromeBinary = resolveChromeExecutable({ preferredPath: options.chromePath })
  const profileDir = options.profileDir
  await mkdir(profileDir, { recursive: true })

  for (const filename of STALE_FILES_TO_CLEAN) {
    await rm(join(profileDir, filename), { force: true }).catch(() => {})
  }

  const initialUrl = options.initialUrl?.trim() && /^https?:\/\//i.test(options.initialUrl.trim())
    ? options.initialUrl.trim()
    : undefined

  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    ...(initialUrl ? [initialUrl] : []),
  ]

  const child = spawn(chromeBinary, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
  })

  let stderrTail = ''
  let exited = false
  let exitCode: number | null = null
  const exitListeners: Array<() => void> = []

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-1500)
  })

  child.on('exit', (code) => {
    exited = true
    exitCode = code
    for (const listener of exitListeners) {
      try {
        listener()
      } catch {
        // Ignore listener errors during process exit.
      }
    }
  })

  const closeChild = async (): Promise<void> => {
    if (exited) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(killTimer)
        resolve()
      }
      child.once('exit', done)
      const killTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Already exited.
          }
        }
        resolve()
      }, 4000)
      try {
        child.kill('SIGTERM')
      } catch {
        done()
      }
    })
  }

  const portFilePath = join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + (options.timeoutMs ?? 15_000)
  let parsed: { readonly port: number; readonly wsUrl: string } | null = null

  while (Date.now() < deadline) {
    if (exited) {
      const detail = stderrTail.trim() ? ` (${stderrTail.trim()})` : ''
      throw new Error(`Headed Chrome exited before DevTools became ready (code=${String(exitCode)})${detail}`)
    }
    try {
      const content = await readFile(portFilePath, 'utf8')
      parsed = parseHeadedDevToolsActivePort(content)
      if (parsed) break
    } catch {
      // Wait for Chrome to create DevToolsActivePort.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  if (!parsed) {
    await closeChild()
    throw new Error('Timed out waiting for headed Chrome DevToolsActivePort.')
  }

  const startedAt = new Date().toISOString()
  const { port, wsUrl } = parsed

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    port,
    cdpUrl: wsUrl,
    profileDir,
    ...(initialUrl ? { initialUrl } : {}),
    startedAt,
    queryActivePageUrl: () => queryHeadedActivePageUrl(port),
    onExit(listener) {
      if (exited) {
        listener()
      } else {
        exitListeners.push(listener)
      }
    },
    close: closeChild,
  }
}
