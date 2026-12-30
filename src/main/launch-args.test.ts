import { describe, expect, it } from 'vitest'
import { defaultProfileDraft } from '../shared/defaults'
import type { BrowserProfile } from '../shared/types'
import { buildLaunchArgs } from './launch-args'

function profile(): BrowserProfile {
  return {
    ...defaultProfileDraft(),
    id: 'profile-1',
    serialNumber: 146,
    createdAt: '2026-08-02T00:00:00.000Z',
    updatedAt: '2026-08-02T00:00:00.000Z',
    favorite: false,
    status: 'closed'
  }
}

describe('buildLaunchArgs', () => {
  it('blocks unknown auto locales, keeps manual settings, and ignores stale proxy checks on direct connections', () => {
    const input = profile()
    input.proxy = { protocol: 'http', host: '127.0.0.1', port: 9000, username: '', password: '' }
    const options = {
      userDataDir: '/vault/profile-1', proxyUrl: 'http://127.0.0.1:9000',
      proxyIdentity: { ok: true, ip: '203.0.113.1', latencyMs: 5, checkedAt: '2026-10-01T00:00:00Z', countryCode: 'ZZ',
        timezone: 'Europe/Tallinn', latitude: 59.437, longitude: 24.754 }
    }
    expect(() => buildLaunchArgs(input, options)).toThrow('无法确定代理地区的语言')
    input.fingerprint.networkIdentityMode = 'manual'
    expect(buildLaunchArgs(input, options)).toContain(`--lang=${input.fingerprint.language}`)
    input.fingerprint.networkIdentityMode = 'proxy'
    options.proxyIdentity.countryCode = 'EE'
    expect(buildLaunchArgs(input, options)).toContain('--accept-lang=et-EE,et,en-US,en')
    input.proxy = { protocol: 'direct', host: '', username: '', password: '' }
    const args = buildLaunchArgs(input, { ...options, proxyUrl: undefined })
    expect(args).toContain(`--lang=${input.fingerprint.language}`)
  })
})
