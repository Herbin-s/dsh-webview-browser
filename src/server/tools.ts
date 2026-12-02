import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type {
  ClickParams,
  EvaluateParams,
  HistoryParams,
  InspectParams,
  InspectResult,
  KeyModifier,
  MouseButton,
  NavigationWorkerResult,
  OpenParams,
  PressParams,
  ResizeParams,
  ScreenshotParams,
  ScreenshotWorkerResult,
  ScrollBlock,
  ScrollParams,
  TypeParams,
} from '../shared/protocol.js'
import type { WebViewSupervisor } from './supervisor.js'

export interface HostImageAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: {
    readonly width: number
    readonly height: number
  }
}

export interface HostAttachmentService {
  saveImage(input: {
    readonly data: Uint8Array
    readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
    readonly name?: string
  }): Promise<HostImageAttachmentRef>
}

export interface HostAgentLike {
  readonly id: string
  readonly ctx?: {
    effect?(register: () => () => void | Promise<void>, label?: string): () => void | Promise<void>
  }
}

export interface HostToolRunContext {
  readonly agent?: HostAgentLike
  readonly signal: AbortSignal
}

export type HostContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: HostImageAttachmentRef }

export interface HostJsonSchemaNode {
  readonly type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  readonly properties?: Record<string, HostJsonSchemaNode>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: HostJsonSchemaNode
  readonly enum?: readonly (string | number | boolean | null)[]
  readonly description?: string
  readonly default?: unknown
}

export interface HostToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: HostJsonSchemaNode
    render(args: unknown, value: unknown): HostContentBlock[]
  }
  readonly timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec: HostToolRunContext): Promise<unknown>
}

const VIEWPORT_SCHEMA: HostJsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    width: { type: 'integer' },
    height: { type: 'integer' },
  },
  required: ['width', 'height'],
}

const NAV_OUTPUT_SCHEMA: HostJsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string' },
    title: { type: 'string' },
    viewport: VIEWPORT_SCHEMA,
  },
  required: ['url', 'title', 'viewport'],
}

const IMAGE_ATTACHMENT_SCHEMA: HostJsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string' },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer' },
        height: { type: 'integer' },
      },
      required: ['width', 'height'],
    },
  },
  required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  throw new Error('Tool arguments must be a JSON object')
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`"${key}" must be a string`)
  return value
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = optionalString(record, key)
  if (!value || value.trim().length === 0) throw new Error(`"${key}" must be a non-empty string`)
  return value
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`"${key}" must be a finite number`)
  return value
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`"${key}" must be a boolean`)
  return value
}

function optionalModifiers(record: Record<string, unknown>): KeyModifier[] | undefined {
  const value = record.modifiers
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('"modifiers" must be an array')
  const valid = new Set<KeyModifier>(['Shift', 'Control', 'Alt', 'Meta'])
  const out: KeyModifier[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !valid.has(entry as KeyModifier)) {
      throw new Error(`Invalid modifier: ${String(entry)}`)
    }
    out.push(entry as KeyModifier)
  }
  return out
}

function truncateText(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

function formatNavSummary(verb: string, result: NavigationWorkerResult): string {
  const titlePart = result.title ? ` (${result.title})` : ''
  return `${verb}: ${result.url || 'about:blank'}${titlePart} [${result.viewport.width}x${result.viewport.height}]`
}

export function createWebViewTools(options: {
  readonly supervisor: WebViewSupervisor
  readonly getAttachments?: () => HostAttachmentService | undefined
  readonly onSessionActive?: (agent: HostAgentLike) => void
}): HostToolDefinition[] {
  const { supervisor, getAttachments, onSessionActive } = options
  const boundAgents = new WeakSet<HostAgentLike>()

  function resolveSessionId(exec: HostToolRunContext): string {
    const agent = exec.agent
    if (!agent) return 'default'
    if (!boundAgents.has(agent)) {
      boundAgents.add(agent)
      onSessionActive?.(agent)
      agent.ctx?.effect?.(
        () => () => supervisor.closeSession(agent.id).then(() => undefined),
        `dsh-webview-browser: session ${agent.id}`,
      )
    }
    return agent.id
  }

  return [
    {
      name: 'webview_open',
      description:
        'Open or navigate the persistent Bun.WebView browser for this session to a URL and sync the live right-sidebar preview.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', description: 'Target URL (http://, https://, file://, or data:).' },
          width: { type: 'integer', description: 'Optional viewport width in CSS pixels (1-16384).' },
          height: { type: 'integer', description: 'Optional viewport height in CSS pixels (1-16384).' },
          waitUntilLoad: { type: 'boolean', description: 'Wait for fonts and two animation frames after load (default true).' },
        },
        required: ['url'],
      },
      output: {
        schema: NAV_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: formatNavSummary('Opened', value as NavigationWorkerResult) }],
      },
      timeoutMs: 45_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const url = requiredString(record, 'url')
        const width = optionalNumber(record, 'width')
        const height = optionalNumber(record, 'height')
        const waitUntilLoad = optionalBoolean(record, 'waitUntilLoad')
        const params: OpenParams = {
          url,
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(waitUntilLoad !== undefined ? { waitUntilLoad } : {}),
        }
        return supervisor.execute< 'open', NavigationWorkerResult >(resolveSessionId(exec), 'open', params, {
          signal: exec.signal,
          timeoutMs: 40_000,
          actionLog: { tool: 'webview_open', summary: truncateText(url, 96) },
        })
      },
    },
    {
      name: 'webview_history',
      description: 'Navigate backward, forward, or reload the current page in the session Bun.WebView.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['back', 'forward', 'reload'], description: 'History navigation action.' },
        },
        required: ['action'],
      },
      output: {
        schema: NAV_OUTPUT_SCHEMA,
        render: (args, value) => {
          const action = (args as { action?: string })?.action ?? 'history'
          return [{ type: 'text', text: formatNavSummary(`History (${action})`, value as NavigationWorkerResult) }]
        },
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const action = requiredString(record, 'action')
        if (action !== 'back' && action !== 'forward' && action !== 'reload') {
          throw new Error('"action" must be one of "back", "forward", or "reload"')
        }
        const params: HistoryParams = { action }
        return supervisor.execute<'history', NavigationWorkerResult>(resolveSessionId(exec), 'history', params, {
          signal: exec.signal,
          timeoutMs: 25_000,
          actionLog: { tool: 'webview_history', summary: action },
        })
      },
    },
    {
      name: 'webview_click',
      description: 'Click an element by CSS selector (waits until actionable) or at viewport (x, y) coordinates.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          selector: { type: 'string', description: 'CSS selector to click when coordinates are omitted.' },
          x: { type: 'number', description: 'Viewport X coordinate in CSS pixels.' },
          y: { type: 'number', description: 'Viewport Y coordinate in CSS pixels.' },
          button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
          clickCount: { type: 'integer', enum: [1, 2, 3], description: 'Number of clicks (default 1).' },
          modifiers: {
            type: 'array',
            items: { type: 'string', enum: ['Shift', 'Control', 'Alt', 'Meta'] },
            description: 'Modifier keys held during click.',
          },
          timeoutMs: { type: 'integer', description: 'Selector actionability timeout in milliseconds.' },
        },
      },
      output: {
        schema: NAV_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: formatNavSummary('Clicked', value as NavigationWorkerResult) }],
      },
      timeoutMs: 35_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const selector = optionalString(record, 'selector')
        const x = optionalNumber(record, 'x')
        const y = optionalNumber(record, 'y')
        const button = optionalString(record, 'button') as MouseButton | undefined
        const clickCount = optionalNumber(record, 'clickCount') as 1 | 2 | 3 | undefined
        const modifiers = optionalModifiers(record)
        const timeoutMs = optionalNumber(record, 'timeoutMs')
        if (!selector && (x === undefined || y === undefined)) {
          throw new Error('Provide either "selector" or both "x" and "y" coordinates')
        }
        const params: ClickParams = {
          ...(selector !== undefined ? { selector } : {}),
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          ...(button !== undefined ? { button } : {}),
          ...(clickCount !== undefined ? { clickCount } : {}),
          ...(modifiers !== undefined ? { modifiers } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        }
        const summary = selector ? truncateText(selector, 72) : `(${Math.round(x!)}, ${Math.round(y!)})`
        return supervisor.execute<'click', NavigationWorkerResult>(resolveSessionId(exec), 'click', params, {
          signal: exec.signal,
          timeoutMs: 28_000,
          actionLog: { tool: 'webview_click', summary },
        })
      },
    },
    {
      name: 'webview_type',
      description: 'Type text into the focused element or a target CSS selector using native trusted input.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', description: 'Text to insert.' },
          selector: { type: 'string', description: 'Optional CSS selector to click and focus first.' },
          clearFirst: { type: 'boolean', description: 'Select all and clear existing input before typing.' },
          pressEnter: { type: 'boolean', description: 'Press Enter after inserting text.' },
          timeoutMs: { type: 'integer', description: 'Selector wait timeout in milliseconds.' },
        },
        required: ['text'],
      },
      output: {
        schema: NAV_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: formatNavSummary('Typed', value as NavigationWorkerResult) }],
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const text = optionalString(record, 'text')
        if (text === undefined) throw new Error('"text" must be a string')
        const selector = optionalString(record, 'selector')
        const clearFirst = optionalBoolean(record, 'clearFirst')
        const pressEnter = optionalBoolean(record, 'pressEnter')
        const timeoutMs = optionalNumber(record, 'timeoutMs')
        const params: TypeParams = {
          text,
          ...(selector !== undefined ? { selector } : {}),
          ...(clearFirst !== undefined ? { clearFirst } : {}),
          ...(pressEnter !== undefined ? { pressEnter } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        }
        const summary = selector
          ? `${truncateText(selector, 36)} ← ${truncateText(text, 40)}`
          : truncateText(text, 72)
        return supervisor.execute<'type', NavigationWorkerResult>(resolveSessionId(exec), 'type', params, {
          signal: exec.signal,
          timeoutMs: 25_000,
          actionLog: { tool: 'webview_type', summary },
        })
      },
    },
    {
      name: 'webview_press',
      description: 'Press a named virtual key (Enter, Escape, Tab, ArrowDown, etc.) or shortcut chord.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          key: { type: 'string', description: 'Key name or single character.' },
          modifiers: {
            type: 'array',
            items: { type: 'string', enum: ['Shift', 'Control', 'Alt', 'Meta'] },
            description: 'Optional modifier keys.',
          },
        },
        required: ['key'],
      },
      output: {
        schema: NAV_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: formatNavSummary('Pressed key', value as NavigationWorkerResult) }],
      },
      timeoutMs: 20_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const key = requiredString(record, 'key')
        const modifiers = optionalModifiers(record)
        const params: PressParams = {
          key,
          ...(modifiers !== undefined ? { modifiers } : {}),
        }
        const summary = modifiers && modifiers.length > 0 ? `${modifiers.join('+')}+${key}` : key
        return supervisor.execute<'press', NavigationWorkerResult>(resolveSessionId(exec), 'press', params, {
          signal: exec.signal,
          timeoutMs: 15_000,
          actionLog: { tool: 'webview_press', summary },
        })
      },
    },
    {
      name: 'webview_scroll',
      description: 'Scroll the viewport by (dx, dy) pixels or scroll a CSS selector into view.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dx: { type: 'number', description: 'Horizontal pixel delta.' },
          dy: { type: 'number', description: 'Vertical pixel delta (positive scrolls down, default 400).' },
          selector: { type: 'string', description: 'CSS selector to scroll into view instead of wheel delta.' },
          block: { type: 'string', enum: ['start', 'center', 'end', 'nearest'], description: 'Vertical alignment for scrollTo.' },
          timeoutMs: { type: 'integer', description: 'Selector wait timeout in milliseconds.' },
        },
      },
      output: {
        schema: NAV_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: formatNavSummary('Scrolled', value as NavigationWorkerResult) }],
      },
      timeoutMs: 25_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const dx = optionalNumber(record, 'dx')
        const dy = optionalNumber(record, 'dy')
        const selector = optionalString(record, 'selector')
        const block = optionalString(record, 'block') as ScrollBlock | undefined
        const timeoutMs = optionalNumber(record, 'timeoutMs')
        const params: ScrollParams = {
          ...(dx !== undefined ? { dx } : {}),
          ...(dy !== undefined ? { dy } : {}),
          ...(selector !== undefined ? { selector } : {}),
          ...(block !== undefined ? { block } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        }
        const summary = selector ? `to ${truncateText(selector, 60)}` : `(${dx ?? 0}, ${dy ?? 400})`
        return supervisor.execute<'scroll', NavigationWorkerResult>(resolveSessionId(exec), 'scroll', params, {
          signal: exec.signal,
          timeoutMs: 20_000,
          actionLog: { tool: 'webview_scroll', summary },
        })
      },
    },
    {
      name: 'webview_resize',
      description: 'Resize the active Bun.WebView viewport in CSS pixels.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          width: { type: 'integer', description: 'Viewport width in CSS pixels (1-16384).' },
          height: { type: 'integer', description: 'Viewport height in CSS pixels (1-16384).' },
        },
        required: ['width', 'height'],
      },
      output: {
        schema: NAV_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: formatNavSummary('Resized', value as NavigationWorkerResult) }],
      },
      timeoutMs: 15_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const width = optionalNumber(record, 'width')
        const height = optionalNumber(record, 'height')
        if (width === undefined || height === undefined) {
          throw new Error('"width" and "height" are required integers')
        }
        const params: ResizeParams = { width, height }
        return supervisor.execute<'resize', NavigationWorkerResult>(resolveSessionId(exec), 'resize', params, {
          signal: exec.signal,
          timeoutMs: 12_000,
          actionLog: { tool: 'webview_resize', summary: `${Math.round(width)}x${Math.round(height)}` },
        })
      },
    },
    {
      name: 'webview_evaluate',
      description:
        'Evaluate a JavaScript expression in the page main frame and return its JSON-serializable result. Wrap multi-statement code in an IIFE.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          script: { type: 'string', description: 'JavaScript expression to evaluate in the page.' },
        },
        required: ['script'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            url: { type: 'string' },
            title: { type: 'string' },
            value: {},
          },
          required: ['url', 'title', 'value'],
        },
        render: (_args, rawValue) => {
          const out = rawValue as { value: unknown; url: string; title: string }
          const serialized = JSON.stringify(out.value, null, 2) ?? 'null'
          return [{ type: 'text', text: serialized }]
        },
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const script = requiredString(record, 'script')
        const params: EvaluateParams = { script }
        return supervisor.execute<'evaluate', { value: unknown; url: string; title: string }>(
          resolveSessionId(exec),
          'evaluate',
          params,
          {
            signal: exec.signal,
            timeoutMs: 25_000,
            actionLog: { tool: 'webview_evaluate', summary: truncateText(script.replace(/\s+/g, ' '), 72) },
          },
        )
      },
    },
    {
      name: 'webview_inspect',
      description:
        'Inspect current page URL, title, viewport/scroll metrics, horizontal overflow, text summary, and visible interactive elements with coordinates and selector hints.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          maxTextLength: { type: 'integer', description: 'Maximum characters of bodyText to include (default 2000).' },
          maxElements: { type: 'integer', description: 'Maximum interactive elements to list (default 40).' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            url: { type: 'string' },
            title: { type: 'string' },
            viewport: {
              type: 'object',
              additionalProperties: false,
              properties: {
                width: { type: 'number' },
                height: { type: 'number' },
                devicePixelRatio: { type: 'number' },
              },
              required: ['width', 'height', 'devicePixelRatio'],
            },
            scroll: {
              type: 'object',
              additionalProperties: false,
              properties: {
                width: { type: 'number' },
                height: { type: 'number' },
                x: { type: 'number' },
                y: { type: 'number' },
                hasHorizontalOverflow: { type: 'boolean' },
              },
              required: ['width', 'height', 'x', 'y', 'hasHorizontalOverflow'],
            },
            bodyText: { type: 'string' },
            elements: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  tag: { type: 'string' },
                  role: { type: 'string' },
                  text: { type: 'string' },
                  href: { type: 'string' },
                  selectorHint: { type: 'string' },
                  x: { type: 'number' },
                  y: { type: 'number' },
                  width: { type: 'number' },
                  height: { type: 'number' },
                },
                required: ['tag', 'text', 'selectorHint', 'x', 'y', 'width', 'height'],
              },
            },
          },
          required: ['url', 'title', 'viewport', 'scroll', 'bodyText', 'elements'],
        },
        render: (_args, rawValue) => {
          const info = rawValue as InspectResult
          const lines = [
            `URL: ${info.url}`,
            `Title: ${info.title || '(untitled)'}`,
            `Viewport: ${info.viewport.width}x${info.viewport.height} (dpr=${info.viewport.devicePixelRatio})`,
            `Scroll: ${info.scroll.width}x${info.scroll.height} at (${info.scroll.x}, ${info.scroll.y}), horizontalOverflow=${info.scroll.hasHorizontalOverflow}`,
            `Interactive elements (${info.elements.length}):`,
            ...info.elements.map(
              (el) =>
                `- <${el.tag}> "${el.text}" selector=${el.selectorHint} center=(${el.x},${el.y})${el.href ? ` href=${el.href}` : ''}`,
            ),
            `Text preview:\n${info.bodyText}`,
          ]
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      timeoutMs: 20_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const maxTextLength = optionalNumber(record, 'maxTextLength')
        const maxElements = optionalNumber(record, 'maxElements')
        const params: InspectParams = {
          ...(maxTextLength !== undefined ? { maxTextLength } : {}),
          ...(maxElements !== undefined ? { maxElements } : {}),
        }
        return supervisor.execute<'inspect', InspectResult>(resolveSessionId(exec), 'inspect', params, {
          signal: exec.signal,
          timeoutMs: 15_000,
          actionLog: { tool: 'webview_inspect', summary: 'inspect page layout & elements' },
        })
      },
    },
    {
      name: 'webview_screenshot',
      description:
        'Capture a viewport screenshot or Chrome CDP full-page screenshot. Optionally saves to outputPath and attaches the image to the tool result for vision-capable models.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fullPage: { type: 'boolean', description: 'Capture full scrollable page via Chrome CDP (default false).' },
          format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Image format (default png).' },
          quality: { type: 'integer', description: 'Compression quality 1-100 for jpeg/webp.' },
          outputPath: { type: 'string', description: 'Optional absolute file path to write the image bytes.' },
          attachToResult: {
            type: 'boolean',
            description: 'Attach the captured image to the tool result when host attachments are available (default true).',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            url: { type: 'string' },
            title: { type: 'string' },
            mimeType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'] },
            width: { type: 'integer' },
            height: { type: 'integer' },
            bytes: { type: 'integer' },
            fullPage: { type: 'boolean' },
            outputPath: { type: 'string' },
            attachment: IMAGE_ATTACHMENT_SCHEMA,
          },
          required: ['url', 'title', 'mimeType', 'width', 'height', 'bytes', 'fullPage'],
        },
        render: (_args, rawValue) => {
          const val = rawValue as {
            url: string
            title: string
            mimeType: string
            width: number
            height: number
            bytes: number
            fullPage: boolean
            outputPath?: string
            attachment?: HostImageAttachmentRef
          }
          const summary = [
            `Captured ${val.fullPage ? 'full-page' : 'viewport'} screenshot (${val.mimeType}, ${val.width}x${val.height}, ${val.bytes} bytes)`,
            `URL: ${val.url}`,
            ...(val.outputPath ? [`Saved to: ${val.outputPath}`] : []),
          ].join('\n')
          const blocks: HostContentBlock[] = [{ type: 'text', text: summary }]
          if (val.attachment) {
            blocks.push({ type: 'image', attachment: val.attachment })
          }
          return blocks
        },
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const record = asRecord(rawArgs)
        const fullPage = optionalBoolean(record, 'fullPage')
        const format = optionalString(record, 'format') as 'png' | 'jpeg' | 'webp' | undefined
        const quality = optionalNumber(record, 'quality')
        const outputPath = optionalString(record, 'outputPath')
        const attachToResult = optionalBoolean(record, 'attachToResult')

        const params: ScreenshotParams = {
          ...(fullPage !== undefined ? { fullPage } : {}),
          ...(format !== undefined ? { format } : {}),
          ...(quality !== undefined ? { quality } : {}),
        }

        const shot = await supervisor.execute<'screenshot', ScreenshotWorkerResult>(
          resolveSessionId(exec),
          'screenshot',
          params,
          {
            signal: exec.signal,
            timeoutMs: 25_000,
            actionLog: {
              tool: 'webview_screenshot',
              summary: fullPage ? `full-page (${format ?? 'png'})` : `viewport (${format ?? 'png'})`,
            },
          },
        )

        const bytes = new Uint8Array(Buffer.from(shot.base64, 'base64'))
        if (outputPath && outputPath.trim().length > 0) {
          await mkdir(dirname(outputPath), { recursive: true })
          await writeFile(outputPath, bytes)
        }

        let attachment: HostImageAttachmentRef | undefined
        const attachments = getAttachments?.()
        if (attachments && attachToResult !== false) {
          try {
            const ext = shot.mimeType === 'image/webp' ? 'webp' : shot.mimeType === 'image/jpeg' ? 'jpg' : 'png'
            attachment = await attachments.saveImage({
              data: bytes,
              mediaType: shot.mimeType,
              name: `webview-${shot.fullPage ? 'fullpage' : 'viewport'}.${ext}`,
            })
          } catch {
            // Gracefully degrade if host attachment store rejects oversized full-page captures.
          }
        }

        return {
          url: shot.url,
          title: shot.title,
          mimeType: shot.mimeType,
          width: shot.width,
          height: shot.height,
          bytes: bytes.byteLength,
          fullPage: shot.fullPage,
          ...(outputPath && outputPath.trim().length > 0 ? { outputPath } : {}),
          ...(attachment !== undefined ? { attachment } : {}),
        }
      },
    },
    {
      name: 'webview_close',
      description: 'Close the persistent Bun.WebView instance for this session and release browser resources.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            closed: { type: 'boolean' },
          },
          required: ['closed'],
        },
        render: (_args, rawValue) => {
          const { closed } = rawValue as { closed: boolean }
          return [{ type: 'text', text: closed ? 'Closed session WebView.' : 'No active WebView was open.' }]
        },
      },
      timeoutMs: 10_000,
      isConcurrencySafe: () => false,
      async execute(_rawArgs, exec) {
        const sessionId = resolveSessionId(exec)
        return supervisor.closeSession(sessionId)
      },
    },
  ]
}
