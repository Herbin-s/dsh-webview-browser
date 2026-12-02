import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isStandaloneBunExecutable, resolveBunExecutable } from '../src/server/bun-binary.js'
import {
  parseHeadedDevToolsActivePort,
  resolveChromeExecutable,
  type HeadedChromeLauncher,
} from '../src/server/headed-chrome.js'
import { createWebViewHttpRoutes } from '../src/server/http-routes.js'
import { WebViewSupervisor, type WorkerTransportFactory } from '../src/server/supervisor.js'
import { createWebViewTools, type HostAgentLike, type HostAttachmentService } from '../src/server/tools.js'
import {
  isChromeAttachTransportError,
  parseDevToolsActivePort,
  resolveChromeAttachTarget,
} from '../src/worker/chrome-attach.js'
import {
  CONFIG_PATH,
  EVENTS_PATH,
  HEADED_WINDOW_PATH,
  PROFILE_SYNC_PATH,
  REFRESH_PATH,
  SCREENSHOT_PATH,
  STATE_PATH,
  clampViewportDimension,
  parseHeadedWindowRequest,
  parsePreviewStreamEvent,
  parseProfileSyncRequest,
  parseRuntimeConfigUpdate,
  parseSessionIdParam,
  parseSessionStateSnapshot,
  type HeadedWindowResponse,
  type OpenParams,
  type ProfileSyncDiscoveryResponse,
  type ProfileSyncResult,
  type WorkerRequest,
} from '../src/shared/protocol.js'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function createMockTransport(options?: { readonly delayMs?: number }): {
  readonly factory: WorkerTransportFactory
  readonly sent: WorkerRequest[]
  readonly closedSessions: string[]
} {
  const sent: WorkerRequest[] = []
  const closedSessions: string[] = []
  const delayMs = options?.delayMs ?? 0

  const factory: WorkerTransportFactory = (config, callbacks) =>
    Effect.sync(() => {
      const urls = new Map<string, string>()
      queueMicrotask(() => {
        callbacks.onMessage({
          kind: 'event',
          event: 'ready',
          backendType: config.backendType,
          profileMode: config.profileMode,
        })
      })

      return {
        send(request) {
          sent.push(request)
          const run = () => {
            const { id, sessionId, method, params } = request
            if (method === 'open') {
              const { url } = params as OpenParams
              urls.set(sessionId, url)
              callbacks.onMessage({
                kind: 'event',
                event: 'previewFrame',
                sessionId,
                url,
                title: `Title for ${url}`,
                viewport: { width: config.defaultWidth, height: config.defaultHeight },
                mimeType: 'image/png',
                base64: TINY_PNG_BASE64,
                width: config.defaultWidth,
                height: config.defaultHeight,
                timestamp: new Date().toISOString(),
              })
              callbacks.onMessage({
                kind: 'response',
                id,
                ok: true,
                result: {
                  url,
                  title: `Title for ${url}`,
                  viewport: { width: config.defaultWidth, height: config.defaultHeight },
                },
              })
              return
            }
            if (method === 'screenshot') {
              const url = urls.get(sessionId) ?? 'about:blank'
              callbacks.onMessage({
                kind: 'response',
                id,
                ok: true,
                result: {
                  url,
                  title: `Title for ${url}`,
                  viewport: { width: config.defaultWidth, height: config.defaultHeight },
                  mimeType: 'image/png',
                  base64: TINY_PNG_BASE64,
                  width: 1,
                  height: 1,
                  fullPage: false,
                },
              })
              return
            }
            if (method === 'refresh') {
              const url = urls.get(sessionId)
              if (url) {
                callbacks.onMessage({
                  kind: 'event',
                  event: 'previewFrame',
                  sessionId,
                  url,
                  title: `Title for ${url}`,
                  viewport: { width: config.defaultWidth, height: config.defaultHeight },
                  mimeType: 'image/png',
                  base64: TINY_PNG_BASE64,
                  width: config.defaultWidth,
                  height: config.defaultHeight,
                  timestamp: new Date().toISOString(),
                })
              }
              callbacks.onMessage({
                kind: 'response',
                id,
                ok: true,
                result: { refreshed: Boolean(url), url: url ?? '', title: url ? `Title for ${url}` : '' },
              })
              return
            }
            if (method === 'close') {
              closedSessions.push(sessionId)
              const existed = urls.delete(sessionId)
              if (existed) {
                callbacks.onMessage({ kind: 'event', event: 'closed', sessionId, timestamp: new Date().toISOString() })
              }
              callbacks.onMessage({ kind: 'response', id, ok: true, result: { closed: existed } })
              return
            }
            if (method === 'shutdown') {
              callbacks.onMessage({ kind: 'response', id, ok: true, result: { ok: true } })
              return
            }
            callbacks.onMessage({ kind: 'response', id, ok: true, result: {} })
          }

          if (delayMs > 0) setTimeout(run, delayMs)
          else queueMicrotask(run)
        },
        async close() {},
      }
    })

  return { factory, sent, closedSessions }
}

test('protocol validators clamp viewports and validate snapshots', () => {
  expect(clampViewportDimension(0, 800)).toBe(1)
  expect(clampViewportDimension(99999, 800)).toBe(16384)
  expect(clampViewportDimension(Number.NaN, 800)).toBe(800)
  expect(parseSessionIdParam('  session-1  ')).toBe('session-1')
  expect(parseSessionIdParam('   ')).toBeNull()
  expect(parseSessionStateSnapshot({ bad: true })).toBeNull()
  expect(parsePreviewStreamEvent({ type: 'heartbeat', timestamp: '2026-12-02T00:00:00.000Z' })).toEqual({
    type: 'heartbeat',
    timestamp: '2026-12-02T00:00:00.000Z',
  })
})

test('supervisor serves state, binary screenshot, refresh, and SSE stream', async () => {
  const mock = createMockTransport()
  const supervisor = new WebViewSupervisor({ transportFactory: mock.factory })
  const routes = new Map(createWebViewHttpRoutes(supervisor).map((route) => [route.path, route]))

  try {
    const idleRes = await routes.get(STATE_PATH)!.fetch(new Request(`http://localhost${STATE_PATH}?sessionId=s1`))
    expect(idleRes.status).toBe(200)
    const idleState = parseSessionStateSnapshot(await idleRes.json())
    expect(idleState?.status).toBe('idle')

    const missingShot = await routes
      .get(SCREENSHOT_PATH)!
      .fetch(new Request(`http://localhost${SCREENSHOT_PATH}?sessionId=s1`))
    expect(missingShot.status).toBe(404)

    // Subscribe to SSE before opening a page
    const sseAbort = new AbortController()
    const sseRes = await routes
      .get(EVENTS_PATH)!
      .fetch(new Request(`http://localhost${EVENTS_PATH}?sessionId=s1`, { signal: sseAbort.signal }))
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()

    const firstChunk = await reader.read()
    expect(decoder.decode(firstChunk.value)).toContain('"status":"idle"')

    await supervisor.execute(
      's1',
      'open',
      { url: 'https://example.com' },
      { actionLog: { tool: 'webview_open', summary: 'https://example.com' } },
    )

    const readyStateRes = await routes.get(STATE_PATH)!.fetch(new Request(`http://localhost${STATE_PATH}?sessionId=s1`))
    const readyState = parseSessionStateSnapshot(await readyStateRes.json())
    expect(readyState?.status).toBe('ready')
    expect(readyState?.url).toBe('https://example.com')
    expect(readyState?.screenshotVersion).toBe(1)
    expect(readyState?.actions).toHaveLength(1)
    expect(readyState?.actions[0]?.tool).toBe('webview_open')

    const shotRes = await routes
      .get(SCREENSHOT_PATH)!
      .fetch(new Request(`http://localhost${SCREENSHOT_PATH}?sessionId=s1&v=1`))
    expect(shotRes.status).toBe(200)
    expect(shotRes.headers.get('content-type')).toBe('image/png')
    const shotBytes = new Uint8Array(await shotRes.arrayBuffer())
    expect(shotBytes[0]).toBe(0x89)

    const refreshRes = await routes.get(REFRESH_PATH)!.fetch(
      new Request(`http://localhost${REFRESH_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's1', force: true }),
      }),
    )
    expect(refreshRes.status).toBe(200)
    const refreshed = parseSessionStateSnapshot(await refreshRes.json())
    expect(refreshed?.screenshotVersion).toBe(2)

    sseAbort.abort()
    await reader.cancel().catch(() => {})
  } finally {
    await supervisor.dispose()
  }
})

test('tools bind agent lifecycle cleanup and attach screenshots', async () => {
  const mock = createMockTransport()
  const supervisor = new WebViewSupervisor({ transportFactory: mock.factory })
  const cleanups: (() => void | Promise<void>)[] = []
  const agent: HostAgentLike = {
    id: 'agent-session-42',
    ctx: {
      effect(register) {
        const dispose = register()
        cleanups.push(dispose)
        return dispose
      },
    },
  }

  const savedAttachments: unknown[] = []
  const attachmentService: HostAttachmentService = {
    async saveImage(input) {
      savedAttachments.push(input)
      return {
        attachmentId: 'sha256:test',
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        name: input.name,
      }
    },
  }

  const tools = new Map(
    createWebViewTools({ supervisor, getAttachments: () => attachmentService }).map((tool) => [tool.name, tool]),
  )
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-wv-test-'))
  const outputPath = join(tempDir, 'shot.png')

  try {
    expect(tools.size).toBe(11)
    const signal = new AbortController().signal

    await tools.get('webview_open')!.execute({ url: 'https://bun.com' }, { agent, signal })
    const shotVal = await tools.get('webview_screenshot')!.execute({ outputPath }, { agent, signal })
    const rendered = tools.get('webview_screenshot')!.output.render({ outputPath }, shotVal)

    expect(savedAttachments).toHaveLength(1)
    expect(rendered.some((block) => block.type === 'image')).toBe(true)
    const diskBytes = await readFile(outputPath)
    expect(diskBytes[0]).toBe(0x89)

    // Simulate agent disposal cleanup
    expect(cleanups).toHaveLength(1)
    await cleanups[0]!()
    expect(mock.closedSessions).toEqual(['agent-session-42'])
  } finally {
    await rm(tempDir, { recursive: true, force: true })
    await supervisor.dispose()
  }
})

test('supervisor honors AbortSignal with AbortError', async () => {
  const mock = createMockTransport({ delayMs: 250 })
  const supervisor = new WebViewSupervisor({ transportFactory: mock.factory })
  try {
    const controller = new AbortController()
    const promise = supervisor.execute('s-abort', 'open', { url: 'https://slow.test' }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    await supervisor.dispose()
  }
})

test('resolveBunExecutable skips Bun AOT host binaries and falls back to BUN_BE_BUN only when no bun CLI exists', () => {
  expect(isStandaloneBunExecutable('/Users/herbin/.bun/bin/bun')).toBe(true)
  expect(isStandaloneBunExecutable('/Applications/BeepSeek/dsh-web-host')).toBe(false)

  const withStandalone = Effect.runSync(
    resolveBunExecutable({
      isBunRuntime: true,
      runtimeExecPath: '/Applications/BeepSeek/dsh-web-host',
      pathEnv: '/usr/bin',
      homeDir: '/Users/tester',
      platform: 'darwin',
      isExecutable: (p) => p === '/Applications/BeepSeek/dsh-web-host' || p === '/Users/tester/.bun/bin/bun',
    }),
  )
  expect(withStandalone).toEqual({ command: '/Users/tester/.bun/bin/bun' })

  const aotFallback = Effect.runSync(
    resolveBunExecutable({
      isBunRuntime: true,
      runtimeExecPath: '/Applications/BeepSeek/dsh-web-host',
      pathEnv: '',
      homeDir: '/Users/tester',
      platform: 'darwin',
      isExecutable: (p) => p === '/Applications/BeepSeek/dsh-web-host',
    }),
  )
  expect(aotFallback).toEqual({
    command: '/Applications/BeepSeek/dsh-web-host',
    envOverrides: { BUN_BE_BUN: '1' },
  })
})

test('config route persists runtime mode changes and restarts worker cleanly', async () => {
  expect(parseRuntimeConfigUpdate({ preset: 'chrome-attach' })).toEqual({
    backendType: 'chrome',
    profileMode: 'attach',
  })

  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-wv-config-'))
  const configFilePath = join(tempDir, 'config.json')
  let spawnCount = 0
  let closeCount = 0

  const factory: WorkerTransportFactory = (config, callbacks) =>
    Effect.sync(() => {
      spawnCount += 1
      queueMicrotask(() => {
        callbacks.onMessage({
          kind: 'event',
          event: 'ready',
          backendType: config.backendType,
          profileMode: config.profileMode,
        })
      })
      return {
        send(request) {
          queueMicrotask(() => {
            if (request.method === 'open') {
              const { url } = request.params as OpenParams
              callbacks.onMessage({
                kind: 'event',
                event: 'previewFrame',
                sessionId: request.sessionId,
                url,
                title: 'Loaded',
                viewport: { width: config.defaultWidth, height: config.defaultHeight },
                mimeType: 'image/png',
                base64: TINY_PNG_BASE64,
                width: config.defaultWidth,
                height: config.defaultHeight,
                timestamp: new Date().toISOString(),
              })
              callbacks.onMessage({
                kind: 'response',
                id: request.id,
                ok: true,
                result: { url, title: 'Loaded', viewport: { width: config.defaultWidth, height: config.defaultHeight } },
              })
              return
            }
            callbacks.onMessage({ kind: 'response', id: request.id, ok: true, result: { ok: true } })
          })
        },
        async close() {
          closeCount += 1
        },
      }
    })

  const supervisor = new WebViewSupervisor({
    transportFactory: factory,
    persistConfig: true,
    configFilePath,
    logFilePath: 'off',
  })
  const routes = new Map(createWebViewHttpRoutes(supervisor).map((route) => [route.path, route]))

  try {
    await supervisor.execute('s-cfg', 'open', { url: 'https://example.com' })
    expect(spawnCount).toBe(1)

    const switchRes = await routes.get(CONFIG_PATH)!.fetch(
      new Request(`http://localhost${CONFIG_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset: 'chrome-attach', sessionId: 's-cfg' }),
      }),
    )
    expect(switchRes.status).toBe(200)
    const body = (await switchRes.json()) as { config: { profileMode: string }; state: unknown }
    expect(body.config.profileMode).toBe('attach')
    expect(parseSessionStateSnapshot(body.state)?.profileMode).toBe('attach')
    expect(parseSessionStateSnapshot(body.state)?.status).toBe('idle')
    expect(closeCount).toBe(1)

    const saved = JSON.parse(await readFile(configFilePath, 'utf8')) as { profileMode: string }
    expect(saved.profileMode).toBe('attach')

    await supervisor.execute('s-cfg', 'open', { url: 'https://x.com/home' })
    expect(spawnCount).toBe(2)

    // Verify a new supervisor instance restores the persisted mode automatically.
    const restored = new WebViewSupervisor({
      transportFactory: factory,
      persistConfig: true,
      configFilePath,
    })
    expect(restored.getPublicConfig().profileMode).toBe('attach')
    await restored.dispose()
  } finally {
    await supervisor.dispose()
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('resolveChromeAttachTarget parses DevToolsActivePort explicitly and fails without fallback when missing', () => {
  expect(parseDevToolsActivePort('9222\n/devtools/browser/abc-123\n')).toBe(
    'ws://127.0.0.1:9222/devtools/browser/abc-123',
  )
  expect(parseDevToolsActivePort('9222\r\n/devtools/browser/win-id\r\n')).toBe(
    'ws://127.0.0.1:9222/devtools/browser/win-id',
  )
  expect(parseDevToolsActivePort('not-a-port\n/devtools/browser/x')).toBeNull()
  expect(parseDevToolsActivePort('9222\nrelative-path')).toBeNull()
  expect(parseDevToolsActivePort('70000\n/devtools/browser/x')).toBeNull()

  const explicit = resolveChromeAttachTarget({
    cdpUrl: 'ws://127.0.0.1:9333/devtools/browser/custom',
    readText: () => null,
  })
  expect(explicit).toEqual({
    url: 'ws://127.0.0.1:9333/devtools/browser/custom',
    source: 'explicit',
  })

  expect(() => resolveChromeAttachTarget({ cdpUrl: 'http://127.0.0.1:9222' })).toThrow(/ws:\/\/ or wss:\/\//)

  const expectedPortFile = '/Users/tester/Library/Application Support/Google/Chrome/DevToolsActivePort'
  const discovered = resolveChromeAttachTarget({
    platform: 'darwin',
    homeDir: '/Users/tester',
    readText: (filePath) => (filePath === expectedPortFile ? '9222\n/devtools/browser/live-uuid\n' : null),
  })
  expect(discovered).toEqual({
    url: 'ws://127.0.0.1:9222/devtools/browser/live-uuid',
    source: 'devtools-active-port',
    portFilePath: expectedPortFile,
  })

  expect(() =>
    resolveChromeAttachTarget({
      platform: 'darwin',
      homeDir: '/Users/tester',
      readText: () => null,
    }),
  ).toThrow(/DevToolsActivePort/)

  expect(() =>
    resolveChromeAttachTarget({
      platform: 'darwin',
      homeDir: '/Users/tester',
      readFile: (filePath) =>
        filePath === expectedPortFile ? { ok: false, code: 'EPERM' } : { ok: false, code: 'ENOENT' },
    }),
  ).toThrow(/Full Disk Access/)

  expect(isChromeAttachTransportError('Navigation to https://x.com failed: Chrome WebSocket closed (code 1006)')).toBe(true)
  expect(isChromeAttachTransportError('Navigation to https://x.com failed: net::ERR_HTTP_RESPONSE_CODE_FAILURE')).toBe(false)
})

test('profile-sync route discovers Chrome profiles, copies selected snapshots without overwriting Cookies or Login Data, and switches to persistent mode', async () => {
  expect(
    parseProfileSyncRequest({
      browserId: 'chrome',
      profileDirName: '../Default',
      categories: ['storage'],
    }),
  ).toBeNull()
  expect(
    parseProfileSyncRequest({
      browserId: 'chrome',
      profileDirName: 'Default',
      categories: [],
    }),
  ).toBeNull()
  expect(
    parseProfileSyncRequest({
      browserId: 'chrome',
      profileDirName: 'Default',
      categories: ['cookies'],
    }),
  ).toBeNull()

  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-wv-sync-'))
  const fakeChromeRoot = join(tempDir, 'chrome-user-data')
  const defaultProfile = join(fakeChromeRoot, 'Default')
  const secondProfile = join(fakeChromeRoot, 'Profile 1')
  const targetProfileDir = join(tempDir, 'isolated-profile')
  const configFilePath = join(tempDir, 'config.json')

  await mkdir(join(defaultProfile, 'Local Storage', 'leveldb'), { recursive: true })
  await mkdir(secondProfile, { recursive: true })
  await mkdir(join(targetProfileDir, 'Default'), { recursive: true })

  await writeFile(
    join(fakeChromeRoot, 'Local State'),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Personal' },
          'Profile 1': { name: 'Work' },
        },
      },
    }),
  )
  await writeFile(join(defaultProfile, 'Cookies'), 'v10-daily-cookies-must-not-overwrite')
  await writeFile(join(targetProfileDir, 'Default', 'Cookies'), 'v11-isolated-cookies-preserved')
  await writeFile(join(defaultProfile, 'Local Storage', 'leveldb', '000001.ldb'), 'ls-bytes')
  await writeFile(join(defaultProfile, 'Local Storage', 'leveldb', 'LOCK'), 'lock-file-should-skip')
  await writeFile(join(defaultProfile, 'History'), 'history-db-bytes')
  await writeFile(join(defaultProfile, 'Bookmarks'), '{"roots":{}}')
  await writeFile(join(defaultProfile, 'Login Data'), 'secret-passwords-must-never-copy')
  await writeFile(join(secondProfile, 'Bookmarks'), '{"roots":{}}')
  await writeFile(join(targetProfileDir, 'SingletonLock'), 'stale-lock')

  let closeCount = 0
  const mock = createMockTransport()
  const wrappedFactory: WorkerTransportFactory = (config, callbacks) =>
    Effect.map(mock.factory(config, callbacks), (transport) => ({
      ...transport,
      async close() {
        closeCount += 1
        await transport.close()
      },
    }))

  const supervisor = new WebViewSupervisor({
    transportFactory: wrappedFactory,
    persistConfig: true,
    configFilePath,
    logFilePath: 'off',
    config: {
      backendType: 'chrome',
      profileMode: 'ephemeral',
      profileDir: targetProfileDir,
    },
    chromeBrowserRoots: [
      {
        browserId: 'chrome',
        browserName: 'Google Chrome',
        userDataDir: fakeChromeRoot,
      },
    ],
  })
  const routes = new Map(createWebViewHttpRoutes(supervisor).map((route) => [route.path, route]))

  try {
    await supervisor.execute('s-sync', 'open', { url: 'https://example.com' })

    const discoverRes = await routes.get(PROFILE_SYNC_PATH)!.fetch(new Request(`http://localhost${PROFILE_SYNC_PATH}`))
    expect(discoverRes.status).toBe(200)
    const discovered = (await discoverRes.json()) as ProfileSyncDiscoveryResponse
    expect(discovered.profiles).toHaveLength(2)
    expect(discovered.profiles[0]).toMatchObject({
      browserId: 'chrome',
      profileDirName: 'Default',
      displayName: 'Personal (Default)',
      hasStorage: true,
      hasHistory: true,
      hasBookmarks: true,
    })
    expect(discovered.profiles[1]).toMatchObject({
      profileDirName: 'Profile 1',
      displayName: 'Work (Profile 1)',
      hasStorage: false,
      hasBookmarks: true,
    })
    expect(discovered.lastSync).toBeNull()

    const syncRes = await routes.get(PROFILE_SYNC_PATH)!.fetch(
      new Request(`http://localhost${PROFILE_SYNC_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          browserId: 'chrome',
          profileDirName: 'Default',
          categories: ['storage', 'history'],
          switchToPersistent: true,
          sessionId: 's-sync',
        }),
      }),
    )
    expect(syncRes.status).toBe(200)
    const synced = (await syncRes.json()) as ProfileSyncResult
    expect(synced.config.profileMode).toBe('persistent')
    expect(synced.state.profileMode).toBe('persistent')
    expect(synced.state.status).toBe('idle')
    expect(synced.sync.copiedItems).toEqual(['Local Storage', 'History'])
    expect(closeCount).toBe(1)

    expect(await readFile(join(targetProfileDir, 'Default', 'Local Storage', 'leveldb', '000001.ldb'), 'utf8')).toBe(
      'ls-bytes',
    )
    expect(await readFile(join(targetProfileDir, 'Default', 'History'), 'utf8')).toBe('history-db-bytes')
    // Existing isolated v11 Cookies must remain untouched; LOCK, unselected Bookmarks, and Login Data must not copy.
    expect(await readFile(join(targetProfileDir, 'Default', 'Cookies'), 'utf8')).toBe('v11-isolated-cookies-preserved')
    expect(existsSync(join(targetProfileDir, 'Default', 'Local Storage', 'leveldb', 'LOCK'))).toBe(false)
    expect(existsSync(join(targetProfileDir, 'Default', 'Bookmarks'))).toBe(false)
    expect(existsSync(join(targetProfileDir, 'Default', 'Login Data'))).toBe(false)
    expect(existsSync(join(targetProfileDir, 'SingletonLock'))).toBe(false)

    // Subsequent discovery reports lastSync metadata.
    const rediscover = (await (
      await routes.get(PROFILE_SYNC_PATH)!.fetch(new Request(`http://localhost${PROFILE_SYNC_PATH}`))
    ).json()) as ProfileSyncDiscoveryResponse
    expect(rediscover.lastSync?.profileDirName).toBe('Default')
    expect(rediscover.lastSync?.copiedItems).toEqual(['Local Storage', 'History'])
  } finally {
    await supervisor.dispose()
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('headed-window route manages launch, human lock, attach handoff, pause, and clean return to headless persistent mode', async () => {
  expect(parseHeadedWindowRequest({ action: 'launch', sessionId: 's1', url: 'https://x.com/home' })).toEqual({
    action: 'launch',
    sessionId: 's1',
    url: 'https://x.com/home',
  })
  expect(parseHeadedWindowRequest({ action: 'invalid' })).toBeNull()
  expect(parseHeadedDevToolsActivePort('61234\n/devtools/browser/abc\n')).toEqual({
    port: 61234,
    wsUrl: 'ws://127.0.0.1:61234/devtools/browser/abc',
  })
  expect(
    resolveChromeExecutable({
      platform: 'darwin',
      homeDir: '/Users/tester',
      env: {},
      isExecutable: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    }),
  ).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')

  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-wv-headed-'))
  const configFilePath = join(tempDir, 'config.json')
  const profileDir = join(tempDir, 'chrome-profile')
  let launchedCount = 0
  let closedCount = 0
  let lastWorkerCdpUrl: string | undefined
  let exitCallback: (() => void) | null = null

  const fakeLauncher: HeadedChromeLauncher = async (options) => {
    launchedCount += 1
    return {
      pid: 42420 + launchedCount,
      port: 61234,
      cdpUrl: 'ws://127.0.0.1:61234/devtools/browser/headed-test',
      profileDir: options.profileDir,
      ...(options.initialUrl ? { initialUrl: options.initialUrl } : {}),
      startedAt: new Date().toISOString(),
      queryActivePageUrl: async () => 'https://x.com/home',
      onExit(listener) {
        exitCallback = listener
      },
      async close() {
        closedCount += 1
        exitCallback?.()
      },
    }
  }

  const mock = createMockTransport()
  const inspectingFactory: WorkerTransportFactory = (config, callbacks) => {
    lastWorkerCdpUrl = config.cdpUrl
    return mock.factory(config, callbacks)
  }

  const supervisor = new WebViewSupervisor({
    transportFactory: inspectingFactory,
    headedChromeLauncher: fakeLauncher,
    persistConfig: true,
    configFilePath,
    logFilePath: 'off',
    config: {
      backendType: 'chrome',
      profileMode: 'persistent',
      profileDir,
    },
  })
  const routes = new Map(createWebViewHttpRoutes(supervisor).map((route) => [route.path, route]))

  try {
    // 1. Launch headed window for manual verification/login.
    const launchRes = await routes.get(HEADED_WINDOW_PATH)!.fetch(
      new Request(`http://localhost${HEADED_WINDOW_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'launch', sessionId: 's-headed', url: 'https://chatgpt.com/' }),
      }),
    )
    expect(launchRes.status).toBe(200)
    const launched = (await launchRes.json()) as HeadedWindowResponse
    expect(launchedCount).toBe(1)
    expect(launched.headedWindow.status).toBe('human')
    expect(launched.state.headedWindowStatus).toBe('human')

    // While user is completing manual verification, agent tools must pause cleanly.
    await expect(supervisor.execute('s-headed', 'open', { url: 'https://x.com/home' })).rejects.toThrow(
      /real Chrome window is currently open/,
    )

    // 2. Hand off to Agent while keeping the real headed Chrome window alive.
    const attachRes = await routes.get(HEADED_WINDOW_PATH)!.fetch(
      new Request(`http://localhost${HEADED_WINDOW_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'attach', sessionId: 's-headed' }),
      }),
    )
    expect(attachRes.status).toBe(200)
    const attached = (await attachRes.json()) as HeadedWindowResponse
    expect(attached.headedWindow.status).toBe('attached')
    expect(attached.state.headedWindowStatus).toBe('attached')
    expect(attached.config.profileMode).toBe('persistent')
    expect(attached.state.profileMode).toBe('persistent')
    expect(attached.state.url).toBe('https://x.com/home')
    expect(lastWorkerCdpUrl).toBe('ws://127.0.0.1:61234/devtools/browser/headed-test')

    // Persisted config must remain chrome-persistent (never persist ephemeral headed port).
    const persistedDuringAttach = JSON.parse(await readFile(configFilePath, 'utf8')) as {
      profileMode: string
      cdpUrl?: string
    }
    expect(persistedDuringAttach.profileMode).toBe('persistent')
    expect(persistedDuringAttach.cdpUrl).toBeUndefined()

    // 3. Pause back to human without closing window.
    const pauseRes = await routes.get(HEADED_WINDOW_PATH)!.fetch(
      new Request(`http://localhost${HEADED_WINDOW_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'pause', sessionId: 's-headed' }),
      }),
    )
    expect(pauseRes.status).toBe(200)
    expect(((await pauseRes.json()) as HeadedWindowResponse).headedWindow.status).toBe('human')

    // 4. Close headed window and return cleanly to headless persistent mode.
    const closeRes = await routes.get(HEADED_WINDOW_PATH)!.fetch(
      new Request(`http://localhost${HEADED_WINDOW_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'close', sessionId: 's-headed' }),
      }),
    )
    expect(closeRes.status).toBe(200)
    const closed = (await closeRes.json()) as HeadedWindowResponse
    expect(closedCount).toBe(1)
    expect(closed.headedWindow.status).toBe('closed')
    expect(closed.config.profileMode).toBe('persistent')
    expect(closed.config.cdpUrl).toBeUndefined()
    expect(closed.state.headedWindowStatus).toBe('closed')
  } finally {
    await supervisor.dispose()
    await rm(tempDir, { recursive: true, force: true })
  }
})
