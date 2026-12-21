import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnouncementManager } from './announcement-manager'
import { canonicalJson } from './license-crypto'

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

async function fixture(overrides: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'prism-announcement-'))
  roots.push(root)
  const keys = generateKeyPairSync('ed25519')
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const configPath = join(root, 'license-config.json')
  await writeFile(configPath, JSON.stringify({
    schemaVersion: 1,
    product: 'prism-pro',
    activationBaseUrl: 'https://updates.example.test/announcements/',
    licensePublicKey: publicKey
  }))
  const payload = {
    schemaVersion: 1,
    product: 'prism-browser-announcement',
    id: 'release-0.3.0',
    title: 'Prism Browser 0.3.0 已发布',
    body: '新版包含经过验收的指纹内核，请下载完整安装包。',
    severity: 'info',
    publishedAt: '2026-08-11T00:00:00.000Z',
    expiresAt: '2026-09-11T00:00:00.000Z',
    latestVersion: '0.3.0',
    platforms: ['all'],
    action: { label: '查看新版', url: 'https://updates.example.test/downloads/prism' },
    ...overrides
  }
  const announcement = {
    payload,
    signature: sign(null, Buffer.from(canonicalJson(payload)), keys.privateKey).toString('base64')
  }
  return { root, configPath, payload, announcement }
}

describe('signed product announcements', () => {
  it('shows an applicable signed release notice without downloading an installer', async () => {
    const { configPath, announcement } = await fixture()
    const manager = new AnnouncementManager(
      '.', '0.2.0-beta.1', undefined, configPath,
      async () => Response.json({ schemaVersion: 1, announcement }),
      'darwin', () => Date.parse('2026-08-12T00:00:00.000Z')
    )
    const status = await manager.check()
    expect(status).toMatchObject({ state: 'available', announcement: { id: 'release-0.3.0' } })
  })

  it('rejects tampering and reports when the installed version is current', async () => {
    const first = await fixture()
    first.announcement.payload.body = 'tampered'
    const invalid = new AnnouncementManager('.', '0.2.0-beta.1', undefined, first.configPath,
      async () => Response.json({ schemaVersion: 1, announcement: first.announcement }))
    expect((await invalid.check()).state).toBe('error')

    const second = await fixture()
    const current = new AnnouncementManager('.', '0.3.0', undefined, second.configPath,
      async () => Response.json({ schemaVersion: 1, announcement: second.announcement }),
      'darwin', () => Date.parse('2026-08-12T00:00:00.000Z'))
    expect(await current.check()).toMatchObject({ state: 'current', message: '当前已是最新版本' })
  })

  it('verifies every localized field and rejects translation tampering', async () => {
    const item = await fixture({ localizations: { en: { title: 'New version', body: 'Release notes', actionLabel: 'Download' } } })
    const manager = new AnnouncementManager('.', '0.2.0', undefined, item.configPath,
      async () => Response.json({ schemaVersion: 1, announcement: item.announcement }),
      'darwin', () => Date.parse('2026-08-12T00:00:00.000Z'))
    expect((await manager.check()).announcement?.localizations?.en.title).toBe('New version')
    Object.assign(item.announcement.payload, { localizations: { en: { title: 'Tampered', body: 'Release notes' } } })
    expect((await manager.check()).state).toBe('error')
  })

  it('rejects unsupported or incomplete localized announcement fields', async () => {
    for (const localizations of [{ xx: { title: 'Title', body: 'Text' } }, { en: { title: 'Title' } }]) {
      const item = await fixture({ localizations })
      const manager = new AnnouncementManager('.', '0.2.0', undefined, item.configPath,
        async () => Response.json({ schemaVersion: 1, announcement: item.announcement }),
        'darwin', () => Date.parse('2026-08-12T00:00:00.000Z'))
      expect((await manager.check()).state).toBe('error')
    }
  })

  it('orders prerelease versions correctly', async () => {
    const item = await fixture({ latestVersion: '0.2.0' })
    const beta = new AnnouncementManager('.', '0.2.0-beta.1', undefined, item.configPath,
      async () => Response.json({ schemaVersion: 1, announcement: item.announcement }),
      'darwin', () => Date.parse('2026-08-12T00:00:00.000Z'))
    expect((await beta.check()).state).toBe('available')
  })
})
