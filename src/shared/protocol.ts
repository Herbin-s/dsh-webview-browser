import { name } from '../../package.json' with { type: 'json' }

export const PLUGIN_ID = name
export const TAB_KIND = 'webview-browser'

export const API_BASE_PATH = `/api/${PLUGIN_ID}`
export const STATE_PATH = `${API_BASE_PATH}/state`
export const SCREENSHOT_PATH = `${API_BASE_PATH}/screenshot`
export const EVENTS_PATH = `${API_BASE_PATH}/events`
export const REFRESH_PATH = `${API_BASE_PATH}/refresh`
export const CONFIG_PATH = `${API_BASE_PATH}/config`
export const PROFILE_SYNC_PATH = `${API_BASE_PATH}/profile-sync`
export const HEADED_WINDOW_PATH = `${API_BASE_PATH}/headed-window`

export const DEFAULT_VIEWPORT_WIDTH = 1280
export const DEFAULT_VIEWPORT_HEIGHT = 800
export const MIN_VIEWPORT_SIZE = 1
export const MAX_VIEWPORT_SIZE = 16384
export const MAX_ACTION_LOG_ENTRIES = 50
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_OPERATION_TIMEOUT_MS = 30_000

export type WebViewBackendType = 'chrome' | 'webkit'
export type WebViewProfileMode = 'ephemeral' | 'persistent' | 'attach'
export type RuntimeModePreset =
  | 'chrome-ephemeral'
  | 'chrome-persistent'
  | 'chrome-attach'
  | 'webkit-ephemeral'
export type PreviewImageMimeType = 'image/webp' | 'image/jpeg' | 'image/png'
export type SessionStatus = 'idle' | 'starting' | 'ready' | 'navigating' | 'error' | 'closed'
export type HeadedWindowStatus = 'closed' | 'human' | 'attached'

export interface HeadedWindowState {
  readonly status: HeadedWindowStatus
  readonly targetProfileDir: string
  readonly initialUrl?: string
  readonly startedAt?: string
  readonly pid?: number
}

export type HeadedWindowAction = 'launch' | 'pause' | 'attach' | 'close'

export interface HeadedWindowRequest {
  readonly action: HeadedWindowAction
  readonly sessionId?: string
  readonly url?: string
}

export interface HeadedWindowResponse {
  readonly headedWindow: HeadedWindowState
  readonly config: PublicRuntimeConfig
  readonly state: SessionStateSnapshot
}

export interface RuntimeConfigUpdate {
  readonly backendType: WebViewBackendType
  readonly profileMode: WebViewProfileMode
  readonly profileDir?: string
  readonly cdpUrl?: string
}

export interface PublicRuntimeConfig {
  readonly backendType: WebViewBackendType
  readonly profileMode: WebViewProfileMode
  readonly profileDir?: string
  readonly cdpUrl?: string
  readonly webkitSupported: boolean
  readonly headedWindow?: HeadedWindowState
}

export type ChromeSyncCategory = 'storage' | 'history' | 'bookmarks'

export const ALL_CHROME_SYNC_CATEGORIES: readonly ChromeSyncCategory[] = [
  'storage',
  'history',
  'bookmarks',
]

export interface ChromeProfileSourceInfo {
  readonly browserId: string
  readonly browserName: string
  readonly profileDirName: string
  readonly displayName: string
  readonly hasStorage: boolean
  readonly hasHistory: boolean
  readonly hasBookmarks: boolean
}

export interface ProfileSyncMetadata {
  readonly syncedAt: string
  readonly browserId: string
  readonly browserName: string
  readonly profileDirName: string
  readonly displayName: string
  readonly categories: readonly ChromeSyncCategory[]
  readonly copiedItems: readonly string[]
  readonly skippedItems: readonly string[]
  readonly warnings: readonly string[]
  readonly targetProfileDir: string
}

export interface ProfileSyncDiscoveryResponse {
  readonly targetProfileDir: string
  readonly profiles: readonly ChromeProfileSourceInfo[]
  readonly permissionDeniedDirs: readonly string[]
  readonly lastSync: ProfileSyncMetadata | null
}

export interface ProfileSyncRequest {
  readonly browserId: string
  readonly profileDirName: string
  readonly categories: readonly ChromeSyncCategory[]
  readonly switchToPersistent?: boolean
  readonly sessionId?: string
}

export interface ProfileSyncResult {
  readonly sync: ProfileSyncMetadata
  readonly config: PublicRuntimeConfig
  readonly state: SessionStateSnapshot
}

export interface ViewportSize {
  readonly width: number
  readonly height: number
}

export interface WebViewRuntimeConfig {
  readonly backendType: WebViewBackendType
  readonly profileMode: WebViewProfileMode
  readonly profileDir?: string
  readonly cdpUrl?: string
  readonly chromePath?: string
  readonly defaultWidth: number
  readonly defaultHeight: number
  readonly idleTimeoutMs: number
  readonly bunPath?: string
}

export interface ActionLogEntry {
  readonly id: string
  readonly tool: string
  readonly summary: string
  readonly status: 'ok' | 'error'
  readonly durationMs: number
  readonly timestamp: string
  readonly error?: string
}

export interface SessionStateSnapshot {
  readonly sessionId: string
  readonly status: SessionStatus
  readonly url: string
  readonly title: string
  readonly viewport: ViewportSize
  readonly backendType: WebViewBackendType
  readonly profileMode: WebViewProfileMode
  readonly headedWindowStatus?: HeadedWindowStatus
  readonly screenshotVersion: number
  readonly screenshotMimeType: PreviewImageMimeType | null
  readonly screenshotWidth: number | null
  readonly screenshotHeight: number | null
  readonly lastUpdatedAt: string | null
  readonly error: string | null
  readonly actions: readonly ActionLogEntry[]
}

export type PreviewStreamEvent =
  | { readonly type: 'snapshot'; readonly state: SessionStateSnapshot }
  | { readonly type: 'heartbeat'; readonly timestamp: string }

export interface SerializedWorkerError {
  readonly tag: string
  readonly message: string
  readonly code?: string
}

export type KeyModifier = 'Shift' | 'Control' | 'Alt' | 'Meta'
export type MouseButton = 'left' | 'right' | 'middle'
export type ScrollBlock = 'start' | 'center' | 'end' | 'nearest'

export interface OpenParams {
  readonly url: string
  readonly width?: number
  readonly height?: number
  readonly waitUntilLoad?: boolean
}

export interface HistoryParams {
  readonly action: 'back' | 'forward' | 'reload'
}

export interface ClickParams {
  readonly selector?: string
  readonly x?: number
  readonly y?: number
  readonly button?: MouseButton
  readonly clickCount?: 1 | 2 | 3
  readonly modifiers?: readonly KeyModifier[]
  readonly timeoutMs?: number
}

export interface TypeParams {
  readonly text: string
  readonly selector?: string
  readonly clearFirst?: boolean
  readonly pressEnter?: boolean
  readonly timeoutMs?: number
}

export interface PressParams {
  readonly key: string
  readonly modifiers?: readonly KeyModifier[]
}

export interface ScrollParams {
  readonly dx?: number
  readonly dy?: number
  readonly selector?: string
  readonly block?: ScrollBlock
  readonly timeoutMs?: number
}

export interface ResizeParams {
  readonly width: number
  readonly height: number
}

export interface EvaluateParams {
  readonly script: string
}

export interface InspectParams {
  readonly maxTextLength?: number
  readonly maxElements?: number
}

export interface ScreenshotParams {
  readonly fullPage?: boolean
  readonly format?: 'png' | 'jpeg' | 'webp'
  readonly quality?: number
}

export interface RefreshParams {
  readonly force?: boolean
}

export type WorkerMethodMap = {
  open: OpenParams
  history: HistoryParams
  click: ClickParams
  type: TypeParams
  press: PressParams
  scroll: ScrollParams
  resize: ResizeParams
  evaluate: EvaluateParams
  inspect: InspectParams
  screenshot: ScreenshotParams
  refresh: RefreshParams
  close: Record<string, never>
  shutdown: Record<string, never>
}

export type WorkerMethod = keyof WorkerMethodMap

export interface WorkerRequest<M extends WorkerMethod = WorkerMethod> {
  readonly kind: 'request'
  readonly id: string
  readonly sessionId: string
  readonly method: M
  readonly params: WorkerMethodMap[M]
}

export type WorkerResponse =
  | { readonly kind: 'response'; readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly kind: 'response'; readonly id: string; readonly ok: false; readonly error: SerializedWorkerError }

export type WorkerEvent =
  | { readonly kind: 'event'; readonly event: 'ready'; readonly backendType: WebViewBackendType; readonly profileMode: WebViewProfileMode }
  | { readonly kind: 'event'; readonly event: 'navigated'; readonly sessionId: string; readonly url: string; readonly title: string; readonly timestamp: string }
  | { readonly kind: 'event'; readonly event: 'navigationFailed'; readonly sessionId: string; readonly message: string; readonly timestamp: string }
  | {
      readonly kind: 'event'
      readonly event: 'previewFrame'
      readonly sessionId: string
      readonly url: string
      readonly title: string
      readonly viewport: ViewportSize
      readonly mimeType: PreviewImageMimeType
      readonly base64: string
      readonly width: number
      readonly height: number
      readonly timestamp: string
    }
  | { readonly kind: 'event'; readonly event: 'closed'; readonly sessionId: string; readonly timestamp: string }
  | { readonly kind: 'event'; readonly event: 'console'; readonly sessionId: string; readonly level: string; readonly text: string; readonly timestamp: string }

export type WorkerStdoutMessage = WorkerResponse | WorkerEvent

export interface InspectElementSummary {
  readonly tag: string
  readonly role?: string
  readonly text: string
  readonly href?: string
  readonly selectorHint: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface InspectResult {
  readonly url: string
  readonly title: string
  readonly viewport: {
    readonly width: number
    readonly height: number
    readonly devicePixelRatio: number
  }
  readonly scroll: {
    readonly width: number
    readonly height: number
    readonly x: number
    readonly y: number
    readonly hasHorizontalOverflow: boolean
  }
  readonly bodyText: string
  readonly elements: readonly InspectElementSummary[]
}

export interface ScreenshotWorkerResult {
  readonly url: string
  readonly title: string
  readonly viewport: ViewportSize
  readonly mimeType: PreviewImageMimeType
  readonly base64: string
  readonly width: number
  readonly height: number
  readonly fullPage: boolean
}

export interface NavigationWorkerResult {
  readonly url: string
  readonly title: string
  readonly viewport: ViewportSize
}

export function clampViewportDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  const rounded = Math.round(value)
  if (rounded < MIN_VIEWPORT_SIZE) return MIN_VIEWPORT_SIZE
  if (rounded > MAX_VIEWPORT_SIZE) return MAX_VIEWPORT_SIZE
  return rounded
}

export function createIdleSnapshot(
  sessionId: string,
  config: Pick<WebViewRuntimeConfig, 'backendType' | 'profileMode' | 'defaultWidth' | 'defaultHeight'>,
  headedWindowStatus: HeadedWindowStatus = 'closed',
): SessionStateSnapshot {
  return {
    sessionId,
    status: 'idle',
    url: '',
    title: '',
    viewport: { width: config.defaultWidth, height: config.defaultHeight },
    backendType: config.backendType,
    profileMode: config.profileMode,
    headedWindowStatus,
    screenshotVersion: 0,
    screenshotMimeType: null,
    screenshotWidth: null,
    screenshotHeight: null,
    lastUpdatedAt: null,
    error: null,
    actions: [],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSessionStatus(value: unknown): value is SessionStatus {
  return (
    value === 'idle' ||
    value === 'starting' ||
    value === 'ready' ||
    value === 'navigating' ||
    value === 'error' ||
    value === 'closed'
  )
}

function isBackendType(value: unknown): value is WebViewBackendType {
  return value === 'chrome' || value === 'webkit'
}

function isProfileMode(value: unknown): value is WebViewProfileMode {
  return value === 'ephemeral' || value === 'persistent' || value === 'attach'
}

function isHeadedWindowStatus(value: unknown): value is HeadedWindowStatus {
  return value === 'closed' || value === 'human' || value === 'attached'
}

function isPreviewMimeType(value: unknown): value is PreviewImageMimeType {
  return value === 'image/webp' || value === 'image/jpeg' || value === 'image/png'
}

function parseActionLogEntry(value: unknown): ActionLogEntry | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.tool !== 'string' ||
    typeof value.summary !== 'string' ||
    (value.status !== 'ok' && value.status !== 'error') ||
    typeof value.durationMs !== 'number' ||
    typeof value.timestamp !== 'string'
  ) {
    return null
  }
  if (value.error !== undefined && typeof value.error !== 'string') return null
  return {
    id: value.id,
    tool: value.tool,
    summary: value.summary,
    status: value.status,
    durationMs: value.durationMs,
    timestamp: value.timestamp,
    ...(value.error !== undefined ? { error: value.error } : {}),
  }
}

export function parseSessionStateSnapshot(value: unknown): SessionStateSnapshot | null {
  if (!isRecord(value)) return null
  if (
    typeof value.sessionId !== 'string' ||
    !isSessionStatus(value.status) ||
    typeof value.url !== 'string' ||
    typeof value.title !== 'string' ||
    !isRecord(value.viewport) ||
    typeof value.viewport.width !== 'number' ||
    typeof value.viewport.height !== 'number' ||
    !isBackendType(value.backendType) ||
    !isProfileMode(value.profileMode) ||
    typeof value.screenshotVersion !== 'number' ||
    !Array.isArray(value.actions)
  ) {
    return null
  }
  const mimeType = value.screenshotMimeType
  if (mimeType !== null && !isPreviewMimeType(mimeType)) return null
  if (value.screenshotWidth !== null && typeof value.screenshotWidth !== 'number') return null
  if (value.screenshotHeight !== null && typeof value.screenshotHeight !== 'number') return null
  if (value.lastUpdatedAt !== null && typeof value.lastUpdatedAt !== 'string') return null
  if (value.error !== null && typeof value.error !== 'string') return null
  if (value.headedWindowStatus !== undefined && !isHeadedWindowStatus(value.headedWindowStatus)) return null

  const actions: ActionLogEntry[] = []
  for (const rawEntry of value.actions) {
    const parsed = parseActionLogEntry(rawEntry)
    if (!parsed) return null
    actions.push(parsed)
  }

  return {
    sessionId: value.sessionId,
    status: value.status,
    url: value.url,
    title: value.title,
    viewport: { width: value.viewport.width, height: value.viewport.height },
    backendType: value.backendType,
    profileMode: value.profileMode,
    ...(value.headedWindowStatus !== undefined ? { headedWindowStatus: value.headedWindowStatus } : {}),
    screenshotVersion: value.screenshotVersion,
    screenshotMimeType: mimeType,
    screenshotWidth: value.screenshotWidth,
    screenshotHeight: value.screenshotHeight,
    lastUpdatedAt: value.lastUpdatedAt,
    error: value.error,
    actions,
  }
}

export function parsePreviewStreamEvent(value: unknown): PreviewStreamEvent | null {
  if (!isRecord(value)) return null
  if (value.type === 'heartbeat' && typeof value.timestamp === 'string') {
    return { type: 'heartbeat', timestamp: value.timestamp }
  }
  if (value.type === 'snapshot') {
    const state = parseSessionStateSnapshot(value.state)
    return state ? { type: 'snapshot', state } : null
  }
  return null
}

export function parseSessionIdParam(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : null
}

export function presetFromConfig(
  backendType: WebViewBackendType,
  profileMode: WebViewProfileMode,
): RuntimeModePreset {
  if (backendType === 'webkit') return 'webkit-ephemeral'
  if (profileMode === 'persistent') return 'chrome-persistent'
  if (profileMode === 'attach') return 'chrome-attach'
  return 'chrome-ephemeral'
}

export function configUpdateFromPreset(preset: RuntimeModePreset): RuntimeConfigUpdate {
  switch (preset) {
    case 'chrome-persistent':
      return { backendType: 'chrome', profileMode: 'persistent' }
    case 'chrome-attach':
      return { backendType: 'chrome', profileMode: 'attach' }
    case 'webkit-ephemeral':
      return { backendType: 'webkit', profileMode: 'ephemeral' }
    default:
      return { backendType: 'chrome', profileMode: 'ephemeral' }
  }
}

export function parseRuntimeConfigUpdate(value: unknown): RuntimeConfigUpdate | null {
  if (!isRecord(value)) return null
  if (typeof value.preset === 'string') {
    if (
      value.preset === 'chrome-ephemeral' ||
      value.preset === 'chrome-persistent' ||
      value.preset === 'chrome-attach' ||
      value.preset === 'webkit-ephemeral'
    ) {
      const base = configUpdateFromPreset(value.preset)
      const profileDir = typeof value.profileDir === 'string' && value.profileDir.trim() ? value.profileDir.trim() : undefined
      const cdpUrl = typeof value.cdpUrl === 'string' && value.cdpUrl.trim() ? value.cdpUrl.trim() : undefined
      return {
        ...base,
        ...(profileDir !== undefined ? { profileDir } : {}),
        ...(cdpUrl !== undefined ? { cdpUrl } : {}),
      }
    }
    return null
  }
  if (!isBackendType(value.backendType) || !isProfileMode(value.profileMode)) return null
  const profileDir = typeof value.profileDir === 'string' && value.profileDir.trim() ? value.profileDir.trim() : undefined
  const cdpUrl = typeof value.cdpUrl === 'string' && value.cdpUrl.trim() ? value.cdpUrl.trim() : undefined
  return {
    backendType: value.backendType,
    profileMode: value.backendType === 'webkit' ? 'ephemeral' : value.profileMode,
    ...(profileDir !== undefined ? { profileDir } : {}),
    ...(cdpUrl !== undefined ? { cdpUrl } : {}),
  }
}

export function isChromeSyncCategory(value: unknown): value is ChromeSyncCategory {
  return value === 'storage' || value === 'history' || value === 'bookmarks'
}

export function parseProfileSyncRequest(value: unknown): ProfileSyncRequest | null {
  if (!isRecord(value)) return null
  if (typeof value.browserId !== 'string' || typeof value.profileDirName !== 'string') return null
  const browserId = value.browserId.trim()
  const profileDirName = value.profileDirName.trim()
  if (!browserId || !/^(?:Default|Profile \d+)$/.test(profileDirName)) return null
  if (!Array.isArray(value.categories)) return null

  const seen = new Set<ChromeSyncCategory>()
  for (const item of value.categories) {
    if (!isChromeSyncCategory(item)) return null
    seen.add(item)
  }
  if (seen.size === 0) return null

  const switchToPersistent = typeof value.switchToPersistent === 'boolean' ? value.switchToPersistent : undefined
  const sessionId = typeof value.sessionId === 'string' ? parseSessionIdParam(value.sessionId) ?? undefined : undefined

  return {
    browserId,
    profileDirName,
    categories: [...seen],
    ...(switchToPersistent !== undefined ? { switchToPersistent } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

export function parseHeadedWindowRequest(value: unknown): HeadedWindowRequest | null {
  if (!isRecord(value)) return null
  if (
    value.action !== 'launch' &&
    value.action !== 'pause' &&
    value.action !== 'attach' &&
    value.action !== 'close'
  ) {
    return null
  }
  const sessionId = typeof value.sessionId === 'string' ? parseSessionIdParam(value.sessionId) ?? undefined : undefined
  const url = typeof value.url === 'string' && value.url.trim().length > 0 ? value.url.trim() : undefined
  return {
    action: value.action,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(url !== undefined ? { url } : {}),
  }
}
