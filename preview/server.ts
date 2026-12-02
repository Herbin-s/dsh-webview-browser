import { startPreview } from '@xiehaibin18/dsh-plugin-dev/preview'
import { Effect } from 'effect'
import '../scripts/check-toolchain.js'
import { createWebViewHttpRoutes } from '../src/server/http-routes.js'
import { WebViewSupervisor, type WorkerTransportFactory } from '../src/server/supervisor.js'
import type { OpenParams, WorkerRequest } from '../src/shared/protocol.js'
import page from './index.html'

const DEMO_SESSION_ID = 'preview-session'
const DEMO_ACTION_PATH = '/__preview/action'
const useRealWebView = process.env.PREVIEW_REAL_WEBVIEW === '1'

// Minimal valid 1x1 PNG placeholder generator is tiny, or we render a clean SVG-in-PNG?
// Use a real tiny valid PNG (light-blue/slate header banner 2x2 pixel PNG) for synthetic mode
// so <img> decodes cleanly without launching headless Chrome.
const SYNTHETIC_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAR0lEQVR4nO3PQQ0AIADAsIF/z8OAB2oS0L132jY6+7YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIDfAc5dAAH93gY8AAAAAElFTkSuQmCC'

function createSyntheticTransportFactory(): WorkerTransportFactory {
  return (config, callbacks) =>
    Effect.sync(() => {
      const states = new Map<string, { url: string; title: string; scrollY: number; width: number; height: number }>()
      queueMicrotask(() => {
        callbacks.onMessage({
          kind: 'event',
          event: 'ready',
          backendType: config.backendType,
          profileMode: config.profileMode,
        })
      })

      const emitFrame = (sessionId: string) => {
        const entry = states.get(sessionId)
        if (!entry) return
        callbacks.onMessage({
          kind: 'event',
          event: 'previewFrame',
          sessionId,
          url: entry.url,
          title: entry.title,
          viewport: { width: entry.width, height: entry.height },
          mimeType: 'image/png',
          base64: SYNTHETIC_PNG_BASE64,
          width: entry.width,
          height: entry.height,
          timestamp: new Date().toISOString(),
        })
      }

      return {
        send(request: WorkerRequest) {
          queueMicrotask(() => {
            const { id, sessionId, method, params } = request
            if (method === 'open') {
              const p = params as OpenParams
              const current = states.get(sessionId) ?? {
                url: p.url,
                title: `Preview · ${p.url}`,
                scrollY: 0,
                width: config.defaultWidth,
                height: config.defaultHeight,
              }
              current.url = p.url
              current.title = `Preview · ${p.url}`
              if (p.width) current.width = p.width
              if (p.height) current.height = p.height
              states.set(sessionId, current)
              emitFrame(sessionId)
              callbacks.onMessage({
                kind: 'response',
                id,
                ok: true,
                result: { url: current.url, title: current.title, viewport: { width: current.width, height: current.height } },
              })
              return
            }
            if (method === 'scroll') {
              const current = states.get(sessionId)
              if (!current) {
                callbacks.onMessage({
                  kind: 'response',
                  id,
                  ok: false,
                  error: { tag: 'WebViewClosedError', message: 'Open a URL first.' },
                })
                return
              }
              current.scrollY += 400
              emitFrame(sessionId)
              callbacks.onMessage({
                kind: 'response',
                id,
                ok: true,
                result: { url: current.url, title: current.title, viewport: { width: current.width, height: current.height } },
              })
              return
            }
            if (method === 'refresh') {
              const current = states.get(sessionId)
              if (current) emitFrame(sessionId)
              callbacks.onMessage({
                kind: 'response',
                id,
                ok: true,
                result: { refreshed: Boolean(current), url: current?.url ?? '', title: current?.title ?? '' },
              })
              return
            }
            if (method === 'close') {
              const existed = states.delete(sessionId)
              if (existed) {
                callbacks.onMessage({ kind: 'event', event: 'closed', sessionId, timestamp: new Date().toISOString() })
              }
              callbacks.onMessage({ kind: 'response', id, ok: true, result: { closed: existed } })
              return
            }
            if (method === 'shutdown') {
              states.clear()
              callbacks.onMessage({ kind: 'response', id, ok: true, result: { ok: true } })
              return
            }
            callbacks.onMessage({ kind: 'response', id, ok: true, result: {} })
          })
        },
        async close() {
          states.clear()
        },
      }
    })
}

const supervisor = new WebViewSupervisor(
  useRealWebView
    ? { persistConfig: false }
    : { transportFactory: createSyntheticTransportFactory(), persistConfig: false },
)
const routes = new Map(createWebViewHttpRoutes(supervisor).map((route) => [route.path, route]))

if (!useRealWebView) {
  void supervisor.execute(
    DEMO_SESSION_ID,
    'open',
    { url: 'https://example.com' },
    { actionLog: { tool: 'webview_open', summary: 'https://example.com' } },
  )
}

const server = startPreview({
  page,
  defaultPort: 4317,
  fetch: async (request) => {
    const pathname = new URL(request.url).pathname
    const matched = routes.get(pathname)
    if (matched) return matched.fetch(request)

    if (pathname === DEMO_ACTION_PATH && request.method === 'POST') {
      const body = (await request.json().catch(() => null)) as {
        action?: string
        url?: string
        sessionId?: string
      } | null
      const sessionId = body?.sessionId || DEMO_SESSION_ID
      try {
        if (body?.action === 'open' && typeof body.url === 'string' && body.url.trim()) {
          const result = await supervisor.execute(
            sessionId,
            'open',
            { url: body.url.trim() },
            { actionLog: { tool: 'webview_open', summary: body.url.trim() } },
          )
          return Response.json({ ok: true, result })
        }
        if (body?.action === 'scroll') {
          const result = await supervisor.execute(
            sessionId,
            'scroll',
            { dy: 420 },
            { actionLog: { tool: 'webview_scroll', summary: '(0, 420)' } },
          )
          return Response.json({ ok: true, result })
        }
        if (body?.action === 'close') {
          const result = await supervisor.closeSession(sessionId)
          return Response.json({ ok: true, result })
        }
        return Response.json({ ok: false, error: 'Unsupported preview action' }, { status: 400 })
      } catch (error) {
        return Response.json(
          { ok: false, error: error instanceof Error ? error.message : String(error) },
          { status: 500 },
        )
      }
    }

    return new Response(null, { status: 404 })
  },
})

const shutdown = async () => {
  await supervisor.dispose()
  await server.stop(true)
}
process.once('SIGTERM', () => {
  void shutdown()
})
process.once('SIGINT', () => {
  void shutdown()
})

console.info(
  `Plugin preview (${useRealWebView ? 'REAL Bun.WebView' : 'synthetic mock'}): ${server.url}`,
)
