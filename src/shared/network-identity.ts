import { languageForRegion } from './region-languages'
import type { FingerprintConfig, ProxyTestResult } from './types'

export const GEOIP_CONFLICT_CONFIRMATION_PREFIX = '[PRISM_GEOIP_CONFLICT_CONFIRMATION_REQUIRED]'

export interface NetworkIdentityOptions {
  allowGeoConflict?: boolean
}

export interface NetworkIdentity {
  language: string
  acceptLanguages: string
  timezone: string
  latitude?: number
  longitude?: number
  accuracyMeters?: number
  source: 'manual' | 'proxy'
}

export function localeForCountry(countryCode: string | undefined): { language: string; acceptLanguages: string } | undefined {
  const language = languageForRegion(countryCode)
  return language ? { language, acceptLanguages: acceptLanguagesForLanguage(language) } : undefined
}

/** Accept-Language for a language tag, in the same form used for proxy exits (e.g. "fr-FR,fr,en-US,en"). */
export function acceptLanguagesForLanguage(language: string): string {
  // Preserve the language order used by existing profiles.
  if (language === 'zh-HK') return 'zh-HK,zh-TW,zh,en-US,en'
  if (language === 'en-AU' || language === 'en-IN') return `${language},en`
  const base = language.split('-')[0]
  return [...new Set(base === 'en' ? [language, 'en-US', 'en'] : [language, base, 'en-US', 'en'])].join(',')
}

type CompleteProxyIdentity = ProxyTestResult & {
  ok: true
  ip: string
  countryCode: string
  timezone: string
  latitude: number
  longitude: number
}

export function hasCompleteProxyIdentity(
  check: ProxyTestResult | undefined,
  options: NetworkIdentityOptions = {}
): check is CompleteProxyIdentity {
  if (!check?.ok || (check.geoConfidence === 'conflict' && !options.allowGeoConflict)
    || !check.ip?.trim() || !languageForRegion(check.countryCode) || !check.timezone?.trim()
    || !Number.isFinite(check.latitude) || Math.abs(check.latitude!) > 90
    || !Number.isFinite(check.longitude) || Math.abs(check.longitude!) > 180) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: check.timezone })
    return true
  } catch {
    return false
  }
}

export function proxyIdentityError(check?: ProxyTestResult): string {
  if (check?.countryCode && !languageForRegion(check.countryCode)) {
    return '无法确定代理地区的语言，请重新检测或改用手动网络身份'
  }
  return '代理地理信息不完整，无法生成一致的时区、语言和地理位置；请重新检测或改用手动网络身份'
}

/** A partial result must never borrow individual fields from the host or saved profile. */
export function proxyNetworkIdentity(
  check?: ProxyTestResult,
  options: NetworkIdentityOptions = {}
): NetworkIdentity | undefined {
  if (!hasCompleteProxyIdentity(check, options)) return undefined
  const locale = localeForCountry(check.countryCode)
  if (!locale) return undefined
  return {
    ...locale,
    timezone: check.timezone,
    latitude: check.latitude,
    longitude: check.longitude,
    accuracyMeters: check.accuracyMeters,
    source: 'proxy'
  }
}

export function effectiveNetworkIdentity(
  fingerprint: FingerprintConfig,
  check?: ProxyTestResult,
  options: NetworkIdentityOptions = {}
): NetworkIdentity {
  if (fingerprint.networkIdentityMode === 'proxy') {
    const identity = proxyNetworkIdentity(check, options)
    if (identity) return identity
  }
  return {
    language: fingerprint.language,
    acceptLanguages: fingerprint.acceptLanguages,
    timezone: fingerprint.timezone,
    source: 'manual'
  }
}

export function geoConflictConfirmationMessage(errorText: string): string | undefined {
  const marker = errorText.indexOf(GEOIP_CONFLICT_CONFIRMATION_PREFIX)
  if (marker < 0) return undefined
  return errorText.slice(marker + GEOIP_CONFLICT_CONFIRMATION_PREFIX.length).replace(/^\s*[:：]?\s*/, '')
}

export function proxyLaunchError(check: ProxyTestResult, exitPolicy: FingerprintConfig['proxyExitPolicy']): string | undefined {
  if (!check.ok) {
    if (check.failureKind === 'authentication') return '代理认证失败，请检查用户名和密码'
    if (check.failureKind === 'timeout') return '代理连接超时，请检查线路或更换代理'
    return `代理启动前检测失败：${check.error ?? '无法连接代理出口'}`
  }
  if (check.exitChanged && exitPolicy === 'block') {
    return `代理出口已从 ${check.previousIp ?? '原地址'} 变为 ${check.ip ?? '新地址'}；请确认后再次检测再启动`
  }
  return undefined
}
