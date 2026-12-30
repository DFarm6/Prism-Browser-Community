import { describe, expect, it } from 'vitest'
import { defaultFingerprint } from './defaults'
import { acceptLanguagesForLanguage, effectiveNetworkIdentity, hasCompleteProxyIdentity, localeForCountry, proxyNetworkIdentity, proxyLaunchError } from './network-identity'

describe('proxy-derived network identity', () => {
  it('maps common exit countries to realistic locale headers', () => {
    expect(localeForCountry('JP')).toEqual({ language: 'ja-JP', acceptLanguages: 'ja-JP,ja,en-US,en' })
    expect(localeForCountry('US')).toEqual({ language: 'en-US', acceptLanguages: 'en-US,en' })
  })

  it('covers all ISO alpha-2 regions and the additional GeoIP territories', () => {
    const iso = `
      AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI
      BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN
      CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK
      FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM
      HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN
      KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK
      ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP
      NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
      SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF
      TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI
      VN VU WF WS YE YT ZA ZM ZW
    `.trim().split(/\s+/)
    expect(new Set(iso).size).toBe(249)
    for (const region of [...iso, 'AC', 'CP', 'CQ', 'DG', 'EA', 'IC', 'TA', 'XK']) {
      const locale = localeForCountry(region.toLowerCase())!
      expect(new Intl.Locale(locale.language).region, region).toBe(region)
      expect(locale.acceptLanguages.split(',')[0]).toBe(locale.language)
    }
  })

  it('updates both language fields for an existing zh-TW profile without changing its manual values', () => {
    const fingerprint = { ...defaultFingerprint(1), language: 'zh-TW', acceptLanguages: 'zh-TW,zh,en-US,en', timezone: 'Asia/Taipei' }
    const check = { ok: true as const, latencyMs: 20, ip: '203.0.113.1', countryCode: ' ee ', timezone: 'Europe/Tallinn', latitude: 59.437, longitude: 24.754 }
    expect(effectiveNetworkIdentity(fingerprint, check)).toMatchObject({
      language: 'et-EE', acceptLanguages: 'et-EE,et,en-US,en', timezone: 'Europe/Tallinn', source: 'proxy'
    })
    expect(effectiveNetworkIdentity({ ...fingerprint, networkIdentityMode: 'manual' }, check)).toEqual({
      language: 'zh-TW', acceptLanguages: 'zh-TW,zh,en-US,en', timezone: 'Asia/Taipei', source: 'manual'
    })
    expect(localeForCountry('MY')).toEqual({ language: 'ms-MY', acceptLanguages: 'ms-MY,ms,en-US,en' })
    for (const invalid of [{ countryCode: 'ZZ' }, { countryCode: 'EU' }, { latitude: NaN }, { longitude: 195 }, { timezone: 'Bad/Zone' }]) {
      expect(proxyNetworkIdentity({ ...check, ...invalid }, { allowGeoConflict: true })).toBeUndefined()
    }
  })

  it('builds Accept-Language for any language in the same form as proxy exits', () => {
    expect(acceptLanguagesForLanguage('ja-JP')).toBe('ja-JP,ja,en-US,en')
    expect(acceptLanguagesForLanguage('zh-HK')).toBe('zh-HK,zh-TW,zh,en-US,en')
    expect(acceptLanguagesForLanguage('en-US')).toBe('en-US,en')
    expect(acceptLanguagesForLanguage('en-NZ')).toBe('en-NZ,en-US,en')
    expect(acceptLanguagesForLanguage('uk-UA')).toBe('uk-UA,uk,en-US,en')
    expect(acceptLanguagesForLanguage('hi-IN')).toBe('hi-IN,hi,en-US,en')
    expect(acceptLanguagesForLanguage('es')).toBe('es,en-US,en')
  })

  it('uses verified proxy geography as one atomic identity', () => {
    const fingerprint = defaultFingerprint(1)
    const identity = effectiveNetworkIdentity(fingerprint, {
      ok: true,
      latencyMs: 20,
      ip: '203.0.113.10',
      countryCode: 'JP',
      timezone: 'Asia/Tokyo',
      latitude: 35.6762,
      longitude: 139.6503
    })
    expect(identity).toMatchObject({
      source: 'proxy',
      language: 'ja-JP',
      acceptLanguages: 'ja-JP,ja,en-US,en',
      timezone: 'Asia/Tokyo',
      latitude: 35.6762,
      longitude: 139.6503
    })
  })

  it('keeps legacy manual identity unchanged', () => {
    const fingerprint = defaultFingerprint(1)
    fingerprint.networkIdentityMode = 'manual'
    expect(effectiveNetworkIdentity(fingerprint, { ok: true, latencyMs: 1, countryCode: 'US', timezone: 'America/New_York' })).toMatchObject({
      source: 'manual', language: 'zh-CN', timezone: 'Asia/Shanghai'
    })
  })

  it('never creates a partially proxy-derived identity from degraded lookup data', () => {
    const fingerprint = defaultFingerprint(1)
    const incomplete = { ok: true as const, latencyMs: 10, countryCode: 'US', timezone: 'America/New_York' }
    expect(hasCompleteProxyIdentity(incomplete)).toBe(false)
    expect(effectiveNetworkIdentity(fingerprint, incomplete)).toMatchObject({
      source: 'manual',
      language: 'zh-CN',
      timezone: 'Asia/Shanghai'
    })
  })

  it('rejects automatic identity when GeoIP providers disagree', () => {
    const fingerprint = defaultFingerprint(1)
    const conflict = {
      ok: true as const,
      latencyMs: 10,
      ip: '104.251.237.13',
      countryCode: 'JP',
      timezone: 'Asia/Tokyo',
      latitude: 35.68,
      longitude: 139.76,
      geoConfidence: 'conflict' as const
    }
    expect(hasCompleteProxyIdentity(conflict)).toBe(false)
    expect(effectiveNetworkIdentity(fingerprint, conflict).source).toBe('manual')
    expect(hasCompleteProxyIdentity(conflict, { allowGeoConflict: true })).toBe(true)
    expect(effectiveNetworkIdentity(fingerprint, conflict, { allowGeoConflict: true })).toMatchObject({
      source: 'proxy',
      language: 'ja-JP',
      timezone: 'Asia/Tokyo',
      latitude: 35.68,
      longitude: 139.76
    })
  })

  it('blocks authentication failures and changed exits under strict policy', () => {
    expect(proxyLaunchError({ ok: false, latencyMs: 1, failureKind: 'authentication' }, 'block')).toContain('认证失败')
    expect(proxyLaunchError({ ok: true, latencyMs: 1, ip: '2.2.2.2', previousIp: '1.1.1.1', exitChanged: true }, 'block')).toContain('出口已从')
    expect(proxyLaunchError({ ok: true, latencyMs: 1, exitChanged: true }, 'warn')).toBeUndefined()
  })
})
