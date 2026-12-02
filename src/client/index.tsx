import type { ComponentType } from 'react'
import { PLUGIN_ID, TAB_KIND } from '../shared/protocol.js'
import { WebViewGuideIcon } from './icons.js'
import { MESSAGES, type Translate } from './messages.js'
import styles from './styles.css' with { type: 'text' }
import { WebViewPanel } from './WebViewPanel.js'
import { createTabTitleStore, WebViewTitle } from './WebViewTitle.js'

interface SidebarRightTabCommands {
  readonly refresh?: () => void
}

interface SidebarRightTabInfo {
  readonly tab: {
    readonly id: string
    readonly title: string
    readonly visible: boolean
    readonly signal: AbortSignal
    readonly actions: {
      bindCommands(commands: SidebarRightTabCommands): () => void
    }
  }
}

interface SidebarTabBodyProps {
  readonly sessionId: string
  readonly useTabInfo: () => SidebarRightTabInfo
}

interface SidebarTabTitleProps {
  readonly sessionId: string
  readonly useTabInfo: () => SidebarRightTabInfo
}

interface ClientContext {
  locale: {
    register(namespace: string, messages: typeof MESSAGES): () => void
    bind(namespace: string): Translate
  }
  sidebarRightTabs: {
    register(definition: {
      readonly id: string
      readonly kind: string
      readonly priority?: 'extension' | 'builtin' | 'fallback'
      readonly title: (address: string) => string
      readonly guide?: readonly {
        readonly id: string
        readonly order: number
        readonly title: () => string
        readonly description?: () => string
        readonly icon?: ComponentType<{ readonly className?: string; readonly size?: number }>
      }[]
    }): () => void
  }
  slots: {
    inject(name: 'sidebar.right.pane.tab' | 'sidebar.right.pane.tab.title', register: () => unknown): () => void
    register(
      entry: {
        readonly name: 'sidebar.right.pane.tab' | 'sidebar.right.pane.tab.title'
        readonly key: string
        readonly locale?: string
      },
      component: ComponentType<any>,
    ): unknown
  }
  effect(register: () => () => void, label?: string): void
}

export const name = PLUGIN_ID
export const inject = ['slots', 'locale', 'sidebarRightTabs']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(PLUGIN_ID, MESSAGES), `${PLUGIN_ID}: locale`)
  const t = ctx.locale.bind(PLUGIN_ID)
  const titleStore = createTabTitleStore()

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: PLUGIN_ID,
        kind: TAB_KIND,
        priority: 'extension',
        title: () => t('tabTitle'),
        guide: [
          {
            id: 'open',
            order: 35,
            title: () => t('guideTitle'),
            description: () => t('guideDescription'),
            icon: WebViewGuideIcon,
          },
        ],
      }),
    `${PLUGIN_ID}: sidebar tab type`,
  )

  function SidebarWebViewBody({ sessionId, useTabInfo }: SidebarTabBodyProps) {
    const { tab } = useTabInfo()
    return (
      <>
        <style>{styles}</style>
        <WebViewPanel
          sessionId={sessionId}
          visible={tab.visible}
          t={t}
          onBindRefresh={(refresh) => tab.actions.bindCommands({ refresh })}
          onStateChange={(nextState) => titleStore.set(sessionId, nextState)}
        />
      </>
    )
  }

  function SidebarWebViewTitle({ sessionId, useTabInfo }: SidebarTabTitleProps) {
    const { tab } = useTabInfo()
    return <WebViewTitle sessionId={sessionId} fallbackTitle={tab.title} titleStore={titleStore} />
  }

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: PLUGIN_ID,
            locale: PLUGIN_ID,
          },
          SidebarWebViewBody,
        ),
      ),
    `${PLUGIN_ID}: sidebar tab body`,
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab.title',
            key: PLUGIN_ID,
          },
          SidebarWebViewTitle,
        ),
      ),
    `${PLUGIN_ID}: sidebar tab title`,
  )
}
