import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultProfileDraft } from '../shared/defaults'
import { ProfileStore } from './profile-store'
import { parseProxyLines } from './proxy-library'
import type { SecretCodec } from './secret-codec'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function makeStore(codec?: SecretCodec) {
  const path = await mkdtemp(join(tmpdir(), 'prism-proxy-library-'))
  directories.push(path)
  const store = new ProfileStore(path, codec)
  await store.initialize()
  return store
}

function proxyDraft(name: string, password: string, host = 'proxy.example.test') {
  return {
    ...defaultProfileDraft(),
    name,
    proxy: { protocol: 'http' as const, host, port: 8080, username: 'test-user', password }
  }
}

const successfulCheck = {
  ok: true, ip: '203.0.113.8', latencyMs: 20, checkedAt: '2026-12-09T01:00:00.000Z'
}

describe('Community proxy library', () => {
  it('opens legacy profiles and collects identical credentials without moving browser data', async () => {
    const old = await makeStore()
    const [a, b, c] = await old.createMany([
      proxyDraft('Legacy A', 'first-password'),
      proxyDraft('Legacy B', 'first-password'),
      proxyDraft('Legacy C', 'different-password')
    ])
    await old.setProxyCheck(a.id, successfulCheck)
    const browserData = join(old.profileDataPath(a.id), 'session-fixture')
    await writeFile(browserData, 'existing session')
    expect(JSON.parse(await readFile(old.profilesPath, 'utf8')).proxyLibrary).toBeUndefined()

    const upgraded = new ProfileStore(old.vaultPath)
    await upgraded.initialize()
    expect(upgraded.get(a.id).proxy).toEqual(a.proxy)
    const view = upgraded.listProxyLibrary()
    expect(view.entries).toHaveLength(0)
    expect(view.existing.map(item => item.profiles.length)).toEqual([2, 1])

    const refs = view.existing[0].profiles.map(({ id, updatedAt }) => ({ id, updatedAt }))
    const saved = await upgraded.collectExistingProxies(refs, false)
    expect(saved.profiles).toEqual([])
    expect(upgraded.get(a.id).proxyLibraryId).toBeUndefined()
    const linked = await upgraded.collectExistingProxies(refs, true)
    expect(linked.proxyIds).toEqual(saved.proxyIds)
    expect(upgraded.get(a.id).proxyCheck).toMatchObject(successfulCheck)
    expect(upgraded.get(c.id).proxyLibraryId).toBeUndefined()
    expect(upgraded.listProxyLibrary().entries[0]).toMatchObject({
      proxy: { password: '', passwordStored: true },
      profiles: [{ id: a.id }, { id: b.id }]
    })
    expect(await readFile(browserData, 'utf8')).toBe('existing session')
  })

  it('validates the entire reassignment, blocks active operations and persists the new binding', async () => {
    const store = await makeStore()
    const [first, second] = await store.createMany([
      proxyDraft('First', 'previous'),
      proxyDraft('Second', 'previous')
    ])
    await store.setProxyCheck(first.id, successfulCheck)
    await store.saveLibraryProxy({ name: 'Replacement', group: 'Test', proxy: proxyDraft('Unused', 'replacement', 'new.example.test').proxy })
    const [saved] = store.listProxyLibrary().entries
    const assignments = [first, second].map(profile => ({ profileId: profile.id, proxyId: saved.id }))
    await expect(store.bindLibraryProxies([assignments[0], { profileId: second.id, proxyId: 'missing' }])).rejects.toThrow('代理库')
    expect(store.get(first.id).proxyLibraryId).toBeUndefined()
    await store.withProfileDataOperation(second.id, async () => {
      await expect(store.bindLibraryProxies(assignments)).rejects.toThrow('环境正在执行')
    })
    expect(store.get(first.id).proxyLibraryId).toBeUndefined()
    await store.bindLibraryProxies(assignments)

    const reopened = new ProfileStore(store.vaultPath)
    await reopened.initialize()
    expect(reopened.get(first.id).proxy).toMatchObject({ host: 'new.example.test', password: 'replacement' })
    expect(reopened.get(first.id).proxyCheck).toBeUndefined()
    expect(reopened.get(second.id).proxyLibraryId).toBe(saved.id)
    await expect(reopened.removeLibraryProxy(saved.id)).rejects.toThrow('关联环境')
  })

  it('rolls back new library entries and binding when protected credential storage fails', async () => {
    const codec: SecretCodec = {
      encode: password => password,
      decode: password => password,
      encodeProtected: () => { throw new Error('credential storage test failure') }
    }
    const store = await makeStore(codec)
    const profile = await store.create(proxyDraft('Legacy', 'legacy-password'))
    const before = await readFile(store.profilesPath, 'utf8')

    await expect(store.collectExistingProxies([{ id: profile.id, updatedAt: profile.updatedAt }], true))
      .rejects.toThrow('credential storage test failure')
    expect(store.listProxyLibrary().entries).toEqual([])
    expect(store.get(profile.id)).toEqual(profile)
    expect(await readFile(store.profilesPath, 'utf8')).toBe(before)
  })

  it('keeps recoverable browser data if a recycle operation cannot commit its proxy metadata', async () => {
    let allowStorage = true
    const store = await makeStore({
      encode: password => password,
      decode: password => password,
      encodeProtected: password => {
        if (!allowStorage) throw new Error('credential storage test failure')
        return password
      }
    })
    const original = await store.create(proxyDraft('Saved proxy', 'original-password'), { mode: 'save' })
    const browserData = join(store.profileDataPath(original.id), 'session-fixture')
    await writeFile(browserData, 'existing session')

    allowStorage = false
    await expect(store.remove(original.id)).rejects.toThrow('credential storage test failure')
    expect(store.get(original.id).proxyLibraryId).toBe(original.proxyLibraryId)
    expect(await readFile(browserData, 'utf8')).toBe('existing session')

    allowStorage = true
    await store.remove(original.id)
    const [discarded] = await store.listTrash()
    allowStorage = false
    await expect(store.restore(discarded.trashId)).rejects.toThrow('credential storage test failure')
    expect(await store.listTrash()).toEqual([discarded])

    allowStorage = true
    await store.removeLibraryProxy(original.proxyLibraryId!)
    const restored = await store.restore(discarded.trashId)
    expect(restored.id).toBe(original.id)
    expect(restored.proxyLibraryId).toBeUndefined()
    expect(restored.proxy).toEqual(original.proxy)
    expect(await readFile(browserData, 'utf8')).toBe('existing session')
  })

  it('accepts IPv6 and percent-encoded credentials in pasted proxies', async () => {
    const proxy = 'socks5://test%40user:pw%3A%23@[2001:db8::1]:1080'
    expect(parseProxyLines(proxy)[0].proxy).toMatchObject({
      protocol: 'socks5', host: '2001:db8::1', port: 1080, username: 'test@user', password: 'pw:#'
    })
    const store = await makeStore()
    expect(await store.importLibraryProxies(`${proxy}\n${proxy}`, 'Test')).toEqual({ added: 1, duplicates: 1 })
    expect(store.listProxyLibrary().entries[0].proxy).toMatchObject({ password: '', passwordStored: true })
  })
})
