import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebViewSupervisor } from '../src/server/supervisor.js'
import type { InspectResult, NavigationWorkerResult, ScreenshotWorkerResult } from '../src/shared/protocol.js'

const FIXTURE_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Fixture WebView Page</title>
    <style>
      body { font-family: sans-serif; margin: 0; padding: 24px; height: 1800px; background: #f8fafc; }
      #count { font-size: 24px; font-weight: bold; }
      button, input { font-size: 16px; padding: 8px 12px; }
    </style>
  </head>
  <body>
    <h1>WebView Fixture</h1>
    <p id="count">0</p>
    <button id="inc" type="button" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">Increment</button>
    <input id="note" type="text" placeholder="Write note" />
  </body>
</html>`

test(
  'real Bun.WebView worker handles open, inspect, click, type, evaluate, full-page CDP screenshot, and clean close',
  async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const pathname = new URL(request.url).pathname
        if (pathname === '/blocked') {
          return new Response(null, { status: 403 })
        }
        return new Response(FIXTURE_HTML, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })

    const tempDir = await mkdtemp(join(tmpdir(), 'dsh-wv-int-'))
    const logFilePath = join(tempDir, 'worker.log')

    const supervisor = new WebViewSupervisor({
      persistConfig: false,
      logFilePath,
      config: {
        backendType: 'chrome',
        profileMode: 'ephemeral',
        defaultWidth: 800,
        defaultHeight: 600,
      },
    })

    const sessionId = 'integration-session'
    const baseUrl = server.url.href

    try {
      const opened = await supervisor.execute<'open', NavigationWorkerResult>(
        sessionId,
        'open',
        { url: baseUrl, width: 800, height: 600 },
        { actionLog: { tool: 'webview_open', summary: baseUrl } },
      )
      expect(opened.title).toBe('Fixture WebView Page')
      expect(opened.url).toBe(baseUrl)

      const stateAfterOpen = supervisor.getState(sessionId)
      expect(stateAfterOpen.status).toBe('ready')
      expect(stateAfterOpen.screenshotVersion).toBeGreaterThanOrEqual(1)
      expect(supervisor.getScreenshot(sessionId)?.mimeType).toBe('image/webp')

      const inspected = await supervisor.execute<'inspect', InspectResult>(sessionId, 'inspect', {})
      expect(inspected.title).toBe('Fixture WebView Page')
      expect(inspected.scroll.height).toBeGreaterThan(1000)
      expect(inspected.elements.some((el) => el.selectorHint === '#inc')).toBe(true)
      expect(inspected.elements.some((el) => el.selectorHint === '#note')).toBe(true)

      await supervisor.execute(sessionId, 'click', { selector: '#inc' })
      await supervisor.execute(sessionId, 'type', { selector: '#note', text: 'hello effect' })
      await supervisor.execute(sessionId, 'scroll', { dy: 300 })

      const domState = await supervisor.execute<'evaluate', { value: { count: string; note: string; scrollY: number } }>(
        sessionId,
        'evaluate',
        {
          script: `({ count: document.getElementById('count')?.textContent, note: document.getElementById('note')?.value, scrollY: Math.round(window.scrollY) })`,
        },
      )
      expect(domState.value.count).toBe('1')
      expect(domState.value.note).toBe('hello effect')
      expect(domState.value.scrollY).toBeGreaterThan(0)

      const fullShot = await supervisor.execute<'screenshot', ScreenshotWorkerResult>(sessionId, 'screenshot', {
        fullPage: true,
        format: 'png',
      })
      const pngBytes = Buffer.from(fullShot.base64, 'base64')
      expect(pngBytes[0]).toBe(0x89)
      expect(pngBytes[1]).toBe(0x50)
      expect(fullShot.height).toBeGreaterThan(1000)

      // Missing selector should fail cleanly after timeout without deadlocking subsequent inspect calls.
      await expect(
        supervisor.execute(sessionId, 'click', { selector: '#does-not-exist', timeoutMs: 600 }),
      ).rejects.toThrow(/Click failed/)
      const afterFailedClick = await supervisor.execute<'inspect', InspectResult>(sessionId, 'inspect', {})
      expect(afterFailedClick.title).toBe('Fixture WebView Page')

      // Navigating to a 403 page should reject, yet still capture a best-effort preview frame.
      const prevVersion = supervisor.getState(sessionId).screenshotVersion
      const blockedUrl = `${baseUrl}blocked`
      await expect(
        supervisor.execute(sessionId, 'open', { url: blockedUrl }, { actionLog: { tool: 'webview_open', summary: blockedUrl } }),
      ).rejects.toThrow(/Navigation to .* failed/)
      const errorState = supervisor.getState(sessionId)
      expect(errorState.status).toBe('error')
      expect(errorState.screenshotVersion).toBeGreaterThan(prevVersion)

      const closed = await supervisor.closeSession(sessionId)
      expect(closed.closed).toBe(true)
      expect(supervisor.getState(sessionId).status).toBe('closed')

      const logContent = await readFile(logFilePath, 'utf8')
      expect(logContent).toContain('worker.ready')
      expect(logContent).toContain('session.acquire')
      expect(logContent).toContain('open.ok')
      expect(logContent).toContain('open.failed')
    } finally {
      await supervisor.dispose()
      await server.stop(true)
      await rm(tempDir, { recursive: true, force: true })
    }
  },
  { timeout: 45_000 },
)

test(
  'chrome attach mode fails explicitly on unreachable WebSocket instead of silently spawning headless Chrome',
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'dsh-wv-attach-'))
    const logFilePath = join(tempDir, 'worker.log')
    const supervisor = new WebViewSupervisor({
      persistConfig: false,
      logFilePath,
      config: {
        backendType: 'chrome',
        profileMode: 'attach',
        cdpUrl: 'ws://127.0.0.1:1/devtools/browser/unreachable-test',
        defaultWidth: 800,
        defaultHeight: 600,
      },
    })

    try {
      await expect(
        supervisor.execute('attach-test', 'open', { url: 'https://example.com' }),
      ).rejects.toThrow(/Failed to attach to Chrome at ws:\/\/127\.0\.0\.1:1\/devtools\/browser\/unreachable-test/)

      const logContent = await readFile(logFilePath, 'utf8')
      expect(logContent).toContain('"attachTargetUrl":"ws://127.0.0.1:1/devtools/browser/unreachable-test"')
      expect(logContent).toContain('"attachTransportFailed":true')
    } finally {
      await supervisor.dispose()
      await rm(tempDir, { recursive: true, force: true })
    }
  },
  { timeout: 30_000 },
)
