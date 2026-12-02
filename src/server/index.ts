import { PLUGIN_ID, type WebViewRuntimeConfig } from '../shared/protocol.js'
import { createWebViewHttpRoutes } from './http-routes.js'
import { WebViewSupervisor } from './supervisor.js'
import {
  createWebViewTools,
  type HostAgentLike,
  type HostAttachmentService,
  type HostToolDefinition,
} from './tools.js'

interface ConnectionScope {
  connection: {
    fetch: {
      register(route: {
        path: string
        methods: readonly ('GET' | 'POST')[]
        requestBody: 'buffered'
        fetch: (request: Request) => Promise<Response>
      }): () => Promise<void>
    }
  }
  effect(register: () => () => void | Promise<void>, label?: string): void
}

interface ToolsScope {
  tools: {
    register(tool: HostToolDefinition): () => void
  }
  get?(key: string): unknown
  effect(register: () => () => void | Promise<void>, label?: string): void
}

interface HostContext {
  inject(services: ['connection'], register: (scope: ConnectionScope) => void): void
  inject(services: ['tools'], register: (scope: ToolsScope) => void): void
  get?(key: string): unknown
  on?(event: 'agent/disposed', listener: (payload: { agent: HostAgentLike }) => void): () => void
  effect(register: () => () => void | Promise<void>, label?: string): void
}

export const name = PLUGIN_ID

export function apply(ctx: HostContext, config?: Partial<WebViewRuntimeConfig>): void {
  const supervisor = new WebViewSupervisor({ config })
  ctx.effect(() => () => supervisor.dispose(), `${PLUGIN_ID}: supervisor`)

  if (typeof ctx.on === 'function') {
    ctx.effect(
      () =>
        ctx.on!('agent/disposed', ({ agent }) => {
          void supervisor.closeSession(agent.id)
        }),
      `${PLUGIN_ID}: agent disposal`,
    )
  }

  ctx.inject(['tools'], (scope) => {
    const tools = createWebViewTools({
      supervisor,
      getAttachments: () => {
        const svc = scope.get?.('attachments') ?? ctx.get?.('attachments')
        if (typeof svc === 'object' && svc !== null && 'saveImage' in svc && typeof svc.saveImage === 'function') {
          return svc as HostAttachmentService
        }
        return undefined
      },
    })
    for (const tool of tools) {
      scope.effect(() => scope.tools.register(tool), `${PLUGIN_ID}: tool ${tool.name}`)
    }
  })

  ctx.inject(['connection'], (scope) => {
    const routes = createWebViewHttpRoutes(supervisor)
    for (const route of routes) {
      scope.effect(() => scope.connection.fetch.register(route), `${PLUGIN_ID}: route ${route.path}`)
    }
  })
}
