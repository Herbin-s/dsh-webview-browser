# dsh-webview-browser — Initial Design Notes

## Goal

Build a standalone DeepSeek Harness (DSH) plugin that provides a persistent, agent-operable `Bun.WebView` browser with a live visual preview in DSH's right sidebar.

This works identically across Chrome / Web clients, macOS Swift Shell, and LAN browsers because rendering happens on the Host side rather than relying on Electron `<webview>` or same-origin `<iframe>` embedding.

## Core Design Principles

1. **Host-managed persistent `Bun.WebView` lifecycle (instead of ad-hoc scripts or raw REPL state)**
   - Manage live `Bun.WebView` instances inside a dedicated Host service (or lightweight Bun worker subprocess when hosted under Node) keyed by session/tab ID.
   - Clean up instances automatically on plugin disposal, session close, or idle timeout to avoid leaking headless Chrome/WebKit processes.
   - Keep flexibility for advanced automation by exposing structured tools (`open`, `click`, `type`, `scroll`, `evaluate`, `screenshot`, `close`) plus an optional script-execution tool against the active `Bun.WebView` instance.

2. **Backend & profile modes**
   - Default to isolated Chrome backend (`backend: { type: "chrome", url: false }`) with optional persistent `dataStore: { directory }` so cookies and login state can survive across turns without touching the user's daily browser.
   - Support an explicit opt-in mode to attach to an existing Chrome instance with remote debugging enabled (`chrome://inspect/#remote-debugging` / `DevToolsActivePort` or explicit CDP WebSocket URL) when sharing real browser credentials is desired.
   - Optionally support macOS WebKit backend when explicitly selected or Chrome is unavailable.
   - Remember that within a single Bun process, the Chrome backend is a process-level singleton (the first `new Bun.WebView` determines the launch/connect config and `dataStore.directory`).

3. **Event-driven preview sync + low-frequency fallback**
   - Push fresh viewport snapshots (preferring compact WebP for live preview, PNG/CDP full-page on demand) to the right-sidebar panel via WebSocket/SSE immediately after every agent operation (waiting two `requestAnimationFrame` ticks) and on `view.onNavigated`.
   - Supplement with low-frequency polling (e.g., 2–3s) only while the sidebar tab is actively visible in the foreground, pausing automatically when hidden.
   - Guarantee that what the user sees in the sidebar matches the exact WebView state the agent is operating on.

## Phased Roadmap

### V1 — Visualized Persistent WebView (MVP, read-only preview)
- Host service managing persistent `Bun.WebView` instances per session/tab.
- Agent tools to navigate, click, type, scroll, evaluate JS, inspect layout/text, and capture viewport or CDP full-page screenshots.
- Right-sidebar DSH panel displaying:
  - Current URL, page title, viewport dimensions, and backend/status indicator.
  - Live screenshot canvas synced on every agent action + visible-only low-frequency refresh.
  - Recent agent action timeline / log and manual refresh button.

### V2 — Visual Feedback & Annotation to Agent
- One-click **Send screenshot to agent** directly from the sidebar preview.
- Lightweight client-side annotation overlay (boxes, arrows, highlights, text notes) composited onto the screenshot before sending.
- **Coordinate-to-DOM lookup**: when the user clicks or draws a box on the screenshot, query `document.elementFromPoint(x, y)` in the live `Bun.WebView` to attach target element tag, selector, text snippet, and bounding box alongside the annotated image.

### V3 — User-Initiated Pages & Light Takeover
- Allow the user to open a URL directly in the sidebar WebView so the agent can inspect and work on it.
- Optional light interaction controls (click-at-point, scroll, send text/paste bar) for unblocking login prompts or dialogs without rebuilding full remote IME synchronization.

## Planned Technical Stack

- **Repository baseline**: Initialized from `dsh-plugin-template` (DSH Cordis Host + Client plugin architecture, `dsh-plugin-dev` build/preview tooling).
- **TypeScript / Host & Core Logic**: Explore **Effect** (`effect`) for typed error handling, resource/scope lifecycle management (`Scope` / `acquireRelease` for `Bun.WebView` instances), concurrency/queue serialization per view, and structured streams/events.
- **Client UI**: Explore **shadcn UI-SDK** (keeping compatibility with DSH's shared React host runtime and scoped theme tokens).

## References

- Bun WebView docs: https://bun.com/docs/runtime/webview.md
- DSH plugin template & build/preview workflow: `README.md` in this repository
