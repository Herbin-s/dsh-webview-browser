import { Deferred, Effect, Exit, Fiber, PubSub, Scope, Semaphore } from 'effect'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  WorkerCrashedError,
  WorkerProtocolError,
  WorkerStartupError,
  WebViewAbortedError,
  WebViewActionError,
  WebViewTimeoutError,
  deserializeWorkerError,
  formatUnknownError,
  type WebViewError,
} from '../shared/errors.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_OPERATION_TIMEOUT_MS,
  DEFAULT_VIEWPORT_HEIGHT,
  DEFAULT_VIEWPORT_WIDTH,
  MAX_ACTION_LOG_ENTRIES,
  clampViewportDimension,
  createIdleSnapshot,
  type ActionLogEntry,
  type HeadedWindowResponse,
  type HeadedWindowState,
  type HeadedWindowStatus,
  type PreviewImageMimeType,
  type PreviewStreamEvent,
  type ProfileSyncDiscoveryResponse,
  type ProfileSyncRequest,
  type ProfileSyncResult,
  type PublicRuntimeConfig,
  type RuntimeConfigUpdate,
  type SessionStateSnapshot,
  type WebViewBackendType,
  type WebViewProfileMode,
  type WebViewRuntimeConfig,
  type WorkerEvent,
  type WorkerMethod,
  type WorkerMethodMap,
  type WorkerRequest,
  type WorkerStdoutMessage,
} from '../shared/protocol.js'
import { resolveBunExecutable } from './bun-binary.js'
import {
  defaultConfigFilePath,
  defaultPersistentProfileDir,
  loadPersistedConfig,
  savePersistedConfig,
} from './config-store.js'
import {
  launchManagedHeadedChrome,
  type HeadedChromeLauncher,
  type ManagedHeadedChromeHandle,
} from './headed-chrome.js'
import {
  discoverChromeProfiles,
  syncChromeProfileSnapshot,
  type ChromeBrowserRoot,
} from './profile-sync.js'
import { appendDiagnosticLog, defaultWorkerLogPath } from '../shared/worker-log.js'

export interface CachedScreenshot {
  readonly version: number
  readonly mimeType: PreviewImageMimeType
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
  readonly capturedAt: string
}

export interface SessionPubSubMessage {
  readonly sessionId: string
  readonly event: PreviewStreamEvent
}

export interface WorkerTransport {
  readonly send: (request: WorkerRequest) => void
  readonly close: () => Promise<void>
}

export interface WorkerTransportCallbacks {
  readonly onMessage: (message: WorkerStdoutMessage) => void
  readonly onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void
}

export type WorkerTransportFactory = (
  config: WebViewRuntimeConfig,
  callbacks: WorkerTransportCallbacks,
) => Effect.Effect<WorkerTransport, WebViewError>

interface SessionRecord {
  state: SessionStateSnapshot
  screenshot: CachedScreenshot | null
  lastActiveAt: number
}

export interface WebViewSupervisorOptions {
  readonly config?: Partial<WebViewRuntimeConfig>
  readonly workerScriptPath?: string
  readonly transportFactory?: WorkerTransportFactory
  readonly operationTimeoutMs?: number
  readonly persistConfig?: boolean
  readonly configFilePath?: string
  readonly logFilePath?: string
  readonly chromeBrowserRoots?: readonly ChromeBrowserRoot[]
  readonly headedChromeLauncher?: HeadedChromeLauncher
}

export function resolveRuntimeConfig(
  overrides?: Partial<WebViewRuntimeConfig>,
  persisted?: RuntimeConfigUpdate | null,
): WebViewRuntimeConfig {
  const envBackend = process.env.DSH_WEBVIEW_BACKEND?.trim().toLowerCase()
  const backendType: WebViewBackendType =
    overrides?.backendType ??
    (envBackend === 'webkit' || envBackend === 'chrome' ? envBackend : undefined) ??
    persisted?.backendType ??
    'chrome'

  const envProfileMode = process.env.DSH_WEBVIEW_PROFILE_MODE?.trim().toLowerCase()
  const resolvedProfileMode: WebViewProfileMode =
    overrides?.profileMode ??
    (envProfileMode === 'persistent' || envProfileMode === 'attach' || envProfileMode === 'ephemeral'
      ? envProfileMode
      : undefined) ??
    persisted?.profileMode ??
    'ephemeral'
  const profileMode: WebViewProfileMode = backendType === 'webkit' ? 'ephemeral' : resolvedProfileMode

  const explicitProfileDir =
    overrides?.profileDir ?? process.env.DSH_WEBVIEW_PROFILE_DIR?.trim() ?? persisted?.profileDir
  const profileDir = profileMode === 'persistent' ? explicitProfileDir || defaultPersistentProfileDir() : explicitProfileDir
  const cdpUrl = overrides?.cdpUrl ?? process.env.DSH_WEBVIEW_CDP_URL?.trim() ?? persisted?.cdpUrl
  const chromePath = overrides?.chromePath ?? process.env.DSH_WEBVIEW_CHROME_PATH?.trim()
  const bunPath = overrides?.bunPath ?? process.env.DSH_WEBVIEW_BUN_PATH?.trim()

  const envWidth = Number(process.env.DSH_WEBVIEW_WIDTH)
  const envHeight = Number(process.env.DSH_WEBVIEW_HEIGHT)
  const envIdle = Number(process.env.DSH_WEBVIEW_IDLE_TIMEOUT_MS)

  return {
    backendType,
    profileMode,
    ...(profileDir ? { profileDir } : {}),
    ...(cdpUrl ? { cdpUrl } : {}),
    ...(chromePath ? { chromePath } : {}),
    ...(bunPath ? { bunPath } : {}),
    defaultWidth: clampViewportDimension(overrides?.defaultWidth ?? envWidth, DEFAULT_VIEWPORT_WIDTH),
    defaultHeight: clampViewportDimension(overrides?.defaultHeight ?? envHeight, DEFAULT_VIEWPORT_HEIGHT),
    idleTimeoutMs:
      typeof overrides?.idleTimeoutMs === 'number' && overrides.idleTimeoutMs > 0
        ? overrides.idleTimeoutMs
        : Number.isFinite(envIdle) && envIdle > 0
          ? envIdle
          : DEFAULT_IDLE_TIMEOUT_MS,
  }
}

export function defaultWorkerScriptPath(): string {
  const builtPath = fileURLToPath(new URL('./worker.js', import.meta.url))
  if (existsSync(builtPath)) return builtPath
  return fileURLToPath(new URL('../worker/webview-worker.ts', import.meta.url))
}

function createBunSubprocessTransportFactory(workerScriptPath: string, logFilePath: string): WorkerTransportFactory {
  return (config, callbacks) =>
    Effect.gen(function* () {
      const bunLaunch = yield* resolveBunExecutable(config.bunPath)
      appendDiagnosticLog(
        'host',
        'INFO',
        'worker.spawn',
        {
          command: bunLaunch.command,
          useBunBeBun: Boolean(bunLaunch.envOverrides?.BUN_BE_BUN),
          backendType: config.backendType,
          profileMode: config.profileMode,
          workerScriptPath,
        },
        logFilePath,
      )
      const child = yield* Effect.try({
        try: () =>
          spawn(bunLaunch.command, ['--no-env-file', workerScriptPath], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
              ...process.env,
              ...(bunLaunch.envOverrides ?? {}),
              DSH_WEBVIEW_WORKER_CONFIG: JSON.stringify(config),
              DSH_WEBVIEW_LOG_PATH: logFilePath,
            },
          }),
        catch: (error) => {
          const message = `Failed to spawn Bun WebView worker (${bunLaunch.command}): ${formatUnknownError(error)}`
          appendDiagnosticLog('host', 'ERROR', 'worker.spawn_failed', { command: bunLaunch.command, error: message }, logFilePath)
          return new WorkerStartupError({
            message,
            cause: error,
          })
        },
      })

      return attachChildProcess(child, callbacks, logFilePath)
    })
}

function attachChildProcess(
  child: ChildProcessWithoutNullStreams,
  callbacks: WorkerTransportCallbacks,
  logFilePath: string,
): WorkerTransport {
  let stdoutBuffer = ''
  let stderrTail = ''
  let exited = false

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdoutBuffer += chunk
    let newlineIndex = stdoutBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim()
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
      if (line.length > 0) {
        try {
          const parsed = JSON.parse(line) as WorkerStdoutMessage
          callbacks.onMessage(parsed)
        } catch {
          stderrTail = `${stderrTail}\nMalformed worker stdout: ${line.slice(0, 200)}`.slice(-2000)
          appendDiagnosticLog('host', 'WARN', 'worker.stdout_malformed', { line: line.slice(0, 200) }, logFilePath)
        }
      }
      newlineIndex = stdoutBuffer.indexOf('\n')
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-2000)
    const trimmed = chunk.trim()
    if (trimmed) {
      appendDiagnosticLog('host', 'WARN', 'worker.stderr', { text: trimmed.slice(0, 500) }, logFilePath)
    }
  })

  child.on('exit', (code, signal) => {
    exited = true
    appendDiagnosticLog(
      'host',
      code === 0 || signal === 'SIGTERM' ? 'INFO' : 'ERROR',
      'worker.exit',
      { code, signal, stderrTail: stderrTail.trim() || undefined },
      logFilePath,
    )
    callbacks.onExit({ code, signal, stderrTail: stderrTail.trim() })
  })

  child.on('error', (error) => {
    stderrTail = `${stderrTail}\nWorker process error: ${error.message}`.slice(-2000)
    appendDiagnosticLog('host', 'ERROR', 'worker.error', { error: error.message }, logFilePath)
  })

  return {
    send(request) {
      if (exited || child.stdin.destroyed) return
      child.stdin.write(`${JSON.stringify(request)}\n`)
    },
    async close() {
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
              // Process already gone.
            }
          }
          resolve()
        }, 1500)
        try {
          child.stdin.end()
          child.kill('SIGTERM')
        } catch {
          done()
        }
      })
    },
  }
}

export class WebViewSupervisor {
  private _config: WebViewRuntimeConfig
  private readonly persistConfig: boolean
  private readonly configFilePath: string
  private readonly logFilePath: string
  private readonly chromeBrowserRoots?: readonly ChromeBrowserRoot[]
  private readonly headedChromeLauncher: HeadedChromeLauncher
  private readonly operationTimeoutMs: number
  private readonly transportFactory: WorkerTransportFactory
  private readonly startLock = Semaphore.makeUnsafe(1)
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly pending = new Map<string, Deferred.Deferred<unknown, WebViewError>>()
  private readonly scope: Scope.Closeable
  private readonly pubsub: PubSub.PubSub<SessionPubSubMessage>
  private readonly idleTimer: ReturnType<typeof setInterval>
  private transport: WorkerTransport | null = null
  private readyDeferred: Deferred.Deferred<void, WebViewError> | null = null
  private headedHandle: ManagedHeadedChromeHandle | null = null
  private headedStatus: HeadedWindowStatus = 'closed'
  private disposed = false

  constructor(options: WebViewSupervisorOptions = {}) {
    this.persistConfig = options.persistConfig ?? options.transportFactory === undefined
    this.configFilePath = options.configFilePath ?? defaultConfigFilePath()
    this.logFilePath =
      options.logFilePath ?? (this.persistConfig ? defaultWorkerLogPath() : (process.env.DSH_WEBVIEW_LOG_PATH?.trim() || 'off'))
    this.chromeBrowserRoots = options.chromeBrowserRoots
    this.headedChromeLauncher = options.headedChromeLauncher ?? launchManagedHeadedChrome
    const persisted = this.persistConfig ? loadPersistedConfig(this.configFilePath) : null
    this._config = resolveRuntimeConfig(options.config, persisted)
    this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS
    const workerScript = options.workerScriptPath ?? defaultWorkerScriptPath()
    this.transportFactory = options.transportFactory ?? createBunSubprocessTransportFactory(workerScript, this.logFilePath)
    this.scope = Effect.runSync(Scope.make())
    this.pubsub = Effect.runSync(PubSub.unbounded<SessionPubSubMessage>())

    const sweepMs = Math.max(5_000, Math.min(60_000, Math.floor(this._config.idleTimeoutMs / 3)))
    this.idleTimer = setInterval(() => {
      void this.evictIdleSessions()
    }, sweepMs)
    this.idleTimer.unref?.()

    Effect.runSync(
      Scope.addFinalizer(
        this.scope,
        Effect.gen({ self: this }, function* () {
          clearInterval(this.idleTimer)
          yield* this.stopActiveWorkerLocked('WebView supervisor disposed')
          yield* this.closeHeadedHandleLocked()
          yield* PubSub.shutdown(this.pubsub)
        }),
      ),
    )
  }

  private stopActiveWorkerLocked(reason: string): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const activeTransport = this.transport
      this.transport = null
      this.readyDeferred = null
      this.failAllPending(new WorkerCrashedError({ message: reason }))
      if (activeTransport) {
        yield* Effect.promise(async () => {
          try {
            activeTransport.send({
              kind: 'request',
              id: randomUUID(),
              sessionId: '__host__',
              method: 'shutdown',
              params: {},
            })
          } catch {
            // Ignore broken pipe when shutting down old worker.
          }
          await activeTransport.close()
        })
      }
    })
  }

  private closeHeadedHandleLocked(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const handle = this.headedHandle
      this.headedHandle = null
      this.headedStatus = 'closed'
      if (handle) {
        yield* Effect.promise(() => handle.close())
      }
    })
  }

  get config(): WebViewRuntimeConfig {
    return this._config
  }

  getHeadedWindowState(): HeadedWindowState {
    const handle = this.headedHandle
    return {
      status: this.headedStatus,
      targetProfileDir: this.resolvedPersistentProfileDir(),
      ...(handle?.initialUrl ? { initialUrl: handle.initialUrl } : {}),
      ...(handle?.startedAt ? { startedAt: handle.startedAt } : {}),
      ...(handle?.pid !== undefined ? { pid: handle.pid } : {}),
    }
  }

  getPublicConfig(): PublicRuntimeConfig {
    return {
      backendType: this._config.backendType,
      profileMode: this._config.profileMode,
      ...(this._config.profileDir ? { profileDir: this._config.profileDir } : {}),
      ...(this._config.cdpUrl ? { cdpUrl: this._config.cdpUrl } : {}),
      webkitSupported: process.platform === 'darwin',
      headedWindow: this.getHeadedWindowState(),
    }
  }

  async reconfigure(update: RuntimeConfigUpdate): Promise<PublicRuntimeConfig> {
    if (update.backendType === 'webkit' && process.platform !== 'darwin') {
      throw new Error('WebKit backend is only supported on macOS.')
    }
    const nextProfileMode: WebViewProfileMode = update.backendType === 'webkit' ? 'ephemeral' : update.profileMode
    const nextProfileDir =
      nextProfileMode === 'persistent'
        ? update.profileDir || this._config.profileDir || defaultPersistentProfileDir()
        : update.profileDir ?? this._config.profileDir
    const nextCdpUrl = nextProfileMode === 'attach' ? (update.cdpUrl ?? this._config.cdpUrl) : undefined

    const nextConfig: WebViewRuntimeConfig = {
      ...this._config,
      backendType: update.backendType,
      profileMode: nextProfileMode,
      ...(nextProfileDir ? { profileDir: nextProfileDir } : {}),
      ...(nextCdpUrl ? { cdpUrl: nextCdpUrl } : {}),
    }

    await Effect.runPromise(
      this.startLock.withPermit(
        Effect.gen({ self: this }, function* () {
          yield* this.stopActiveWorkerLocked('WebView worker restarted after mode change')
          yield* this.closeHeadedHandleLocked()
          this._config = nextConfig
          appendDiagnosticLog(
            'host',
            'INFO',
            'config.reconfigure',
            {
              backendType: nextConfig.backendType,
              profileMode: nextConfig.profileMode,
              cdpUrl: nextConfig.cdpUrl,
            },
            this.logFilePath,
          )
          if (this.persistConfig) {
            savePersistedConfig(this.configFilePath, {
              backendType: nextConfig.backendType,
              profileMode: nextConfig.profileMode,
              ...(nextConfig.profileDir ? { profileDir: nextConfig.profileDir } : {}),
              ...(nextConfig.cdpUrl ? { cdpUrl: nextConfig.cdpUrl } : {}),
            })
          }

          const now = new Date().toISOString()
          for (const [sessionId, record] of this.sessions.entries()) {
            record.screenshot = null
            record.lastActiveAt = Date.now()
            record.state = {
              ...record.state,
              status: 'idle',
              url: '',
              title: '',
              backendType: nextConfig.backendType,
              profileMode: nextConfig.profileMode,
              headedWindowStatus: this.headedStatus,
              screenshotMimeType: null,
              screenshotWidth: null,
              screenshotHeight: null,
              lastUpdatedAt: now,
              error: null,
            }
            this.publishState(sessionId, record.state)
          }
        }),
      ),
    )

    return this.getPublicConfig()
  }

  private resolvedPersistentProfileDir(): string {
    return this._config.profileDir || defaultPersistentProfileDir()
  }

  getProfileSyncInfo(): ProfileSyncDiscoveryResponse {
    return discoverChromeProfiles({
      targetProfileDir: this.resolvedPersistentProfileDir(),
      ...(this.chromeBrowserRoots ? { browserRoots: this.chromeBrowserRoots } : {}),
    })
  }

  async syncProfileFromChrome(request: ProfileSyncRequest): Promise<ProfileSyncResult> {
    const targetProfileDir = this.resolvedPersistentProfileDir()
    const switchToPersistent = request.switchToPersistent !== false

    const syncMetadata = await Effect.runPromise(
      this.startLock.withPermit(
        Effect.gen({ self: this }, function* () {
          // Stop any active worker and headed Chrome first so no Chromium process holds locks in targetProfileDir.
          yield* this.stopActiveWorkerLocked('WebView worker restarted for Chrome profile sync')
          yield* this.closeHeadedHandleLocked()

          const metadata = yield* Effect.tryPromise({
            try: () =>
              syncChromeProfileSnapshot({
                targetProfileDir,
                browserId: request.browserId,
                profileDirName: request.profileDirName,
                categories: request.categories,
                ...(this.chromeBrowserRoots ? { browserRoots: this.chromeBrowserRoots } : {}),
              }),
            catch: (error) =>
              new WebViewActionError({
                message: error instanceof Error ? error.message : String(error),
              }),
          })

          if (switchToPersistent) {
            const { cdpUrl: _droppedCdp, ...restConfig } = this._config
            const nextConfig: WebViewRuntimeConfig = {
              ...restConfig,
              backendType: 'chrome',
              profileMode: 'persistent',
              profileDir: targetProfileDir,
            }
            this._config = nextConfig
            if (this.persistConfig) {
              savePersistedConfig(this.configFilePath, {
                backendType: nextConfig.backendType,
                profileMode: nextConfig.profileMode,
                profileDir: targetProfileDir,
              })
            }
          }

          appendDiagnosticLog(
            'host',
            'INFO',
            'profile.sync',
            {
              browserId: metadata.browserId,
              profileDirName: metadata.profileDirName,
              categories: metadata.categories,
              copiedItems: metadata.copiedItems,
              skippedItems: metadata.skippedItems,
              warningCount: metadata.warnings.length,
              switchToPersistent,
              targetProfileDir,
            },
            this.logFilePath,
          )

          const now = new Date().toISOString()
          for (const [sessionId, record] of this.sessions.entries()) {
            record.screenshot = null
            record.lastActiveAt = Date.now()
            record.state = {
              ...record.state,
              status: 'idle',
              url: '',
              title: '',
              backendType: this._config.backendType,
              profileMode: this._config.profileMode,
              headedWindowStatus: this.headedStatus,
              screenshotMimeType: null,
              screenshotWidth: null,
              screenshotHeight: null,
              lastUpdatedAt: now,
              error: null,
            }
            this.publishState(sessionId, record.state)
          }

          return metadata
        }),
      ),
    )

    const sessionId = request.sessionId ?? 'default'
    return {
      sync: syncMetadata,
      config: this.getPublicConfig(),
      state: this.getState(sessionId),
    }
  }

  private async handleHeadedChromeExited(exitedHandle: ManagedHeadedChromeHandle): Promise<void> {
    if (this.disposed) return
    await Effect.runPromise(
      this.startLock.withPermit(
        Effect.gen({ self: this }, function* () {
          if (this.headedHandle !== exitedHandle) return
          const targetProfileDir = this.resolvedPersistentProfileDir()
          const wasAttached = this.headedStatus === 'attached'
          this.headedHandle = null
          this.headedStatus = 'closed'

          if (wasAttached) {
            yield* this.stopActiveWorkerLocked('Headed Chrome window closed by user')
          }

          const { cdpUrl: _droppedCdp, ...restConfig } = this._config
          this._config = {
            ...restConfig,
            backendType: 'chrome',
            profileMode: 'persistent',
            profileDir: targetProfileDir,
          }

          appendDiagnosticLog(
            'host',
            'INFO',
            'headed.exited',
            { pid: exitedHandle.pid, wasAttached, targetProfileDir },
            this.logFilePath,
          )

          const now = new Date().toISOString()
          for (const [sessionId, record] of this.sessions.entries()) {
            record.screenshot = wasAttached ? null : record.screenshot
            record.lastActiveAt = Date.now()
            record.state = {
              ...record.state,
              status: wasAttached ? 'idle' : record.state.status,
              backendType: this._config.backendType,
              profileMode: this._config.profileMode,
              headedWindowStatus: 'closed',
              ...(wasAttached
                ? {
                    screenshotMimeType: null,
                    screenshotWidth: null,
                    screenshotHeight: null,
                  }
                : {}),
              lastUpdatedAt: now,
              error: null,
            }
            this.publishState(sessionId, record.state)
          }
        }),
      ),
    )
  }

  async launchHeadedWindow(options?: { readonly sessionId?: string; readonly url?: string }): Promise<HeadedWindowResponse> {
    const sessionId = options?.sessionId ?? 'default'
    const targetProfileDir = this.resolvedPersistentProfileDir()
    const currentUrl = options?.url?.trim() || this.sessions.get(sessionId)?.state.url || undefined

    await Effect.runPromise(
      this.startLock.withPermit(
        Effect.gen({ self: this }, function* () {
          yield* this.stopActiveWorkerLocked('Paused worker for headed Chrome window')

          if (this.headedHandle) {
            this.headedStatus = 'human'
            appendDiagnosticLog('host', 'INFO', 'headed.paused_for_human', { pid: this.headedHandle.pid }, this.logFilePath)
          } else {
            const handle = yield* Effect.tryPromise({
              try: () =>
                this.headedChromeLauncher({
                  profileDir: targetProfileDir,
                  ...(currentUrl ? { initialUrl: currentUrl } : {}),
                  ...(this._config.chromePath ? { chromePath: this._config.chromePath } : {}),
                }),
              catch: (error) =>
                new WebViewActionError({
                  message: error instanceof Error ? error.message : String(error),
                }),
            })
            this.headedHandle = handle
            this.headedStatus = 'human'
            handle.onExit(() => {
              void this.handleHeadedChromeExited(handle)
            })
            appendDiagnosticLog(
              'host',
              'INFO',
              'headed.launched',
              { pid: handle.pid, port: handle.port, targetProfileDir, initialUrl: handle.initialUrl },
              this.logFilePath,
            )
          }

          const now = new Date().toISOString()
          const record = this.getOrCreateRecord(sessionId)
          record.lastActiveAt = Date.now()
          for (const [id, entry] of this.sessions.entries()) {
            entry.state = {
              ...entry.state,
              headedWindowStatus: 'human',
              lastUpdatedAt: now,
              error: null,
            }
            this.publishState(id, entry.state)
          }
        }),
      ),
    )

    return {
      headedWindow: this.getHeadedWindowState(),
      config: this.getPublicConfig(),
      state: this.getState(sessionId),
    }
  }

  async pauseHeadedWindow(options?: { readonly sessionId?: string }): Promise<HeadedWindowResponse> {
    const sessionId = options?.sessionId ?? 'default'
    await Effect.runPromise(
      this.startLock.withPermit(
        Effect.gen({ self: this }, function* () {
          if (!this.headedHandle) {
            return yield* new WebViewActionError({ message: 'No headed Chrome window is currently open.' })
          }
          yield* this.stopActiveWorkerLocked('Paused headed Chrome control for manual interaction')
          this.headedStatus = 'human'
          appendDiagnosticLog('host', 'INFO', 'headed.paused', { pid: this.headedHandle.pid }, this.logFilePath)
          const now = new Date().toISOString()
          for (const [id, entry] of this.sessions.entries()) {
            entry.state = {
              ...entry.state,
              headedWindowStatus: 'human',
              lastUpdatedAt: now,
              error: null,
            }
            this.publishState(id, entry.state)
          }
        }),
      ),
    )

    return {
      headedWindow: this.getHeadedWindowState(),
      config: this.getPublicConfig(),
      state: this.getState(sessionId),
    }
  }

  async attachToHeadedWindow(options?: { readonly sessionId?: string }): Promise<HeadedWindowResponse> {
    const sessionId = options?.sessionId ?? 'default'
    const targetProfileDir = this.resolvedPersistentProfileDir()

    const reopenUrl = await Effect.runPromise(
      this.startLock.withPermit(
        Effect.gen({ self: this }, function* () {
          const handle = this.headedHandle
          if (!handle) {
            return yield* new WebViewActionError({ message: 'No headed Chrome window is currently open.' })
          }
          const activeUrl = yield* Effect.promise(() => handle.queryActivePageUrl())
          yield* this.stopActiveWorkerLocked('Switching worker to headed Chrome window')

          this._config = {
            ...this._config,
            backendType: 'chrome',
            profileMode: 'persistent',
            cdpUrl: handle.cdpUrl,
            profileDir: targetProfileDir,
          }
          this.headedStatus = 'attached'

          if (this.persistConfig) {
            savePersistedConfig(this.configFilePath, {
              backendType: 'chrome',
              profileMode: 'persistent',
              profileDir: targetProfileDir,
            })
          }

          appendDiagnosticLog(
            'host',
            'INFO',
            'headed.attached',
            { pid: handle.pid, port: handle.port, activeUrl, targetProfileDir },
            this.logFilePath,
          )

          const now = new Date().toISOString()
          const fallbackUrl = activeUrl ?? handle.initialUrl ?? this.sessions.get(sessionId)?.state.url ?? ''
          for (const [id, entry] of this.sessions.entries()) {
            entry.screenshot = null
            entry.lastActiveAt = Date.now()
            entry.state = {
              ...entry.state,
              status: 'idle',
              backendType: 'chrome',
              profileMode: 'persistent',
              headedWindowStatus: 'attached',
              screenshotMimeType: null,
              screenshotWidth: null,
              screenshotHeight: null,
              lastUpdatedAt: now,
              error: null,
            }
            this.publishState(id, entry.state)
          }

          return fallbackUrl && /^https?:\/\//i.test(fallbackUrl) ? fallbackUrl : null
        }),
      ),
    )

    if (reopenUrl) {
      try {
        await this.execute(
          sessionId,
          'open',
          { url: reopenUrl },
          {
            timeoutMs: 30_000,
            actionLog: { tool: 'webview_open', summary: `headed: ${reopenUrl}` },
          },
        )
      } catch (error) {
        appendDiagnosticLog(
          'host',
          'WARN',
          'headed.attach_reopen_failed',
          { sessionId, url: reopenUrl, error: error instanceof Error ? error.message : String(error) },
          this.logFilePath,
        )
      }
    }

    return {
      headedWindow: this.getHeadedWindowState(),
      config: this.getPublicConfig(),
      state: this.getState(sessionId),
    }
  }

  async closeHeadedWindow(options?: { readonly sessionId?: string }): Promise<HeadedWindowResponse> {
    const sessionId = options?.sessionId ?? 'default'
    const targetProfileDir = this.resolvedPersistentProfileDir()

    await Effect.runPromise(
      this.startLock.withPermit(
        Effect.gen({ self: this }, function* () {
          yield* this.stopActiveWorkerLocked('Closing headed Chrome window and returning to headless persistent mode')
          yield* this.closeHeadedHandleLocked()

          const { cdpUrl: _droppedCdp, ...restConfig } = this._config
          this._config = {
            ...restConfig,
            backendType: 'chrome',
            profileMode: 'persistent',
            profileDir: targetProfileDir,
          }
          if (this.persistConfig) {
            savePersistedConfig(this.configFilePath, {
              backendType: 'chrome',
              profileMode: 'persistent',
              profileDir: targetProfileDir,
            })
          }

          appendDiagnosticLog(
            'host',
            'INFO',
            'headed.closed_to_headless',
            { targetProfileDir },
            this.logFilePath,
          )

          const now = new Date().toISOString()
          for (const [id, entry] of this.sessions.entries()) {
            entry.screenshot = null
            entry.lastActiveAt = Date.now()
            entry.state = {
              ...entry.state,
              status: 'idle',
              url: '',
              title: '',
              backendType: 'chrome',
              profileMode: 'persistent',
              headedWindowStatus: 'closed',
              screenshotMimeType: null,
              screenshotWidth: null,
              screenshotHeight: null,
              lastUpdatedAt: now,
              error: null,
            }
            this.publishState(id, entry.state)
          }
        }),
      ),
    )

    return {
      headedWindow: this.getHeadedWindowState(),
      config: this.getPublicConfig(),
      state: this.getState(sessionId),
    }
  }

  getState(sessionId: string): SessionStateSnapshot {
    const record = this.sessions.get(sessionId)
    return record ? record.state : createIdleSnapshot(sessionId, this.config, this.headedStatus)
  }

  getScreenshot(sessionId: string): CachedScreenshot | null {
    return this.sessions.get(sessionId)?.screenshot ?? null
  }

  listSessions(): readonly SessionStateSnapshot[] {
    return [...this.sessions.values()].map((record) => record.state)
  }

  subscribeSession(
    sessionId: string,
    onEvent: (event: PreviewStreamEvent) => void,
  ): () => void {
    let active = true
    const subScope = Effect.runSync(Scope.make())
    const fiber = Effect.runFork(
      Effect.gen({ self: this }, function* () {
        const subscription = yield* PubSub.subscribe(this.pubsub)
        while (active) {
          const message = yield* PubSub.take(subscription)
          if (message.sessionId === sessionId) {
            onEvent(message.event)
          }
        }
      }).pipe(Scope.provide(subScope), Effect.ignore),
    )

    return () => {
      if (!active) return
      active = false
      void Effect.runPromise(
        Effect.gen(function* () {
          yield* Scope.close(subScope, Exit.void)
          yield* Fiber.interrupt(fiber)
        }).pipe(Effect.ignore),
      )
    }
  }

  private getOrCreateRecord(sessionId: string): SessionRecord {
    let record = this.sessions.get(sessionId)
    if (!record) {
      record = {
        state: createIdleSnapshot(sessionId, this.config, this.headedStatus),
        screenshot: null,
        lastActiveAt: Date.now(),
      }
      this.sessions.set(sessionId, record)
    }
    return record
  }

  private publishState(sessionId: string, state: SessionStateSnapshot): void {
    Effect.runSync(
      PubSub.publish(this.pubsub, {
        sessionId,
        event: { type: 'snapshot', state },
      }),
    )
  }

  private updateSessionState(
    sessionId: string,
    updater: (current: SessionStateSnapshot) => SessionStateSnapshot,
  ): SessionStateSnapshot {
    const record = this.getOrCreateRecord(sessionId)
    record.lastActiveAt = Date.now()
    record.state = updater(record.state)
    this.publishState(sessionId, record.state)
    return record.state
  }

  private recordAction(
    sessionId: string,
    tool: string,
    summary: string,
    startedAt: number,
    status: 'ok' | 'error',
    error?: string,
  ): void {
    const entry: ActionLogEntry = {
      id: randomUUID(),
      tool,
      summary,
      status,
      durationMs: Math.max(0, Date.now() - startedAt),
      timestamp: new Date().toISOString(),
      ...(error !== undefined ? { error } : {}),
    }
    this.updateSessionState(sessionId, (current) => ({
      ...current,
      status:
        status === 'error' && (tool === 'webview_open' || tool === 'webview_history')
          ? 'error'
          : current.status,
      lastUpdatedAt: entry.timestamp,
      error: status === 'error' ? (error ?? current.error) : null,
      actions: [entry, ...current.actions].slice(0, MAX_ACTION_LOG_ENTRIES),
    }))
  }

  private handleWorkerMessage(message: WorkerStdoutMessage): void {
    if (message.kind === 'response') {
      const deferred = this.pending.get(message.id)
      if (!deferred) return
      this.pending.delete(message.id)
      if (message.ok) {
        Effect.runSync(Deferred.succeed(deferred, message.result))
      } else {
        Effect.runSync(Deferred.fail(deferred, deserializeWorkerError(message.error)))
      }
      return
    }
    this.handleWorkerEvent(message)
  }

  private handleWorkerEvent(event: WorkerEvent): void {
    switch (event.event) {
      case 'ready': {
        if (this.readyDeferred) {
          Effect.runSync(Deferred.succeed(this.readyDeferred, undefined))
        }
        return
      }
      case 'navigated': {
        this.updateSessionState(event.sessionId, (current) => ({
          ...current,
          status: 'ready',
          url: event.url,
          title: event.title,
          lastUpdatedAt: event.timestamp,
          error: null,
        }))
        return
      }
      case 'navigationFailed': {
        this.updateSessionState(event.sessionId, (current) => ({
          ...current,
          status: 'error',
          lastUpdatedAt: event.timestamp,
          error: event.message,
        }))
        return
      }
      case 'previewFrame': {
        const record = this.getOrCreateRecord(event.sessionId)
        const nextVersion = record.state.screenshotVersion + 1
        const bytes = new Uint8Array(Buffer.from(event.base64, 'base64'))
        record.screenshot = {
          version: nextVersion,
          mimeType: event.mimeType,
          bytes,
          width: event.width,
          height: event.height,
          capturedAt: event.timestamp,
        }
        record.lastActiveAt = Date.now()
        record.state = {
          ...record.state,
          status: 'ready',
          url: event.url,
          title: event.title,
          viewport: event.viewport,
          screenshotVersion: nextVersion,
          screenshotMimeType: event.mimeType,
          screenshotWidth: event.width,
          screenshotHeight: event.height,
          lastUpdatedAt: event.timestamp,
          error: null,
        }
        this.publishState(event.sessionId, record.state)
        return
      }
      case 'closed': {
        const existing = this.sessions.get(event.sessionId)
        if (!existing) return
        existing.screenshot = null
        existing.state = {
          ...existing.state,
          status: 'closed',
          screenshotMimeType: null,
          screenshotWidth: null,
          screenshotHeight: null,
          lastUpdatedAt: event.timestamp,
          error: null,
        }
        this.publishState(event.sessionId, existing.state)
        return
      }
      case 'console': {
        return
      }
    }
  }

  private failAllPending(error: WebViewError): void {
    const entries = [...this.pending.entries()]
    this.pending.clear()
    for (const [, deferred] of entries) {
      Effect.runSync(Deferred.fail(deferred, error))
    }
  }

  private ensureWorker(): Effect.Effect<WorkerTransport, WebViewError> {
    return this.startLock.withPermit(
      Effect.gen({ self: this }, function* () {
        if (this.disposed) {
          return yield* new WorkerCrashedError({ message: 'WebView supervisor has been disposed' })
        }
        if (this.transport) return this.transport

        const ready = yield* Deferred.make<void, WebViewError>()
        this.readyDeferred = ready

        const transport = yield* this.transportFactory(this.config, {
          onMessage: (message) => this.handleWorkerMessage(message),
          onExit: ({ code, signal, stderrTail }) => {
            // Ignore expected exit after reconfigure() or dispose() already detached this transport.
            if (this.transport !== transport) return
            this.transport = null
            const detail = stderrTail ? ` (${stderrTail})` : ''
            const crashError = new WorkerCrashedError({
              message: `Bun WebView worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail}`,
              exitCode: code,
              signal: signal ?? null,
            })
            if (this.readyDeferred === ready) {
              this.readyDeferred = null
              Effect.runSync(Deferred.fail(ready, crashError))
            }
            this.failAllPending(crashError)
            for (const [sessionId, record] of this.sessions.entries()) {
              if (record.state.status !== 'idle' && record.state.status !== 'closed') {
                this.updateSessionState(sessionId, (current) => ({
                  ...current,
                  status: 'error',
                  error: crashError.message,
                  lastUpdatedAt: new Date().toISOString(),
                }))
              }
            }
          },
        })

        this.transport = transport

        yield* Deferred.await(ready).pipe(
          Effect.timeoutOption('10 seconds'),
          Effect.flatMap((option) =>
            option._tag === 'Some'
              ? Effect.void
              : Effect.fail(new WorkerStartupError({ message: 'Timed out waiting for Bun WebView worker startup' })),
          ),
          Effect.onError(() =>
            Effect.promise(async () => {
              if (this.transport === transport) this.transport = null
              await transport.close()
            }),
          ),
        )

        return transport
      }),
    )
  }

  callWorker<M extends WorkerMethod, R = unknown>(
    sessionId: string,
    method: M,
    params: WorkerMethodMap[M],
    options?: {
      readonly signal?: AbortSignal
      readonly timeoutMs?: number
      readonly actionLog?: { readonly tool: string; readonly summary: string }
    },
  ): Effect.Effect<R, WebViewError> {
    return Effect.gen({ self: this }, function* () {
      if (options?.signal?.aborted) {
        return yield* new WebViewAbortedError({ message: 'WebView operation aborted before dispatch' })
      }
      if (this.headedStatus === 'human' && method !== 'close' && method !== 'shutdown' && method !== 'refresh') {
        return yield* new WebViewActionError({
          message:
            'A real Chrome window is currently open for manual verification or login. Complete your action in Chrome, then click "Continue in this window" or "Close & return to headless" in the WebView sidebar.',
          method,
        })
      }

      const startedAt = Date.now()
      if (method === 'open') {
        this.updateSessionState(sessionId, (current) => ({
          ...current,
          status: current.status === 'idle' || current.status === 'closed' ? 'starting' : 'navigating',
          error: null,
        }))
      }

      const transport = yield* this.ensureWorker()
      const id = randomUUID()
      const deferred = yield* Deferred.make<unknown, WebViewError>()
      this.pending.set(id, deferred)

      const abortListener = () => {
        if (this.pending.delete(id)) {
          Effect.runSync(Deferred.fail(deferred, new WebViewAbortedError({ message: 'WebView operation aborted' })))
        }
      }
      options?.signal?.addEventListener('abort', abortListener, { once: true })

      const timeoutMs = options?.timeoutMs ?? this.operationTimeoutMs
      const timeoutHandle = setTimeout(() => {
        if (this.pending.delete(id)) {
          appendDiagnosticLog(
            'host',
            'ERROR',
            'request.timeout',
            { sessionId, method, timeoutMs },
            this.logFilePath,
          )
          Effect.runSync(
            Deferred.fail(
              deferred,
              new WebViewTimeoutError({
                message: `WebView operation "${method}" timed out after ${timeoutMs}ms`,
                timeoutMs,
              }),
            ),
          )
        }
      }, timeoutMs)

      const request: WorkerRequest<M> = {
        kind: 'request',
        id,
        sessionId,
        method,
        params,
      }

      try {
        transport.send(request)
      } catch (error) {
        clearTimeout(timeoutHandle)
        options?.signal?.removeEventListener('abort', abortListener)
        this.pending.delete(id)
        const protocolError = new WorkerProtocolError({
          message: `Failed to write worker request: ${formatUnknownError(error)}`,
        })
        if (options?.actionLog) {
          this.recordAction(sessionId, options.actionLog.tool, options.actionLog.summary, startedAt, 'error', protocolError.message)
        }
        return yield* protocolError
      }

      const exit = yield* Effect.exit(Deferred.await(deferred))
      clearTimeout(timeoutHandle)
      options?.signal?.removeEventListener('abort', abortListener)

      if (Exit.isSuccess(exit)) {
        if (options?.actionLog) {
          this.recordAction(sessionId, options.actionLog.tool, options.actionLog.summary, startedAt, 'ok')
        }
        return exit.value as R
      }

      const failure = exit.cause.reasons
        .map((reason) => (reason._tag === 'Fail' ? reason.error : new WebViewActionError({ message: String(reason) })))
        .at(0) ?? new WebViewActionError({ message: 'WebView operation failed' })

      if (options?.actionLog) {
        this.recordAction(sessionId, options.actionLog.tool, options.actionLog.summary, startedAt, 'error', failure.message)
      }
      return yield* failure
    })
  }

  async execute<M extends WorkerMethod, R = unknown>(
    sessionId: string,
    method: M,
    params: WorkerMethodMap[M],
    options?: {
      readonly signal?: AbortSignal
      readonly timeoutMs?: number
      readonly actionLog?: { readonly tool: string; readonly summary: string }
    },
  ): Promise<R> {
    const exit = await Effect.runPromiseExit(this.callWorker<M, R>(sessionId, method, params, options))
    if (Exit.isSuccess(exit)) return exit.value
    const firstFail = exit.cause.reasons.find((reason) => reason._tag === 'Fail')
    if (firstFail && firstFail._tag === 'Fail') {
      const error = firstFail.error
      if (error._tag === 'WebViewAbortedError') {
        const abortError = new Error(error.message)
        abortError.name = 'AbortError'
        throw abortError
      }
      throw new Error(error.message)
    }
    throw new Error(`WebView operation "${method}" failed unexpectedly`)
  }

  async refreshSession(sessionId: string, force = false): Promise<SessionStateSnapshot> {
    const existing = this.sessions.get(sessionId)
    if (!existing || existing.state.status === 'idle' || existing.state.status === 'closed' || !this.transport) {
      return this.getState(sessionId)
    }
    await Effect.runPromise(
      this.callWorker(sessionId, 'refresh', { force }, { timeoutMs: 8_000 }).pipe(Effect.ignore),
    )
    return this.getState(sessionId)
  }

  async closeSession(sessionId: string): Promise<{ closed: boolean }> {
    const existing = this.sessions.get(sessionId)
    if (!existing) return { closed: false }
    if (!this.transport) {
      existing.screenshot = null
      this.updateSessionState(sessionId, (current) => ({
        ...current,
        status: 'closed',
        lastUpdatedAt: new Date().toISOString(),
      }))
      return { closed: true }
    }
    const result = await Effect.runPromise(
      this.callWorker<'close', { closed: boolean }>(sessionId, 'close', {}, { timeoutMs: 5_000 }).pipe(
        Effect.catch(() => Effect.succeed({ closed: false })),
      ),
    )
    return result
  }

  private async evictIdleSessions(): Promise<void> {
    if (this.disposed) return
    const now = Date.now()
    for (const [sessionId, record] of this.sessions.entries()) {
      if (
        record.state.status !== 'idle' &&
        record.state.status !== 'closed' &&
        now - record.lastActiveAt > this.config.idleTimeoutMs
      ) {
        await this.closeSession(sessionId)
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.transport) {
      await Effect.runPromise(
        this.callWorker('__host__', 'shutdown', {}, { timeoutMs: 1_500 }).pipe(Effect.ignore),
      )
    }
    await Effect.runPromise(Scope.close(this.scope, Exit.void))
  }
}
