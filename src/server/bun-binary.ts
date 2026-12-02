import { Effect } from 'effect'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { BunExecutableNotFoundError } from '../shared/errors.js'

export interface ResolvedBunLaunch {
  readonly command: string
  readonly envOverrides?: Readonly<Record<string, string>>
}

export interface ResolveBunOptions {
  readonly explicitPath?: string
  readonly runtimeExecPath?: string
  readonly isBunRuntime?: boolean
  readonly pathEnv?: string
  readonly homeDir?: string
  readonly platform?: NodeJS.Platform
  readonly isExecutable?: (candidate: string) => boolean
}

function defaultIsExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function isStandaloneBunExecutable(execPath: string): boolean {
  const name = basename(execPath).toLowerCase()
  return name === 'bun' || name === 'bun.exe'
}

export function candidateBunPaths(options: ResolveBunOptions = {}): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []
  const add = (value: string | undefined) => {
    const trimmed = value?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    candidates.push(trimmed)
  }

  const platform = options.platform ?? process.platform
  const isBunRuntime =
    options.isBunRuntime ?? typeof (process.versions as Record<string, string | undefined>).bun === 'string'
  const runtimeExecPath = options.runtimeExecPath ?? process.execPath
  const pathEnv = options.pathEnv ?? (process.env.PATH ?? '')
  const home = options.homeDir ?? homedir()

  add(options.explicitPath)
  add(process.env.DSH_WEBVIEW_BUN_PATH)

  // Only reuse process.execPath directly when it is the real `bun` CLI binary,
  // never when running inside a Bun AOT compiled executable (e.g. BeepSeek Harness).
  if (isBunRuntime && isStandaloneBunExecutable(runtimeExecPath)) {
    add(runtimeExecPath)
  }

  const executableName = platform === 'win32' ? 'bun.exe' : 'bun'
  for (const dir of pathEnv.split(delimiter)) {
    if (dir) add(join(dir, executableName))
  }

  if (home) {
    add(join(home, '.local', 'share', 'dsh-plugin-toolchain', 'node_modules', '.bin', executableName))
    add(join(home, '.bun', 'bin', executableName))
  }
  if (platform === 'darwin') {
    add('/opt/homebrew/bin/bun')
    add('/usr/local/bin/bun')
  } else if (platform === 'linux') {
    add('/usr/local/bin/bun')
    add('/usr/bin/bun')
  }

  return candidates
}

export function resolveBunExecutable(
  explicitPathOrOptions?: string | ResolveBunOptions,
): Effect.Effect<ResolvedBunLaunch, BunExecutableNotFoundError> {
  return Effect.suspend(() => {
    const options: ResolveBunOptions =
      typeof explicitPathOrOptions === 'string'
        ? { explicitPath: explicitPathOrOptions }
        : (explicitPathOrOptions ?? {})
    const checkExecutable = options.isExecutable ?? defaultIsExecutableFile
    const candidates = candidateBunPaths(options)
    for (const candidate of candidates) {
      if (checkExecutable(candidate)) {
        return Effect.succeed({ command: candidate })
      }
    }

    const isBunRuntime =
      options.isBunRuntime ?? typeof (process.versions as Record<string, string | undefined>).bun === 'string'
    const runtimeExecPath = options.runtimeExecPath ?? process.execPath
    // Final fallback when hosted inside a Bun AOT binary with no standalone `bun` on disk:
    // BUN_BE_BUN=1 runs the embedded Bun runtime in standard CLI mode.
    if (isBunRuntime && runtimeExecPath && checkExecutable(runtimeExecPath)) {
      return Effect.succeed({
        command: runtimeExecPath,
        envOverrides: { BUN_BE_BUN: '1' },
      })
    }

    return Effect.fail(
      new BunExecutableNotFoundError({
        message:
          'Could not locate a Bun executable (>= 1.4.4 with Bun.WebView). Install Bun or set DSH_WEBVIEW_BUN_PATH.',
        searchedPaths: candidates,
      }),
    )
  })
}
