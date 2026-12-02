import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseRuntimeConfigUpdate, type RuntimeConfigUpdate } from '../shared/protocol.js'

export function defaultDataDirectory(): string {
  return join(homedir(), '.dsh-webview-browser')
}

export function defaultConfigFilePath(): string {
  return process.env.DSH_WEBVIEW_CONFIG_PATH?.trim() || join(defaultDataDirectory(), 'config.json')
}

export function defaultPersistentProfileDir(): string {
  return join(defaultDataDirectory(), 'chrome-profile')
}

export function loadPersistedConfig(configPath: string): RuntimeConfigUpdate | null {
  try {
    const raw = readFileSync(configPath, 'utf8')
    return parseRuntimeConfigUpdate(JSON.parse(raw))
  } catch {
    return null
  }
}

export function savePersistedConfig(configPath: string, update: RuntimeConfigUpdate): void {
  try {
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, `${JSON.stringify(update, null, 2)}\n`, 'utf8')
  } catch {
    // Persistence is best-effort so read-only environments still allow runtime switching.
  }
}
