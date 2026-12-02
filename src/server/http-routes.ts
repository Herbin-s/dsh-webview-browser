import {
  CONFIG_PATH,
  EVENTS_PATH,
  HEADED_WINDOW_PATH,
  PROFILE_SYNC_PATH,
  REFRESH_PATH,
  SCREENSHOT_PATH,
  STATE_PATH,
  parseHeadedWindowRequest,
  parseProfileSyncRequest,
  parseRuntimeConfigUpdate,
  parseSessionIdParam,
  type PreviewStreamEvent,
} from '../shared/protocol.js'
import type { WebViewSupervisor } from './supervisor.js'

export interface HttpRouteSpec {
  readonly path: string
  readonly methods: readonly ('GET' | 'POST')[]
  readonly requestBody: 'buffered'
  readonly fetch: (request: Request) => Promise<Response>
}

const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const
const SSE_HEARTBEAT_MS = 20_000

function encodeSseEvent(event: PreviewStreamEvent): Uint8Array {
  const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
  return new TextEncoder().encode(payload)
}

function resolveSessionIdFromUrl(request: Request): string | null {
  const url = new URL(request.url)
  return parseSessionIdParam(url.searchParams.get('sessionId'))
}

export function createWebViewHttpRoutes(supervisor: WebViewSupervisor): readonly HttpRouteSpec[] {
  const handleState = async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { ...NO_STORE_HEADERS, allow: 'GET' } })
    }
    const sessionId = resolveSessionIdFromUrl(request) ?? 'default'
    return Response.json(supervisor.getState(sessionId), { headers: NO_STORE_HEADERS })
  }

  const handleScreenshot = async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { ...NO_STORE_HEADERS, allow: 'GET' } })
    }
    const sessionId = resolveSessionIdFromUrl(request) ?? 'default'
    const shot = supervisor.getScreenshot(sessionId)
    if (!shot) {
      return new Response(null, { status: 404, headers: NO_STORE_HEADERS })
    }
    const copy = new Uint8Array(shot.bytes.byteLength)
    copy.set(shot.bytes)
    return new Response(copy, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        'content-type': shot.mimeType,
        'x-webview-screenshot-version': String(shot.version),
      },
    })
  }

  const handleEvents = async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { ...NO_STORE_HEADERS, allow: 'GET' } })
    }
    const sessionId = resolveSessionIdFromUrl(request) ?? 'default'
    let cleanup: (() => void) | null = null

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        const closeAll = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
          request.signal.removeEventListener('abort', closeAll)
          try {
            controller.close()
          } catch {
            // Stream may already be closed by the consumer.
          }
        }

        const enqueue = (event: PreviewStreamEvent) => {
          if (closed) return
          try {
            controller.enqueue(encodeSseEvent(event))
          } catch {
            closeAll()
          }
        }

        enqueue({ type: 'snapshot', state: supervisor.getState(sessionId) })
        const unsubscribe = supervisor.subscribeSession(sessionId, enqueue)
        const heartbeat = setInterval(() => {
          enqueue({ type: 'heartbeat', timestamp: new Date().toISOString() })
        }, SSE_HEARTBEAT_MS)
        heartbeat.unref?.()

        cleanup = closeAll
        if (request.signal.aborted) {
          closeAll()
        } else {
          request.signal.addEventListener('abort', closeAll, { once: true })
        }
      },
      cancel() {
        cleanup?.()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  }

  const handleRefresh = async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { ...NO_STORE_HEADERS, allow: 'POST' } })
    }
    const body = (await request.json().catch(() => null)) as { sessionId?: unknown; force?: unknown } | null
    const sessionId =
      typeof body?.sessionId === 'string'
        ? parseSessionIdParam(body.sessionId)
        : resolveSessionIdFromUrl(request)
    if (!sessionId) {
      return Response.json({ error: 'Invalid sessionId' }, { status: 400, headers: NO_STORE_HEADERS })
    }
    const force = body?.force === true
    const state = await supervisor.refreshSession(sessionId, force)
    return Response.json(state, { headers: NO_STORE_HEADERS })
  }

  const handleConfig = async (request: Request): Promise<Response> => {
    if (request.method === 'GET') {
      return Response.json(supervisor.getPublicConfig(), { headers: NO_STORE_HEADERS })
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { ...NO_STORE_HEADERS, allow: 'GET, POST' } })
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    const update = parseRuntimeConfigUpdate(body)
    if (!update) {
      return Response.json({ error: 'Invalid WebView runtime config' }, { status: 400, headers: NO_STORE_HEADERS })
    }
    try {
      const config = await supervisor.reconfigure(update)
      const sessionId =
        typeof body?.sessionId === 'string'
          ? parseSessionIdParam(body.sessionId) ?? 'default'
          : resolveSessionIdFromUrl(request) ?? 'default'
      return Response.json({ config, state: supervisor.getState(sessionId) }, { headers: NO_STORE_HEADERS })
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
  }

  const handleProfileSync = async (request: Request): Promise<Response> => {
    if (request.method === 'GET') {
      return Response.json(supervisor.getProfileSyncInfo(), { headers: NO_STORE_HEADERS })
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { ...NO_STORE_HEADERS, allow: 'GET, POST' } })
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    const parsed = parseProfileSyncRequest(body)
    if (!parsed) {
      return Response.json(
        { error: 'Invalid Chrome profile sync request. Select a Chrome profile and at least one category.' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    try {
      const result = await supervisor.syncProfileFromChrome(parsed)
      return Response.json(result, { headers: NO_STORE_HEADERS })
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
  }

  const handleHeadedWindow = async (request: Request): Promise<Response> => {
    if (request.method === 'GET') {
      const sessionId = resolveSessionIdFromUrl(request) ?? 'default'
      return Response.json(
        {
          headedWindow: supervisor.getHeadedWindowState(),
          config: supervisor.getPublicConfig(),
          state: supervisor.getState(sessionId),
        },
        { headers: NO_STORE_HEADERS },
      )
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { ...NO_STORE_HEADERS, allow: 'GET, POST' } })
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    const parsed = parseHeadedWindowRequest(body)
    if (!parsed) {
      return Response.json(
        { error: 'Invalid headed window action. Expected launch, pause, attach, or close.' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    try {
      const sessionId = parsed.sessionId ?? resolveSessionIdFromUrl(request) ?? 'default'
      let result
      if (parsed.action === 'launch') {
        result = await supervisor.launchHeadedWindow({ sessionId, ...(parsed.url ? { url: parsed.url } : {}) })
      } else if (parsed.action === 'pause') {
        result = await supervisor.pauseHeadedWindow({ sessionId })
      } else if (parsed.action === 'attach') {
        result = await supervisor.attachToHeadedWindow({ sessionId })
      } else {
        result = await supervisor.closeHeadedWindow({ sessionId })
      }
      return Response.json(result, { headers: NO_STORE_HEADERS })
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
  }

  return [
    { path: STATE_PATH, methods: ['GET'], requestBody: 'buffered', fetch: handleState },
    { path: SCREENSHOT_PATH, methods: ['GET'], requestBody: 'buffered', fetch: handleScreenshot },
    { path: EVENTS_PATH, methods: ['GET'], requestBody: 'buffered', fetch: handleEvents },
    { path: REFRESH_PATH, methods: ['POST'], requestBody: 'buffered', fetch: handleRefresh },
    { path: CONFIG_PATH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: handleConfig },
    { path: PROFILE_SYNC_PATH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: handleProfileSync },
    { path: HEADED_WINDOW_PATH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: handleHeadedWindow },
  ]
}
