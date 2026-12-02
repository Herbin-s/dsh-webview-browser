import { Effect, Exit, Option, Scope, Semaphore } from 'effect'
import {
  InvalidArgumentsError,
  WebViewActionError,
  WebViewClosedError,
  WebViewNavigationError,
  formatUnknownError,
  serializeWorkerError,
  type WebViewError,
} from '../shared/errors.js'
import { appendDiagnosticLog } from '../shared/worker-log.js'
import { isChromeAttachTransportError, resolveChromeAttachTarget } from './chrome-attach.js'
import {
  DEFAULT_VIEWPORT_HEIGHT,
  DEFAULT_VIEWPORT_WIDTH,
  clampViewportDimension,
  type ClickParams,
  type EvaluateParams,
  type HistoryParams,
  type InspectParams,
  type InspectResult,
  type NavigationWorkerResult,
  type OpenParams,
  type PressParams,
  type PreviewImageMimeType,
  type RefreshParams,
  type ResizeParams,
  type ScreenshotParams,
  type ScreenshotWorkerResult,
  type ScrollParams,
  type TypeParams,
  type ViewportSize,
  type WebViewBackendType,
  type WebViewProfileMode,
  type WebViewRuntimeConfig,
  type WorkerEvent,
  type WorkerMethod,
  type WorkerRequest,
  type WorkerResponse,
  type WorkerStdoutMessage,
} from '../shared/protocol.js'

interface ManagedSession {
  readonly sessionId: string
  readonly scope: Scope.Closeable
  readonly semaphore: Semaphore.Semaphore
  readonly view: Bun.WebView
  readonly attachTargetUrl?: string
  viewport: ViewportSize
  lastKnownUrl: string
  lastKnownTitle: string
  hasNavigated: boolean
  closed: boolean
  navigatedTimer: ReturnType<typeof setTimeout> | null
}

function writeMessage(message: WorkerStdoutMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function emitEvent(event: WorkerEvent): void {
  writeMessage(event)
}

function readWorkerConfig(): WebViewRuntimeConfig {
  const raw = process.env.DSH_WEBVIEW_WORKER_CONFIG
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<WebViewRuntimeConfig>
      const backendType: WebViewBackendType = parsed.backendType === 'webkit' ? 'webkit' : 'chrome'
      const profileMode: WebViewProfileMode =
        parsed.profileMode === 'persistent' || parsed.profileMode === 'attach' ? parsed.profileMode : 'ephemeral'
      return {
        backendType,
        profileMode,
        ...(typeof parsed.profileDir === 'string' && parsed.profileDir.length > 0
          ? { profileDir: parsed.profileDir }
          : {}),
        ...(typeof parsed.cdpUrl === 'string' && parsed.cdpUrl.length > 0 ? { cdpUrl: parsed.cdpUrl } : {}),
        ...(typeof parsed.chromePath === 'string' && parsed.chromePath.length > 0
          ? { chromePath: parsed.chromePath }
          : {}),
        defaultWidth: clampViewportDimension(parsed.defaultWidth ?? DEFAULT_VIEWPORT_WIDTH, DEFAULT_VIEWPORT_WIDTH),
        defaultHeight: clampViewportDimension(parsed.defaultHeight ?? DEFAULT_VIEWPORT_HEIGHT, DEFAULT_VIEWPORT_HEIGHT),
        idleTimeoutMs: typeof parsed.idleTimeoutMs === 'number' ? parsed.idleTimeoutMs : 15 * 60 * 1000,
      }
    } catch {
      // Fall through to defaults on malformed env payload.
    }
  }
  return {
    backendType: 'chrome',
    profileMode: 'ephemeral',
    defaultWidth: DEFAULT_VIEWPORT_WIDTH,
    defaultHeight: DEFAULT_VIEWPORT_HEIGHT,
    idleTimeoutMs: 15 * 60 * 1000,
  }
}

type BunWebViewOptions = NonNullable<ConstructorParameters<typeof Bun.WebView>[0]>

interface ResolvedBackendLaunch {
  readonly backend: BunWebViewOptions['backend']
  readonly attachTargetUrl?: string
  readonly attachSource?: 'explicit' | 'devtools-active-port'
  readonly portFilePath?: string
}

function isAttachedChromeRuntime(config: WebViewRuntimeConfig): boolean {
  return (
    config.backendType === 'chrome' &&
    (config.profileMode === 'attach' || (config.profileMode === 'persistent' && Boolean(config.cdpUrl)))
  )
}

function decodeEscapedUnicode(value: string): string {
  if (!value.includes('\\u')) return value
  return value.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

function resolveBackendLaunch(config: WebViewRuntimeConfig): ResolvedBackendLaunch {
  if (config.backendType === 'webkit') {
    return { backend: 'webkit' }
  }
  if (isAttachedChromeRuntime(config)) {
    const target = resolveChromeAttachTarget({ cdpUrl: config.cdpUrl })
    return {
      backend: { type: 'chrome', url: target.url },
      attachTargetUrl: target.url,
      attachSource: target.source,
      ...(target.portFilePath ? { portFilePath: target.portFilePath } : {}),
    }
  }
  return {
    backend: {
      type: 'chrome',
      url: false,
      ...(config.chromePath ? { path: config.chromePath } : {}),
    },
  }
}

function buildDataStoreOption(config: WebViewRuntimeConfig): BunWebViewOptions['dataStore'] | undefined {
  if (isAttachedChromeRuntime(config)) {
    return undefined
  }
  if (config.profileMode === 'persistent' && config.profileDir) {
    return { directory: config.profileDir }
  }
  return 'ephemeral'
}

function previewFormatFor(backendType: WebViewBackendType): { format: 'webp' | 'jpeg'; mimeType: PreviewImageMimeType } {
  return backendType === 'chrome'
    ? { format: 'webp', mimeType: 'image/webp' }
    : { format: 'jpeg', mimeType: 'image/jpeg' }
}

function mimeTypeFor(format: 'png' | 'jpeg' | 'webp'): PreviewImageMimeType {
  if (format === 'webp') return 'image/webp'
  if (format === 'jpeg') return 'image/jpeg'
  return 'image/png'
}

function formatConsoleArgs(args: readonly unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg
      if (typeof arg === 'number' || typeof arg === 'boolean' || arg === null || arg === undefined) {
        return String(arg)
      }
      if (typeof arg === 'object' && arg !== null && 'description' in arg && typeof arg.description === 'string') {
        return arg.description
      }
      try {
        return JSON.stringify(arg)
      } catch {
        return String(arg)
      }
    })
    .join(' ')
    .slice(0, 500)
}

const DEFAULT_SELECTOR_TIMEOUT_MS = 8_000
const MAX_SELECTOR_TIMEOUT_MS = 20_000
const PREVIEW_CAPTURE_TIMEOUT_MS = 6_000

function clampSelectorTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SELECTOR_TIMEOUT_MS
  return Math.max(500, Math.min(MAX_SELECTOR_TIMEOUT_MS, Math.round(value)))
}

async function withPromiseTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), Math.max(100, Math.round(timeoutMs)))
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function waitForPaint(view: Bun.WebView, timeoutMs = 1200): Promise<void> {
  const safeTimeout = Math.max(100, Math.round(timeoutMs))
  const script = `(() => new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => done(false), ${safeTimeout});
    const finish = () => {
      requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
    };
    try {
      const fonts = document.fonts && document.fonts.ready;
      if (fonts && typeof fonts.then === 'function') {
        Promise.race([fonts, new Promise((r) => setTimeout(r, Math.min(300, ${safeTimeout})))]).then(finish, finish);
        return;
      }
    } catch {}
    finish();
  }))()`
  try {
    await withPromiseTimeout(view.evaluate(script), safeTimeout + 500, 'waitForPaint timed out')
  } catch {
    // Ignore transient paint-settle errors during navigation transitions or background-tab throttling.
  }
}

type SelectorResolveResult =
  | { readonly ok: true; readonly x: number; readonly y: number }
  | { readonly ok: false; readonly reason: string }

async function waitForSelectorAndCenter(
  view: Bun.WebView,
  selector: string,
  timeoutMs: number,
  options?: { readonly block?: 'start' | 'center' | 'end' | 'nearest' },
): Promise<{ readonly x: number; readonly y: number }> {
  const safeTimeout = clampSelectorTimeout(timeoutMs)
  const block = options?.block ?? 'center'
  const script = `(() => new Promise((resolve) => {
    const selector = ${JSON.stringify(selector)};
    const block = ${JSON.stringify(block)};
    const deadline = Date.now() + ${safeTimeout};
    let lastReason = 'not_found';
    const check = () => {
      let el = null;
      try {
        el = document.querySelector(selector);
      } catch (err) {
        resolve({ ok: false, reason: 'invalid_selector: ' + String(err && err.message || err) });
        return;
      }
      if (el) {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          lastReason = 'hidden';
        } else {
          try {
            el.scrollIntoView({ block, inline: 'center', behavior: 'instant' });
          } catch {}
          const rect = el.getBoundingClientRect();
          if (rect.width >= 1 && rect.height >= 1) {
            const x = Math.max(1, Math.min(Math.max(1, window.innerWidth - 1), Math.round(rect.left + rect.width / 2)));
            const y = Math.max(1, Math.min(Math.max(1, window.innerHeight - 1), Math.round(rect.top + rect.height / 2)));
            resolve({ ok: true, x, y });
            return;
          }
          lastReason = 'zero_size';
        }
      } else {
        lastReason = 'not_found';
      }
      if (Date.now() >= deadline) {
        resolve({ ok: false, reason: lastReason });
        return;
      }
      setTimeout(check, 80);
    };
    check();
  }))()`

  const result = (await withPromiseTimeout(
    view.evaluate(script) as Promise<SelectorResolveResult>,
    safeTimeout + 1500,
    `Timed out waiting for selector "${selector}" after ${safeTimeout}ms`,
  )) as SelectorResolveResult | undefined

  if (!result || !result.ok) {
    const reason = result && !result.ok ? result.reason : 'unknown'
    throw new Error(`Selector "${selector}" not actionable after ${safeTimeout}ms (${reason})`)
  }
  return { x: result.x, y: result.y }
}

async function scrollByInPage(view: Bun.WebView, dx: number, dy: number): Promise<void> {
  const script = `(() => {
    const dx = ${JSON.stringify(dx)};
    const dy = ${JSON.stringify(dy)};
    const cx = Math.floor(window.innerWidth / 2);
    const cy = Math.floor(window.innerHeight / 2);
    let el = document.elementFromPoint(cx, cy);
    while (el && el !== document.body && el !== document.documentElement) {
      const style = window.getComputedStyle(el);
      const canScrollY =
        dy !== 0 &&
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        el.scrollHeight > el.clientHeight + 1;
      const canScrollX =
        dx !== 0 &&
        (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
        el.scrollWidth > el.clientWidth + 1;
      if (canScrollY || canScrollX) {
        const beforeTop = el.scrollTop;
        const beforeLeft = el.scrollLeft;
        el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        if (el.scrollTop !== beforeTop || el.scrollLeft !== beforeLeft) {
          return true;
        }
      }
      el = el.parentElement;
    }
    window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    return true;
  })()`
  await withPromiseTimeout(view.evaluate(script), 8_000, 'Page scroll timed out after 8000ms')
}

function buildInspectScript(maxTextLength: number, maxElements: number): string {
  return `(() => {
    const clean = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
    const cssEscape = (value) => {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
      return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
    };
    const buildHint = (el) => {
      const tag = el.tagName.toLowerCase();
      if (el.id) return '#' + cssEscape(el.id);
      const testId = el.getAttribute('data-testid');
      if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
      const nameAttr = el.getAttribute('name');
      if (nameAttr) return tag + '[name="' + nameAttr.replace(/"/g, '\\\\"') + '"]';
      const aria = el.getAttribute('aria-label');
      if (aria) return tag + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
      const parent = el.parentElement;
      if (!parent) return tag;
      const siblings = Array.from(parent.children).filter((child) => child.tagName === el.tagName);
      const index = siblings.indexOf(el) + 1;
      return siblings.length > 1 ? tag + ':nth-of-type(' + index + ')' : tag;
    };
    const rawElements = Array.from(document.querySelectorAll(
      'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [contenteditable="true"]'
    ));
    const elements = [];
    for (const el of rawElements) {
      if (elements.length >= ${maxElements}) break;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      if (rect.bottom < -200 || rect.top > window.innerHeight + 600) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const text = clean(
        el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.value || ''
      ).slice(0, 120);
      const role = el.getAttribute('role') || undefined;
      const href = el.tagName === 'A' ? (el.getAttribute('href') || undefined) : undefined;
      elements.push({
        tag: el.tagName.toLowerCase(),
        ...(role ? { role } : {}),
        text,
        ...(href ? { href } : {}),
        selectorHint: buildHint(el),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    }
    const root = document.documentElement;
    const scrollWidth = root ? root.scrollWidth : window.innerWidth;
    const scrollHeight = root ? root.scrollHeight : window.innerHeight;
    return {
      url: location.href,
      title: document.title || '',
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
      },
      scroll: {
        width: scrollWidth,
        height: scrollHeight,
        x: Math.round(window.scrollX || 0),
        y: Math.round(window.scrollY || 0),
        hasHorizontalOverflow: scrollWidth > window.innerWidth + 1,
      },
      bodyText: clean(document.body ? document.body.innerText : '').slice(0, ${maxTextLength}),
      elements,
    };
  })()`
}

class WebViewWorkerEngine {
  private readonly sessions = new Map<string, ManagedSession>()
  private readonly sessionLocks = new Map<string, Semaphore.Semaphore>()
  private shuttingDown = false

  constructor(private readonly config: WebViewRuntimeConfig) {}

  private getSessionLock(sessionId: string): Effect.Effect<Semaphore.Semaphore> {
    return Effect.sync(() => {
      let lock = this.sessionLocks.get(sessionId)
      if (!lock) {
        lock = Semaphore.makeUnsafe(1)
        this.sessionLocks.set(sessionId, lock)
      }
      return lock
    })
  }

  private paintSettleTimeoutMs(): number {
    return isAttachedChromeRuntime(this.config) ? 350 : 1200
  }

  private async readLivePageMeta(session: ManagedSession): Promise<{ readonly url: string; readonly title: string }> {
    let url = session.view.url || ''
    let title = decodeEscapedUnicode(session.view.title || '')

    if (!url || url === 'about:blank' || !title) {
      try {
        const meta = (await withPromiseTimeout(
          session.view.evaluate(`({ url: location.href || '', title: document.title || '' })`) as Promise<{
            url?: unknown
            title?: unknown
          }>,
          1000,
          'readLivePageMeta timed out',
        )) as { url?: unknown; title?: unknown } | undefined
        if (typeof meta?.url === 'string' && meta.url && meta.url !== 'about:blank') {
          url = meta.url
        }
        if (typeof meta?.title === 'string' && meta.title) {
          title = decodeEscapedUnicode(meta.title)
        }
      } catch {
        // Fall back to view properties and cached values.
      }
    }

    if ((!url || url === 'about:blank') && session.lastKnownUrl && session.lastKnownUrl !== 'about:blank') {
      url = session.lastKnownUrl
    }
    if (!title && session.lastKnownTitle) {
      title = session.lastKnownTitle
    }
    if (url && url !== 'about:blank') session.lastKnownUrl = url
    if (title) session.lastKnownTitle = title
    return { url, title }
  }

  private captureAndEmitPreview(
    session: ManagedSession,
    timeoutMs = PREVIEW_CAPTURE_TIMEOUT_MS,
  ): Effect.Effect<void, WebViewError> {
    return Effect.gen({ self: this }, function* () {
      if (session.closed) return
      const { format, mimeType } = previewFormatFor(this.config.backendType)
      const base64 = yield* Effect.tryPromise({
        try: () =>
          withPromiseTimeout(
            session.view.screenshot({ format, quality: 75, encoding: 'base64' }) as Promise<string>,
            timeoutMs,
            `Preview screenshot timed out after ${timeoutMs}ms`,
          ),
        catch: (error) => new WebViewActionError({ message: `Preview screenshot failed: ${formatUnknownError(error)}`, method: 'screenshot' }),
      })
      const meta = yield* Effect.promise(() => this.readLivePageMeta(session))
      emitEvent({
        kind: 'event',
        event: 'previewFrame',
        sessionId: session.sessionId,
        url: meta.url,
        title: meta.title,
        viewport: session.viewport,
        mimeType,
        base64,
        width: session.viewport.width,
        height: session.viewport.height,
        timestamp: new Date().toISOString(),
      })
    })
  }

  private capturePreviewBestEffort(session: ManagedSession, context: string): Effect.Effect<void> {
    return this.captureAndEmitPreview(session).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          appendDiagnosticLog('worker', 'WARN', 'preview.failed', {
            sessionId: session.sessionId,
            context,
            error: error.message,
          })
        }),
      ),
    )
  }

  private scheduleNavigationPreview(session: ManagedSession): void {
    if (session.closed || this.shuttingDown) return
    if (session.navigatedTimer !== null) clearTimeout(session.navigatedTimer)
    session.navigatedTimer = setTimeout(() => {
      session.navigatedTimer = null
      if (session.closed || this.shuttingDown) return
      const task = session.semaphore.withPermitsIfAvailable(1)(
        Effect.gen({ self: this }, function* () {
          if (session.closed) return
          yield* Effect.tryPromise({
            try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
            catch: (error) => new WebViewActionError({ message: formatUnknownError(error) }),
          })
          yield* this.capturePreviewBestEffort(session, 'navigated')
        }),
      )
      void Effect.runPromise(Effect.ignore(task))
    }, 250)
  }

  private acquireSession(
    sessionId: string,
    requestedViewport?: Partial<ViewportSize>,
  ): Effect.Effect<ManagedSession, WebViewError> {
    return Effect.gen({ self: this }, function* () {
      if (this.shuttingDown) {
        return yield* new WebViewClosedError({ message: 'WebView worker is shutting down', sessionId })
      }
      const existing = this.sessions.get(sessionId)
      if (existing && !existing.closed) {
        return existing
      }

      const viewport: ViewportSize = {
        width: clampViewportDimension(requestedViewport?.width ?? this.config.defaultWidth, this.config.defaultWidth),
        height: clampViewportDimension(requestedViewport?.height ?? this.config.defaultHeight, this.config.defaultHeight),
      }
      const backendLaunch = yield* Effect.try({
        try: () => resolveBackendLaunch(this.config),
        catch: (error) => {
          const wrapped =
            error instanceof WebViewActionError
              ? error
              : new WebViewActionError({
                  message: `Failed to resolve WebView backend (${this.config.backendType}/${this.config.profileMode}): ${formatUnknownError(error)}`,
                  method: 'open',
                })
          appendDiagnosticLog('worker', 'ERROR', 'session.backend.resolve_failed', {
            sessionId,
            backendType: this.config.backendType,
            profileMode: this.config.profileMode,
            error: wrapped.message,
          })
          return wrapped
        },
      })

      const dataStore = buildDataStoreOption(this.config)
      appendDiagnosticLog('worker', 'INFO', 'session.acquire', {
        sessionId,
        backendType: this.config.backendType,
        profileMode: this.config.profileMode,
        attachTargetUrl: backendLaunch.attachTargetUrl,
        attachSource: backendLaunch.attachSource,
        portFilePath: backendLaunch.portFilePath,
        profileDir: this.config.profileMode === 'persistent' ? this.config.profileDir : undefined,
        viewport,
      })

      const semaphore = yield* this.getSessionLock(sessionId)
      const scope = yield* Scope.make()

      const view = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            new Bun.WebView({
              width: viewport.width,
              height: viewport.height,
              backend: backendLaunch.backend,
              ...(dataStore !== undefined ? { dataStore } : {}),
              console: (type, ...args) => {
                emitEvent({
                  kind: 'event',
                  event: 'console',
                  sessionId,
                  level: String(type),
                  text: formatConsoleArgs(args),
                  timestamp: new Date().toISOString(),
                })
              },
            }),
          catch: (error) => {
            const message = `Failed to create Bun.WebView (${this.config.backendType}/${this.config.profileMode}): ${formatUnknownError(error)}`
            appendDiagnosticLog('worker', 'ERROR', 'session.create_failed', {
              sessionId,
              attachTargetUrl: backendLaunch.attachTargetUrl,
              error: message,
            })
            return new WebViewActionError({
              message,
              method: 'open',
            })
          },
        }),
        (instance) =>
          Effect.sync(() => {
            instance.onNavigated = null
            instance.onNavigationFailed = null
            try {
              instance.close()
            } catch {
              // close() is idempotent; ignore post-crash cleanup errors.
            }
          }),
      ).pipe(Scope.provide(scope))

      const managed: ManagedSession = {
        sessionId,
        scope,
        semaphore,
        view,
        ...(backendLaunch.attachTargetUrl ? { attachTargetUrl: backendLaunch.attachTargetUrl } : {}),
        viewport,
        lastKnownUrl: '',
        lastKnownTitle: '',
        hasNavigated: false,
        closed: false,
        navigatedTimer: null,
      }

      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          managed.closed = true
          if (managed.navigatedTimer !== null) {
            clearTimeout(managed.navigatedTimer)
            managed.navigatedTimer = null
          }
          if (this.sessions.get(sessionId) === managed) {
            this.sessions.delete(sessionId)
          }
          appendDiagnosticLog('worker', 'INFO', 'session.closed', {
            sessionId,
            attachTargetUrl: managed.attachTargetUrl,
          })
          emitEvent({
            kind: 'event',
            event: 'closed',
            sessionId,
            timestamp: new Date().toISOString(),
          })
        }),
      )

      view.onNavigated = (url, title) => {
        managed.hasNavigated = true
        const cleanTitle = decodeEscapedUnicode(title || '')
        const cleanUrl = url && url !== 'about:blank' ? url : managed.lastKnownUrl || url
        if (cleanUrl && cleanUrl !== 'about:blank') managed.lastKnownUrl = cleanUrl
        if (cleanTitle) managed.lastKnownTitle = cleanTitle
        emitEvent({
          kind: 'event',
          event: 'navigated',
          sessionId,
          url: cleanUrl,
          title: cleanTitle,
          timestamp: new Date().toISOString(),
        })
        this.scheduleNavigationPreview(managed)
      }

      view.onNavigationFailed = (error) => {
        emitEvent({
          kind: 'event',
          event: 'navigationFailed',
          sessionId,
          message: formatUnknownError(error),
          timestamp: new Date().toISOString(),
        })
      }

      this.sessions.set(sessionId, managed)
      return managed
    })
  }

  private requireSession(sessionId: string): Effect.Effect<ManagedSession, WebViewError> {
    const existing = this.sessions.get(sessionId)
    if (!existing || existing.closed) {
      return Effect.fail(
        new WebViewClosedError({
          message: `No active WebView for session "${sessionId}". Call webview_open first.`,
          sessionId,
        }),
      )
    }
    return Effect.succeed(existing)
  }

  private closeSession(sessionId: string): Effect.Effect<{ closed: boolean }> {
    return Effect.gen({ self: this }, function* () {
      const existing = this.sessions.get(sessionId)
      if (!existing) return { closed: false }
      yield* Scope.close(existing.scope, Exit.void)
      return { closed: true }
    })
  }

  private runWithSession<A>(
    sessionId: string,
    effect: (session: ManagedSession) => Effect.Effect<A, WebViewError>,
  ): Effect.Effect<A, WebViewError> {
    return Effect.gen({ self: this }, function* () {
      const lock = yield* this.getSessionLock(sessionId)
      return yield* lock.withPermit(
        Effect.gen({ self: this }, function* () {
          const session = yield* this.requireSession(sessionId)
          return yield* effect(session)
        }),
      )
    })
  }

  handleRequest(request: WorkerRequest): Effect.Effect<unknown, WebViewError> {
    const { sessionId, method, params } = request
    switch (method) {
      case 'open':
        return this.handleOpen(sessionId, params as OpenParams)
      case 'history':
        return this.handleHistory(sessionId, params as HistoryParams)
      case 'click':
        return this.handleClick(sessionId, params as ClickParams)
      case 'type':
        return this.handleType(sessionId, params as TypeParams)
      case 'press':
        return this.handlePress(sessionId, params as PressParams)
      case 'scroll':
        return this.handleScroll(sessionId, params as ScrollParams)
      case 'resize':
        return this.handleResize(sessionId, params as ResizeParams)
      case 'evaluate':
        return this.handleEvaluate(sessionId, params as EvaluateParams)
      case 'inspect':
        return this.handleInspect(sessionId, params as InspectParams)
      case 'screenshot':
        return this.handleScreenshot(sessionId, params as ScreenshotParams)
      case 'refresh':
        return this.handleRefresh(sessionId, params as RefreshParams)
      case 'close':
        return this.closeSession(sessionId)
      case 'shutdown':
        return this.shutdown()
      default:
        return Effect.fail(new InvalidArgumentsError({ message: `Unknown worker method: ${String(method)}` }))
    }
  }

  private handleOpen(sessionId: string, params: OpenParams): Effect.Effect<NavigationWorkerResult, WebViewError> {
    return Effect.gen({ self: this }, function* () {
      const url = params.url.trim()
      if (!url) {
        return yield* new InvalidArgumentsError({ message: 'url must be a non-empty string' })
      }
      const lock = yield* this.getSessionLock(sessionId)
      return yield* lock.withPermit(
        Effect.gen({ self: this }, function* () {
          const session = yield* this.acquireSession(sessionId, {
            ...(params.width !== undefined ? { width: params.width } : {}),
            ...(params.height !== undefined ? { height: params.height } : {}),
          })

          const nextWidth =
            params.width !== undefined
              ? clampViewportDimension(params.width, session.viewport.width)
              : session.viewport.width
          const nextHeight =
            params.height !== undefined
              ? clampViewportDimension(params.height, session.viewport.height)
              : session.viewport.height

          if (nextWidth !== session.viewport.width || nextHeight !== session.viewport.height) {
            yield* Effect.tryPromise({
              try: () => session.view.resize(nextWidth, nextHeight),
              catch: (error) =>
                new WebViewActionError({ message: `resize failed: ${formatUnknownError(error)}`, method: 'resize' }),
            })
            session.viewport = { width: nextWidth, height: nextHeight }
          }

          appendDiagnosticLog('worker', 'INFO', 'open.start', {
            sessionId,
            url,
            profileMode: this.config.profileMode,
            attachTargetUrl: session.attachTargetUrl,
          })

          const navResult = yield* Effect.exit(
            Effect.tryPromise({
              try: () => session.view.navigate(url),
              catch: (error) =>
                new WebViewNavigationError({
                  message: `Navigation to ${url} failed: ${formatUnknownError(error)}`,
                  url,
                }),
            }),
          )

          if (Exit.isFailure(navResult)) {
            const navErr =
              navResult.cause.reasons
                .map((reason) =>
                  reason._tag === 'Fail'
                    ? reason.error
                    : new WebViewNavigationError({ message: `Navigation to ${url} failed`, url }),
                )
                .at(0) ?? new WebViewNavigationError({ message: `Navigation to ${url} failed`, url })

            const attachTransportFailed =
              isAttachedChromeRuntime(this.config) &&
              !session.hasNavigated &&
              isChromeAttachTransportError(navErr.message)

            appendDiagnosticLog('worker', 'ERROR', 'open.failed', {
              sessionId,
              url,
              profileMode: this.config.profileMode,
              attachTargetUrl: session.attachTargetUrl,
              attachTransportFailed,
              error: navErr.message,
            })

            if (attachTransportFailed) {
              // Drop the un-navigated view so a subsequent open re-reads DevToolsActivePort cleanly.
              yield* this.closeSession(sessionId)
              const targetLabel = session.attachTargetUrl ?? 'local Chrome'
              return yield* new WebViewNavigationError({
                message: `Failed to attach to Chrome at ${targetLabel} (${navErr.message}). Verify Chrome is running with chrome://inspect/#remote-debugging enabled and accept Chrome's remote debugging permission prompt if shown.`,
                url,
              })
            }

            // Even when Chrome reports an HTTP error (e.g. 400/403), capture a best-effort
            // viewport frame so the sidebar shows the actual error/interstitial page.
            yield* Effect.ignore(
              Effect.gen({ self: this }, function* () {
                yield* Effect.tryPromise({
                  try: () => waitForPaint(session.view, 500),
                  catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'open' }),
                })
                yield* this.captureAndEmitPreview(session)
              }),
            )
            return yield* navErr
          }

          const wasFirstNav = !session.hasNavigated
          session.hasNavigated = true
          if (url && url !== 'about:blank') {
            session.lastKnownUrl = url
          }

          if (wasFirstNav && isAttachedChromeRuntime(this.config)) {
            yield* Effect.ignore(
              Effect.tryPromise({
                try: () =>
                  withPromiseTimeout(
                    session.view.cdp('Emulation.setFocusEmulationEnabled', { enabled: true }),
                    1500,
                    'setFocusEmulationEnabled timed out',
                  ),
                catch: () => new WebViewActionError({ message: 'setFocusEmulationEnabled ignored' }),
              }),
            )
          }

          if (params.waitUntilLoad !== false) {
            yield* Effect.tryPromise({
              try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
              catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'open' }),
            })
          }
          yield* this.capturePreviewBestEffort(session, 'open')
          const meta = yield* Effect.promise(() => this.readLivePageMeta(session))

          appendDiagnosticLog('worker', 'INFO', 'open.ok', {
            sessionId,
            url: meta.url,
            title: meta.title,
            attachTargetUrl: session.attachTargetUrl,
          })

          return {
            url: meta.url,
            title: meta.title,
            viewport: session.viewport,
          }
        }),
      )
    })
  }

  private handleHistory(sessionId: string, params: HistoryParams): Effect.Effect<NavigationWorkerResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        yield* Effect.tryPromise({
          try: () => {
            if (params.action === 'back') return session.view.goBack()
            if (params.action === 'forward') return session.view.goForward()
            return session.view.reload()
          },
          catch: (error) =>
            new WebViewNavigationError({
              message: `History ${params.action} failed: ${formatUnknownError(error)}`,
            }),
        })
        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'history' }),
        })
        yield* this.capturePreviewBestEffort(session, 'history')
        return {
          url: session.view.url,
          title: session.view.title,
          viewport: session.viewport,
        }
      }),
    )
  }

  private handleClick(sessionId: string, params: ClickParams): Effect.Effect<NavigationWorkerResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        const hasSelector = typeof params.selector === 'string' && params.selector.trim().length > 0
        const hasCoords = typeof params.x === 'number' && typeof params.y === 'number'
        if (!hasSelector && !hasCoords) {
          return yield* new InvalidArgumentsError({ message: 'Provide either selector or both x and y coordinates' })
        }

        const selectorTimeoutMs = clampSelectorTimeout(params.timeoutMs)
        const mouseOptions = {
          ...(params.button ? { button: params.button } : {}),
          ...(params.clickCount ? { clickCount: params.clickCount } : {}),
          ...(params.modifiers ? { modifiers: [...params.modifiers] } : {}),
        }

        yield* Effect.tryPromise({
          try: async () => {
            if (hasSelector) {
              const selector = params.selector!.trim()
              if (isAttachedChromeRuntime(this.config)) {
                // Background Chrome tabs throttle requestAnimationFrame, so resolve coordinates via
                // setTimeout polling + scrollIntoView and dispatch a native trusted click at (x, y).
                const center = await waitForSelectorAndCenter(session.view, selector, selectorTimeoutMs)
                await withPromiseTimeout(
                  session.view.click(center.x, center.y, mouseOptions),
                  10_000,
                  `Click at (${center.x}, ${center.y}) timed out after 10000ms`,
                )
                return
              }
              await session.view.click(selector, { ...mouseOptions, timeout: selectorTimeoutMs })
              return
            }
            await withPromiseTimeout(
              session.view.click(params.x!, params.y!, mouseOptions),
              10_000,
              `Click at (${params.x}, ${params.y}) timed out after 10000ms`,
            )
          },
          catch: (error) =>
            new WebViewActionError({ message: `Click failed: ${formatUnknownError(error)}`, method: 'click' }),
        })

        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'click' }),
        })
        yield* this.capturePreviewBestEffort(session, 'click')
        return {
          url: session.view.url,
          title: session.view.title,
          viewport: session.viewport,
        }
      }),
    )
  }

  private handleType(sessionId: string, params: TypeParams): Effect.Effect<NavigationWorkerResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        if (typeof params.selector === 'string' && params.selector.trim().length > 0) {
          const selector = params.selector.trim()
          const selectorTimeoutMs = clampSelectorTimeout(params.timeoutMs)
          yield* Effect.tryPromise({
            try: async () => {
              if (isAttachedChromeRuntime(this.config)) {
                const center = await waitForSelectorAndCenter(session.view, selector, selectorTimeoutMs)
                await withPromiseTimeout(
                  session.view.click(center.x, center.y),
                  10_000,
                  `Focus click for "${selector}" timed out after 10000ms`,
                )
                return
              }
              await session.view.click(selector, { timeout: selectorTimeoutMs })
            },
            catch: (error) =>
              new WebViewActionError({
                message: `Failed to focus selector "${params.selector}": ${formatUnknownError(error)}`,
                method: 'type',
              }),
          })
        }

        if (params.clearFirst) {
          const selectAllModifier = process.platform === 'darwin' ? 'Meta' : 'Control'
          yield* Effect.tryPromise({
            try: async () => {
              await session.view.press('a', { modifiers: [selectAllModifier] })
              await session.view.press('Backspace')
            },
            catch: (error) =>
              new WebViewActionError({ message: `Failed to clear input: ${formatUnknownError(error)}`, method: 'type' }),
          })
        }

        if (params.text.length > 0) {
          yield* Effect.tryPromise({
            try: () => withPromiseTimeout(session.view.type(params.text), 10_000, 'Type timed out after 10000ms'),
            catch: (error) =>
              new WebViewActionError({ message: `Type failed: ${formatUnknownError(error)}`, method: 'type' }),
          })
        }

        if (params.pressEnter) {
          yield* Effect.tryPromise({
            try: () => withPromiseTimeout(session.view.press('Enter'), 10_000, 'Press Enter timed out after 10000ms'),
            catch: (error) =>
              new WebViewActionError({ message: `Press Enter failed: ${formatUnknownError(error)}`, method: 'type' }),
          })
        }

        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'type' }),
        })
        yield* this.capturePreviewBestEffort(session, 'type')
        return {
          url: session.view.url,
          title: session.view.title,
          viewport: session.viewport,
        }
      }),
    )
  }

  private handlePress(sessionId: string, params: PressParams): Effect.Effect<NavigationWorkerResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        const key = params.key.trim()
        if (!key) return yield* new InvalidArgumentsError({ message: 'key must be a non-empty string' })
        yield* Effect.tryPromise({
          try: () =>
            withPromiseTimeout(
              session.view.press(
                key as Parameters<Bun.WebView['press']>[0],
                params.modifiers ? { modifiers: [...params.modifiers] } : undefined,
              ),
              10_000,
              `Press "${key}" timed out after 10000ms`,
            ),
          catch: (error) =>
            new WebViewActionError({ message: `Press "${key}" failed: ${formatUnknownError(error)}`, method: 'press' }),
        })
        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'press' }),
        })
        yield* this.capturePreviewBestEffort(session, 'press')
        return {
          url: session.view.url,
          title: session.view.title,
          viewport: session.viewport,
        }
      }),
    )
  }

  private handleScroll(sessionId: string, params: ScrollParams): Effect.Effect<NavigationWorkerResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        const hasSelector = typeof params.selector === 'string' && params.selector.trim().length > 0
        const selectorTimeoutMs = clampSelectorTimeout(params.timeoutMs)
        yield* Effect.tryPromise({
          try: async () => {
            if (hasSelector) {
              const selector = params.selector!.trim()
              if (isAttachedChromeRuntime(this.config)) {
                await waitForSelectorAndCenter(session.view, selector, selectorTimeoutMs, {
                  block: params.block ?? 'center',
                })
                return
              }
              await session.view.scrollTo(selector, {
                ...(params.block ? { block: params.block } : {}),
                timeout: selectorTimeoutMs,
              })
              return
            }
            const dx = typeof params.dx === 'number' && Number.isFinite(params.dx) ? params.dx : 0
            const dy = typeof params.dy === 'number' && Number.isFinite(params.dy) ? params.dy : 400
            if (isAttachedChromeRuntime(this.config)) {
              // Real Chrome stalls CDP mouseWheel ACKs on occluded/background tabs (up to 60s),
              // so dispatch an instant DOM scroll on the active scrollable container instead.
              await scrollByInPage(session.view, dx, dy)
              return
            }
            await withPromiseTimeout(
              session.view.scroll(dx, dy),
              10_000,
              `Scroll (${dx}, ${dy}) timed out after 10000ms`,
            )
          },
          catch: (error) =>
            new WebViewActionError({ message: `Scroll failed: ${formatUnknownError(error)}`, method: 'scroll' }),
        })
        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'scroll' }),
        })
        yield* this.capturePreviewBestEffort(session, 'scroll')
        return {
          url: session.view.url,
          title: session.view.title,
          viewport: session.viewport,
        }
      }),
    )
  }

  private handleResize(sessionId: string, params: ResizeParams): Effect.Effect<NavigationWorkerResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        const width = clampViewportDimension(params.width, session.viewport.width)
        const height = clampViewportDimension(params.height, session.viewport.height)
        yield* Effect.tryPromise({
          try: () => session.view.resize(width, height),
          catch: (error) =>
            new WebViewActionError({ message: `Resize failed: ${formatUnknownError(error)}`, method: 'resize' }),
        })
        session.viewport = { width, height }
        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'resize' }),
        })
        yield* this.capturePreviewBestEffort(session, 'resize')
        return {
          url: session.view.url,
          title: session.view.title,
          viewport: session.viewport,
        }
      }),
    )
  }

  private handleEvaluate(
    sessionId: string,
    params: EvaluateParams,
  ): Effect.Effect<{ value: unknown; url: string; title: string }, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        const script = params.script.trim()
        if (!script) return yield* new InvalidArgumentsError({ message: 'script must be a non-empty JS expression' })
        const value = yield* Effect.tryPromise({
          try: () => withPromiseTimeout(session.view.evaluate(script), 15_000, 'Evaluate timed out after 15000ms'),
          catch: (error) =>
            new WebViewActionError({ message: `Evaluate failed: ${formatUnknownError(error)}`, method: 'evaluate' }),
        })
        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, Math.min(600, this.paintSettleTimeoutMs())),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'evaluate' }),
        })
        yield* this.capturePreviewBestEffort(session, 'evaluate')
        return {
          value: value === undefined ? null : value,
          url: session.view.url,
          title: session.view.title,
        }
      }),
    )
  }

  private handleInspect(sessionId: string, params: InspectParams): Effect.Effect<InspectResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        const maxTextLength = Math.max(100, Math.min(20_000, Math.round(params.maxTextLength ?? 2000)))
        const maxElements = Math.max(0, Math.min(120, Math.round(params.maxElements ?? 40)))
        const raw = yield* Effect.tryPromise({
          try: () =>
            withPromiseTimeout(
              session.view.evaluate(buildInspectScript(maxTextLength, maxElements)) as Promise<InspectResult>,
              12_000,
              'Inspect timed out after 12000ms',
            ),
          catch: (error) =>
            new WebViewActionError({ message: `Inspect failed: ${formatUnknownError(error)}`, method: 'inspect' }),
        })
        return raw
      }),
    )
  }

  private handleScreenshot(
    sessionId: string,
    params: ScreenshotParams,
  ): Effect.Effect<ScreenshotWorkerResult, WebViewError> {
    return this.runWithSession(sessionId, (session) =>
      Effect.gen({ self: this }, function* () {
        const requestedFormat = params.format ?? 'png'
        if (requestedFormat === 'webp' && this.config.backendType !== 'chrome') {
          return yield* new WebViewActionError({
            message: 'WebP screenshots are only supported by the Chrome backend',
            method: 'screenshot',
          })
        }
        const quality = Math.max(1, Math.min(100, Math.round(params.quality ?? 85)))
        const fullPage = params.fullPage === true

        yield* Effect.tryPromise({
          try: () => waitForPaint(session.view, this.paintSettleTimeoutMs()),
          catch: (error) => new WebViewActionError({ message: formatUnknownError(error), method: 'screenshot' }),
        })

        let base64: string
        let width = session.viewport.width
        let height = session.viewport.height

        if (fullPage) {
          if (this.config.backendType !== 'chrome') {
            return yield* new WebViewActionError({
              message: 'Full-page screenshots require the Chrome backend (CDP Page.captureScreenshot)',
              method: 'screenshot',
            })
          }
          if (!session.hasNavigated) {
            yield* Effect.tryPromise({
              try: () => session.view.navigate('about:blank'),
              catch: (error) => new WebViewNavigationError({ message: formatUnknownError(error) }),
            })
            session.hasNavigated = true
          }
          const cdpShot = yield* Effect.tryPromise({
            try: async () => {
              await session.view.cdp('Page.enable')
              const metrics = (await session.view.cdp('Page.getLayoutMetrics')) as {
                contentSize?: { width?: number; height?: number }
              }
              const captured = (await session.view.cdp('Page.captureScreenshot', {
                format: requestedFormat,
                ...(requestedFormat !== 'png' ? { quality } : {}),
                captureBeyondViewport: true,
                fromSurface: true,
              })) as { data: string }
              return {
                data: captured.data,
                width: Math.round(metrics.contentSize?.width ?? session.viewport.width),
                height: Math.round(metrics.contentSize?.height ?? session.viewport.height),
              }
            },
            catch: (error) =>
              new WebViewActionError({
                message: `CDP full-page screenshot failed: ${formatUnknownError(error)}`,
                method: 'screenshot',
              }),
          })
          base64 = cdpShot.data
          width = cdpShot.width
          height = cdpShot.height
        } else {
          base64 = yield* Effect.tryPromise({
            try: () =>
              session.view.screenshot({
                format: requestedFormat,
                ...(requestedFormat !== 'png' ? { quality } : {}),
                encoding: 'base64',
              }) as Promise<string>,
            catch: (error) =>
              new WebViewActionError({
                message: `Screenshot failed: ${formatUnknownError(error)}`,
                method: 'screenshot',
              }),
          })
        }

        const meta = yield* Effect.promise(() => this.readLivePageMeta(session))

        // Also refresh the live viewport preview frame if this wasn't already a viewport capture,
        // or directly emit the viewport frame when not fullPage.
        if (fullPage) {
          yield* this.capturePreviewBestEffort(session, 'screenshot.fullPage')
        } else {
          emitEvent({
            kind: 'event',
            event: 'previewFrame',
            sessionId: session.sessionId,
            url: meta.url,
            title: meta.title,
            viewport: session.viewport,
            mimeType: mimeTypeFor(requestedFormat),
            base64,
            width,
            height,
            timestamp: new Date().toISOString(),
          })
        }

        return {
          url: meta.url,
          title: meta.title,
          viewport: session.viewport,
          mimeType: mimeTypeFor(requestedFormat),
          base64,
          width,
          height,
          fullPage,
        }
      }),
    )
  }

  private handleRefresh(
    sessionId: string,
    params: RefreshParams,
  ): Effect.Effect<{ refreshed: boolean; url: string; title: string }, WebViewError> {
    return Effect.gen({ self: this }, function* () {
      const existing = this.sessions.get(sessionId)
      if (!existing || existing.closed) {
        return { refreshed: false, url: '', title: '' }
      }
      const lock = yield* this.getSessionLock(sessionId)
      if (params.force) {
        return yield* lock.withPermit(
          Effect.gen({ self: this }, function* () {
            if (existing.closed) return { refreshed: false, url: '', title: '' }
            yield* this.captureAndEmitPreview(existing)
            return { refreshed: true, url: existing.view.url, title: existing.view.title }
          }),
        )
      }
      const maybe = yield* lock.withPermitsIfAvailable(1)(
        Effect.gen({ self: this }, function* () {
          if (existing.closed) return { refreshed: false, url: '', title: '' }
          yield* this.captureAndEmitPreview(existing)
          return { refreshed: true, url: existing.view.url, title: existing.view.title }
        }),
      )
      return Option.isSome(maybe) ? maybe.value : { refreshed: false, url: existing.view.url, title: existing.view.title }
    })
  }

  shutdown(): Effect.Effect<{ ok: true }> {
    return Effect.gen({ self: this }, function* () {
      if (this.shuttingDown) return { ok: true as const }
      this.shuttingDown = true
      const allSessions = [...this.sessions.values()]
      this.sessions.clear()
      for (const session of allSessions) {
        yield* Scope.close(session.scope, Exit.void)
      }
      yield* Effect.sync(() => {
        try {
          Bun.WebView.closeAll()
        } catch {
          // Ignore shutdown race if subprocess already exited.
        }
      })
      return { ok: true as const }
    })
  }
}

function parseWorkerRequest(line: string): WorkerRequest | null {
  try {
    const parsed = JSON.parse(line) as Partial<WorkerRequest>
    if (
      parsed &&
      parsed.kind === 'request' &&
      typeof parsed.id === 'string' &&
      typeof parsed.sessionId === 'string' &&
      typeof parsed.method === 'string' &&
      typeof parsed.params === 'object' &&
      parsed.params !== null
    ) {
      return parsed as WorkerRequest<WorkerMethod>
    }
    return null
  } catch {
    return null
  }
}

async function main(): Promise<void> {
  if (typeof Bun === 'undefined' || typeof Bun.WebView !== 'function') {
    process.stderr.write('Bun.WebView is unavailable in this runtime.\n')
    process.exit(1)
  }

  const config = readWorkerConfig()
  appendDiagnosticLog('worker', 'INFO', 'worker.ready', {
    bunVersion: Bun.version,
    backendType: config.backendType,
    profileMode: config.profileMode,
    profileDir: config.profileMode === 'persistent' ? config.profileDir : undefined,
    cdpUrl: config.cdpUrl,
  })
  const engine = new WebViewWorkerEngine(config)

  const shutdownAndExit = async (code: number, reason = 'eof') => {
    appendDiagnosticLog('worker', 'INFO', 'worker.shutdown', { code, reason })
    await Effect.runPromise(engine.shutdown())
    process.exit(code)
  }

  process.once('SIGTERM', () => {
    void shutdownAndExit(0, 'SIGTERM')
  })
  process.once('SIGINT', () => {
    void shutdownAndExit(0, 'SIGINT')
  })

  emitEvent({
    kind: 'event',
    event: 'ready',
    backendType: config.backendType,
    profileMode: config.profileMode,
  })

  const decoder = new TextDecoder()
  let buffer = ''

  const handleLine = (rawLine: string) => {
    const line = rawLine.trim()
    if (!line) return
    const request = parseWorkerRequest(line)
    if (!request) {
      process.stderr.write(`Ignoring malformed worker request line.\n`)
      return
    }
    const startedAt = Date.now()
    const shouldLog = request.method !== 'refresh'
    if (shouldLog) {
      appendDiagnosticLog('worker', 'INFO', 'req.start', {
        sessionId: request.sessionId,
        method: request.method,
      })
    }
    const task = engine.handleRequest(request).pipe(
      Effect.match({
        onSuccess: (result): WorkerResponse => ({ kind: 'response', id: request.id, ok: true, result }),
        onFailure: (error): WorkerResponse => ({
          kind: 'response',
          id: request.id,
          ok: false,
          error: serializeWorkerError(error),
        }),
      }),
      Effect.tap((response) =>
        Effect.sync(() => {
          if (shouldLog) {
            const durationMs = Date.now() - startedAt
            if (response.ok) {
              appendDiagnosticLog('worker', 'INFO', 'req.ok', {
                sessionId: request.sessionId,
                method: request.method,
                durationMs,
              })
            } else {
              appendDiagnosticLog('worker', 'ERROR', 'req.failed', {
                sessionId: request.sessionId,
                method: request.method,
                durationMs,
                error: response.error.message,
              })
            }
          }
          writeMessage(response)
        }),
      ),
    )
    void Effect.runPromise(task).then(() => {
      if (request.method === 'shutdown') {
        process.exit(0)
      }
    })
  }

  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true })
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      handleLine(line)
      newlineIndex = buffer.indexOf('\n')
    }
  }
  if (buffer.trim()) handleLine(buffer)
  await shutdownAndExit(0)
}

void main()
