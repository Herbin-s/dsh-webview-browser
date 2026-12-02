import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_LOG_BYTES = 512 * 1024
const KEEP_TAIL_BYTES = 128 * 1024

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

export function defaultWorkerLogPath(env: Record<string, string | undefined> = process.env): string {
  const configured = env.DSH_WEBVIEW_LOG_PATH?.trim()
  if (configured) return configured
  return join(homedir(), '.dsh-webview-browser', 'worker.log')
}

export function isLogDisabled(logPath: string | undefined): boolean {
  if (!logPath) return true
  const normalized = logPath.trim().toLowerCase()
  return normalized.length === 0 || normalized === 'off' || normalized === 'none' || normalized === 'false'
}

function formatLogDetail(detail?: Record<string, unknown>): string {
  if (!detail) return ''
  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(detail)) {
    if (value !== undefined) filtered[key] = value
  }
  if (Object.keys(filtered).length === 0) return ''
  try {
    return ` ${JSON.stringify(filtered)}`
  } catch {
    return ''
  }
}

function compactLogFileIfOversized(logPath: string): void {
  try {
    const info = statSync(logPath)
    if (info.size <= MAX_LOG_BYTES) return
    const content = readFileSync(logPath)
    const slice = content.subarray(Math.max(0, content.length - KEEP_TAIL_BYTES))
    const newlineOffset = slice.indexOf(0x0a)
    const trimmed = newlineOffset >= 0 ? slice.subarray(newlineOffset + 1) : slice
    writeFileSync(logPath, trimmed)
  } catch {
    // Ignore rotation errors (file may not exist yet or be read-only).
  }
}

export function appendDiagnosticLog(
  source: 'host' | 'worker',
  level: LogLevel,
  event: string,
  detail?: Record<string, unknown>,
  logPath: string = defaultWorkerLogPath(),
): void {
  if (isLogDisabled(logPath)) return
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    compactLogFileIfOversized(logPath)
    const line = `${new Date().toISOString()} [${source} pid=${process.pid}] [${level}] ${event}${formatLogDetail(detail)}\n`
    appendFileSync(logPath, line, 'utf8')
  } catch {
    // Logging must never break normal WebView operations.
  }
}
