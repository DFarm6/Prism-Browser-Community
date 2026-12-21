import type { ProductAnnouncement } from './types'
import { localizedText } from './i18n'

/** The source envelope stays untouched so signature verification still covers
 * every published translation. Never machine-translate signed content at runtime. */
export function localizedAnnouncement(value: ProductAnnouncement | undefined): ProductAnnouncement | undefined {
  if (!value) return undefined
  const translated = localizedText(value.localizations)
  if (!translated) return value
  return {
    ...value, title: translated.title, body: translated.body,
    action: value.action ? { ...value.action, label: translated.actionLabel ?? value.action.label } : undefined
  }
}
