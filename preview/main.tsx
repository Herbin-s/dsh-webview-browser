import { PreviewAppearanceControls, type PreviewLanguage, type PreviewTheme } from '@xiehaibin18/dsh-plugin-dev/appearance'
import { useEffect, useState, type FormEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MESSAGES } from '../src/client/messages.js'
import { WebViewPanel } from '../src/client/WebViewPanel.js'
import '../src/client/styles.css'
import './preview.css'

const DEMO_SESSION_ID = 'preview-session'

function Preview() {
  const [language, setLanguage] = useState<PreviewLanguage>('zh')
  const [theme, setTheme] = useState<PreviewTheme>('light')
  const [visible, setVisible] = useState(true)
  const [urlInput, setUrlInput] = useState('https://example.com')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    document.documentElement.lang = language
    document.documentElement.style.colorScheme = theme
    document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark')
  }, [language, theme])

  async function runDemoAction(action: 'open' | 'scroll' | 'close') {
    setBusy(true)
    try {
      await fetch('/__preview/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: DEMO_SESSION_ID, action, url: urlInput }),
      })
    } finally {
      setBusy(false)
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void runDemoAction('open')
  }

  return (
    <main className="preview-page">
      <div className="preview-controls">
        <PreviewAppearanceControls
          language={language}
          theme={theme}
          onLanguageChange={setLanguage}
          onThemeChange={setTheme}
        />
        <label className="preview-toggle">
          <input
            type="checkbox"
            checked={visible}
            onChange={(event) => setVisible(event.currentTarget.checked)}
          />
          <span>{language === 'zh' ? '侧栏可见 (tab.visible)' : 'Sidebar visible (tab.visible)'}</span>
        </label>
      </div>

      <form className="preview-sim-bar" onSubmit={onSubmit}>
        <input
          type="url"
          value={urlInput}
          onChange={(event) => setUrlInput(event.currentTarget.value)}
          placeholder="https://example.com"
          disabled={busy}
        />
        <button type="submit" disabled={busy}>
          {language === 'zh' ? '模拟 Agent 打开' : 'Simulate Open'}
        </button>
        <button type="button" disabled={busy} onClick={() => void runDemoAction('scroll')}>
          {language === 'zh' ? '模拟滚动' : 'Scroll'}
        </button>
        <button type="button" disabled={busy} onClick={() => void runDemoAction('close')}>
          {language === 'zh' ? '关闭实例' : 'Close'}
        </button>
      </form>

      <div className="preview-sidebar-shell">
        <WebViewPanel sessionId={DEMO_SESSION_ID} visible={visible} t={(key) => MESSAGES[language][key]} />
      </div>
    </main>
  )
}

const container = document.getElementById('root')
if (!container) throw new Error('Missing preview root')

const hotState = import.meta.hot.data as { root?: Root }
const root = (hotState.root ??= createRoot(container))
root.render(<Preview />)
