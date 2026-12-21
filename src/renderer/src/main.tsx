import React, { useEffect, useState, useSyncExternalStore } from 'react'
import ReactDOM from 'react-dom/client'
import { ConfigProvider, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import zhTW from 'antd/locale/zh_TW'
import en from 'antd/locale/en_US'
import ru from 'antd/locale/ru_RU'
import vi from 'antd/locale/vi_VN'
import th from 'antd/locale/th_TH'
import ptBR from 'antd/locale/pt_BR'
import fr from 'antd/locale/fr_FR'
import uk from 'antd/locale/uk_UA'
import es from 'antd/locale/es_ES'
import tr from 'antd/locale/tr_TR'
import ja from 'antd/locale/ja_JP'
import hi from 'antd/locale/hi_IN'
import { getLocale, resolveLocale, setLocale, subscribeLocale } from '../../shared/i18n'
import App from './App'
import './styles.css'
import './design-system.css'
import './environment-workspace.css'

export type ColorMode = 'light' | 'dark'

const COLOR_MODE_STORAGE_KEY = 'prism-browser-color-mode'

const noticeStatusColors = {
  colorSuccess: 'var(--accent)',
  colorInfo: 'var(--accent)',
  colorWarning: 'var(--notice-warning)',
  colorError: 'var(--notice-error)'
}

function initialColorMode(): ColorMode {
  const mode = window.localStorage.getItem(COLOR_MODE_STORAGE_KEY) === 'dark' ? 'dark' : 'light'
  document.documentElement.dataset.theme = mode
  document.documentElement.style.colorScheme = mode
  return mode
}

function PrismApplication() {
  const [colorMode, setColorMode] = useState<ColorMode>(initialColorMode)
  const locale = useSyncExternalStore(subscribeLocale, getLocale)
  useEffect(() => { document.documentElement.lang = locale }, [locale])

  useEffect(() => {
    document.documentElement.dataset.theme = colorMode
    document.documentElement.style.colorScheme = colorMode
    window.localStorage.setItem(COLOR_MODE_STORAGE_KEY, colorMode)
  }, [colorMode])

  const dark = colorMode === 'dark'
  return (
    <ConfigProvider
      locale={{ 'zh-CN': zhCN, 'zh-TW': zhTW, en, ru, vi, th, 'pt-BR': ptBR, fr, uk, es, tr, ja, hi }[locale]}
      theme={{
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: dark ? '#c8b5fa' : '#6244aa',
          colorText: dark ? '#f1edf8' : '#29233c',
          colorTextSecondary: dark ? '#bdb4ce' : '#69627c',
          colorBgBase: dark ? '#171421' : '#ffffff',
          colorBgLayout: dark ? '#171421' : '#f2f0f8',
          colorBgContainer: dark ? '#231e2f' : '#ffffff',
          colorBorder: dark ? '#514764' : '#ded7eb',
          colorBorderSecondary: dark ? '#3a314b' : '#e7e2f1',
          colorSuccess: dark ? '#79c5a5' : '#247854',
          colorInfo: dark ? '#c8b5fa' : '#6244aa',
          colorInfoBg: dark ? '#36294d' : '#f1ebfc',
          colorInfoBorder: dark ? '#514069' : '#d9caf4',
          borderRadius: 8,
          fontSize: 16,
          fontSizeSM: 14,
          fontFamily: "Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        },
        components: {
          Alert: {
            ...noticeStatusColors,
            colorSuccessBg: 'var(--soft)',
            colorInfoBg: 'var(--soft)',
            colorWarningBg: 'var(--soft)',
            colorErrorBg: 'var(--soft)',
            colorSuccessBorder: 'var(--accent-line)',
            colorInfoBorder: 'var(--accent-line)',
            colorWarningBorder: 'var(--accent-line)',
            colorErrorBorder: 'var(--accent-line)'
          },
          Message: { ...noticeStatusColors, contentBg: 'var(--soft)' },
          Button: {
            controlHeight: 36,
            colorPrimary: dark ? '#7757c2' : '#6244aa',
            colorPrimaryHover: dark ? '#8060c9' : '#51338e',
            colorPrimaryActive: dark ? '#6443ad' : '#452c79',
            primaryShadow: 'none'
          },
          Checkbox: { colorPrimary: dark ? '#9e81e8' : '#6244aa' },
          Input: { controlHeight: 36 },
          Select: { controlHeight: 36 },
          Table: {
            headerBg: dark ? '#292338' : '#f7f6fc',
            headerColor: dark ? '#bdb4ce' : '#69627c',
            rowHoverBg: dark ? '#302740' : '#f4f0fa',
            rowSelectedBg: dark ? '#392d50' : '#eee7fb',
            rowSelectedHoverBg: dark ? '#42335e' : '#e9dffa'
          }
        }
      }}
    >
      <App colorMode={colorMode} onColorModeChange={setColorMode} />
    </ConfigProvider>
  )
}

async function mount(): Promise<void> {
  const selected = await window.browserApi.uiLanguage.get().catch(() => navigator.language)
  setLocale(resolveLocale(selected))
  document.documentElement.lang = getLocale()
  ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PrismApplication />
  </React.StrictMode>
)
}
void mount()
