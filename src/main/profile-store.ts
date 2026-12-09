import { suffixedProfileName } from '../shared/profile-name'
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BrowserProfile, DeletedProfileSummary, ProfileBatchClassification, ProfileDraft, ProfileStoreHealth, ProfileProxySelection, ProxyCheckSummary, ProxyConfig, ProxyLibraryEntry, ProxyLibraryInput, ProxyLibraryProfile, ProxyLibraryView, ProxyTestResult, WebRtcPolicy } from '../shared/types'
import { defaultProfileWindow, seedFromId } from '../shared/defaults'
import { refreshSeededGpuIdentity } from '../shared/hardware-profiles'
import { validateProfileDraft } from '../shared/validation'
import { identitySecretCodec, type SecretCodec } from './secret-codec'
import { privateProxyConfig, sameProxyIdentity } from './profile-secrets'
import { safePathSize } from './profile-data'
import { libraryInput, parseProxyLines, proxyLabel, sameProxy, type SavedProxy } from './proxy-library'

interface StoreFile {
  schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11
  nextSerialNumber?: number
  profiles: BrowserProfile[]
  proxyLibrary?: {
    entries: SavedProxy[]
    bindings: [profileId: string, proxyId: string][]
  }
}

interface LoadedStore {
  proxyLibrary: Map<string, SavedProxy>
  profiles: BrowserProfile[]
  nextSerialNumber: number
}

interface DeletedProfileRecord {
  schemaVersion: 1
  deletedAt: string
  profile: BrowserProfile
}

interface ProfileOwnerMarker {
  schemaVersion: 1
  profileId: string
}

const PROFILE_OWNER_FILE = 'profile-owner.json'
const MAX_PROFILE_SERIAL = 999_999_999

function validProfileSerial(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= MAX_PROFILE_SERIAL
}

function safeWebRtcPolicy(value: unknown): WebRtcPolicy {
  return value === 'proxy_only' || value === 'public_only' || value === 'default' ? value : 'proxy_only'
}

function safeProxyCheck(value: unknown): ProxyCheckSummary | undefined {
  if (!value || typeof value !== 'object') return undefined
  const check = value as Partial<ProxyCheckSummary>
  if (typeof check.ok !== 'boolean' || typeof check.latencyMs !== 'number' || typeof check.checkedAt !== 'string') return undefined
  if (Number.isNaN(Date.parse(check.checkedAt))) return undefined
  const risk = check.networkRisk === 'tor' || check.networkRisk === 'vpn' || check.networkRisk === 'proxy' || check.networkRisk === 'hosting'
    ? check.networkRisk
    : undefined
  return {
    ok: check.ok,
    ip: typeof check.ip === 'string' ? check.ip : undefined,
    latencyMs: Math.max(0, Math.round(check.latencyMs)),
    error: typeof check.error === 'string' ? check.error.slice(0, 500) : undefined,
    warning: typeof check.warning === 'string' ? check.warning.slice(0, 500) : undefined,
    degraded: check.degraded === true,
    country: typeof check.country === 'string' ? check.country : undefined,
    countryCode: typeof check.countryCode === 'string' ? check.countryCode : undefined,
    latitude: typeof check.latitude === 'number' && check.latitude >= -90 && check.latitude <= 90 ? check.latitude : undefined,
    longitude: typeof check.longitude === 'number' && check.longitude >= -180 && check.longitude <= 180 ? check.longitude : undefined,
    accuracyMeters: typeof check.accuracyMeters === 'number' && check.accuracyMeters > 0 ? check.accuracyMeters : undefined,
    ipVersion: check.ipVersion === 4 || check.ipVersion === 6 ? check.ipVersion : undefined,
    region: typeof check.region === 'string' ? check.region : undefined,
    city: typeof check.city === 'string' ? check.city : undefined,
    timezone: typeof check.timezone === 'string' ? check.timezone : undefined,
    asn: typeof check.asn === 'number' ? check.asn : undefined,
    organization: typeof check.organization === 'string' ? check.organization : undefined,
    isp: typeof check.isp === 'string' ? check.isp : undefined,
    networkRisk: risk,
    geoConfidence: check.geoConfidence === 'consensus' || check.geoConfidence === 'single-source' || check.geoConfidence === 'conflict'
      ? check.geoConfidence
      : undefined,
    geoSources: Array.isArray(check.geoSources)
      ? check.geoSources.filter((source): source is string => typeof source === 'string').slice(0, 5)
      : undefined,
    geoConflict: typeof check.geoConflict === 'string' ? check.geoConflict.slice(0, 500) : undefined,
    failureKind: ['authentication', 'timeout', 'connection', 'unknown'].includes(check.failureKind ?? '') ? check.failureKind : undefined,
    retried: check.retried === true,
    exitChanged: check.exitChanged === true,
    previousIp: typeof check.previousIp === 'string' ? check.previousIp : undefined,
    checkedAt: check.checkedAt
  }
}

export class ProfileStore {
  readonly vaultPath: string
  readonly profilesPath: string
  readonly backupPath: string
  readonly previousBackupPath: string
  private profiles = new Map<string, BrowserProfile>()
  private nextSerialNumber = 1
  private proxyLibrary = new Map<string, SavedProxy>()
  private mutations: Promise<unknown> = Promise.resolve()
  private readonly dataOperations = new Set<string>()
  private writeQueue: Promise<void> = Promise.resolve()
  private health: ProfileStoreHealth = { recoveredFromBackup: false, backupHealthy: true }
  private preservePreviousBackupOnce = false

  constructor(vaultPath: string, private readonly secrets: SecretCodec = identitySecretCodec) {
    this.vaultPath = vaultPath
    this.profilesPath = join(vaultPath, 'profiles.json')
    this.backupPath = join(vaultPath, 'profiles.json.backup')
    this.previousBackupPath = join(vaultPath, 'profiles.json.backup.previous')
  }

  async initialize(): Promise<void> {
    await mkdir(this.vaultPath, { recursive: true })
    let loaded: LoadedStore | undefined
    let primaryError: unknown
    try {
      loaded = await this.readStore(this.profilesPath)
    } catch (error) {
      primaryError = error
    }

    if (!loaded) {
      const recoveryErrors: unknown[] = []
      let recoveredPath: string | undefined
      for (const candidate of [this.backupPath, this.previousBackupPath]) {
        try {
          loaded = await this.readStore(candidate)
          recoveredPath = candidate
          break
        } catch (error) {
          recoveryErrors.push(error)
        }
      }
      const firstRun = (primaryError as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
        && recoveryErrors.length === 2
        && recoveryErrors.every((error) => (error as NodeJS.ErrnoException).code === 'ENOENT')
      if (!loaded && !firstRun) {
        throw new Error(`环境元数据及备份均无法读取：${primaryError instanceof Error ? primaryError.message : String(primaryError)}`)
      }
      if (loaded && recoveredPath) {
        this.preservePreviousBackupOnce = true
        let corruptFilePath: string | undefined
        if ((primaryError as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
          corruptFilePath = join(this.vaultPath, `profiles.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
          await rename(this.profilesPath, corruptFilePath)
        }
        this.health = {
          recoveredFromBackup: true,
          recoveryMessage: `主环境配置不可用，已从${recoveredPath === this.backupPath ? '最近备份' : '上一份备份'}恢复`,
          corruptFilePath,
          backupHealthy: true
        }
      }
    }

    this.profiles.clear()
    this.proxyLibrary = loaded?.proxyLibrary ?? new Map()
    this.nextSerialNumber = loaded?.nextSerialNumber ?? 1
    for (const profile of loaded?.profiles ?? []) {
      this.profiles.set(profile.id, profile)
      await this.ensureProfileDirectories(profile.id)
    }
    await this.persist()
  }

  storageHealth(): ProfileStoreHealth {
    return { ...this.health }
  }

  private async readStore(path: string): Promise<LoadedStore> {
    const raw = await readFile(path, 'utf8')
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      throw new Error('环境元数据不是有效 JSON')
    }
    if (!value || typeof value !== 'object') throw new Error('环境元数据结构无效')
    const data = value as Partial<StoreFile>
    if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].includes(Number(data.schemaVersion)) || !Array.isArray(data.profiles)) {
      throw new Error('环境元数据版本或列表结构无效')
    }
    const result: BrowserProfile[] = []
    const ids = new Set<string>()
    for (const value of data.profiles) {
      const stored = value as Partial<BrowserProfile>
      if (typeof stored.id !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(stored.id) || ids.has(stored.id)) {
        throw new Error('环境元数据包含无效或重复 ID')
      }
      if (!stored.proxy || !stored.fingerprint || !Array.isArray(stored.startUrls)) {
        throw new Error(`环境 ${stored.id} 的配置不完整`)
      }
      if (typeof stored.proxy.password !== 'string' || typeof stored.createdAt !== 'string' || typeof stored.updatedAt !== 'string') {
        throw new Error(`环境 ${stored.id} 的持久化字段无效`)
      }
      const draft = validateProfileDraft({
        name: stored.name as string,
        note: stored.note as string,
        group: typeof stored.group === 'string' ? stored.group : '',
        tags: Array.isArray(stored.tags) ? stored.tags.filter((tag) => typeof tag === 'string') : [],
        extensionIds: Array.isArray(stored.extensionIds) ? stored.extensionIds.filter((id) => typeof id === 'string') : [],
        color: stored.color as string,
        startUrls: stored.startUrls,
        kernelVersion: typeof stored.kernelVersion === 'string' ? stored.kernelVersion : '',
        window: stored.window ?? defaultProfileWindow(),
        proxy: { ...stored.proxy, password: this.secrets.decode(stored.proxy.password) },
        fingerprint: {
          ...stored.fingerprint,
          hardwareProfileId: stored.fingerprint.hardwareProfileId ?? 'legacy-custom',
          webrtcPolicy: safeWebRtcPolicy(stored.fingerprint.webrtcPolicy),
          networkIdentityMode: stored.fingerprint.networkIdentityMode ?? 'manual',
          proxyExitPolicy: stored.fingerprint.proxyExitPolicy ?? 'warn',
          disabledSpoofing: Array.isArray(stored.fingerprint.disabledSpoofing) ? stored.fingerprint.disabledSpoofing : []
        }
      })
      ids.add(stored.id)
      result.push({
        ...stored,
        ...draft,
        proxy: privateProxyConfig(draft.proxy),
        proxyLibraryId: undefined,
        id: stored.id,
        serialNumber: validProfileSerial(stored.serialNumber) ? stored.serialNumber : 0,
        createdAt: stored.createdAt,
        updatedAt: stored.updatedAt,
        lastOpenedAt: typeof stored.lastOpenedAt === 'string' ? stored.lastOpenedAt : undefined,
        proxyCheck: safeProxyCheck(stored.proxyCheck),
        favorite: stored.favorite === true,
        status: 'closed',
        lastError: undefined
      })
    }
    const usedSerials = new Set<number>()
    const ordered = [...result].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    for (const profile of ordered) {
      if (validProfileSerial(profile.serialNumber) && !usedSerials.has(profile.serialNumber)) {
        usedSerials.add(profile.serialNumber)
      } else {
        profile.serialNumber = 0
      }
    }
    let migrationSerial = 1
    for (const profile of ordered) {
      if (validProfileSerial(profile.serialNumber)) continue
      while (usedSerials.has(migrationSerial)) migrationSerial += 1
      if (migrationSerial > MAX_PROFILE_SERIAL) throw new Error('环境编号空间已用尽')
      profile.serialNumber = migrationSerial
      usedSerials.add(migrationSerial)
    }
    let highestSerial = 0
    for (const serial of usedSerials) highestSerial = Math.max(highestSerial, serial)
    const storedNext = validProfileSerial(data.nextSerialNumber) ? data.nextSerialNumber : 1
    const nextSerialNumber = Math.max(storedNext, highestSerial + 1)
    if (nextSerialNumber > MAX_PROFILE_SERIAL) throw new Error('环境编号空间已用尽')
    const proxyLibrary = new Map<string, SavedProxy>()
    if (data.proxyLibrary !== undefined) {
      const { entries, bindings } = data.proxyLibrary
      if (!Array.isArray(entries) || !Array.isArray(bindings)) throw new Error('代理库结构无效')
      for (const entry of entries) {
        if (!entry || typeof entry.id !== 'string' || !/^[a-f\d-]{36}$/i.test(entry.id) || proxyLibrary.has(entry.id)) {
          throw new Error('代理库包含无效或重复 ID')
        }
        const input = libraryInput({
          ...entry,
          proxy: { ...entry.proxy, password: this.secrets.decode(entry.proxy.password), passwordStored: false }
        })
        proxyLibrary.set(entry.id, { id: entry.id, ...input, check: safeProxyCheck(entry.check) })
      }
      const profilesById = new Map(result.map(profile => [profile.id, profile]))
      for (const binding of bindings) {
        if (!Array.isArray(binding) || binding.length !== 2) throw new Error('代理绑定无效')
        const [profileId, proxyId] = binding
        const profile = profilesById.get(profileId)
        const entry = proxyLibrary.get(proxyId)
        if (!profile || !entry || profile.proxyLibraryId || !sameProxy(profile.proxy, entry.proxy)) {
          throw new Error('环境与代理库的绑定不完整，请恢复备份')
        }
        profile.proxyLibraryId = proxyId
      }
    }
    return { profiles: result, nextSerialNumber, proxyLibrary }
  }

  list(): BrowserProfile[] {
    return [...this.profiles.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  get(id: string): BrowserProfile {
    const profile = this.profiles.get(id)
    if (!profile) throw new Error('浏览器环境不存在')
    return profile
  }

  /** Reserve synchronously, including while an operation waits for a launch slot. */
  async withProfileDataOperation<T>(id: string, action: () => Promise<T>): Promise<T> {
    return this.withProfileDataOperations([id], action)
  }

  async withProfileDataOperations<T>(ids: string[], action: () => Promise<T>): Promise<T> {
    for (const id of ids) {
      this.get(id)
      if (this.dataOperations.has(id)) throw new Error('该环境正在执行启动、配置或数据操作，请稍后重试')
    }
    for (const id of ids) this.dataOperations.add(id)
    try {
      await this.mutations
      return await action()
    } finally {
      for (const id of ids) this.dataOperations.delete(id)
    }
  }

  private mutate<T>(action: () => Promise<T>, rollback = true): Promise<T> {
    const operation = this.mutations.then(async () => {
      const previous = new Map(this.profiles)
      const previousLibrary = new Map(this.proxyLibrary)
      const previousSerial = this.nextSerialNumber
      try { return await action() }
      catch (error) {
        if (rollback) {
          this.profiles = previous
          this.proxyLibrary = previousLibrary
          this.nextSerialNumber = previousSerial
        }
        throw error
      }
    })
    this.mutations = operation.catch(() => undefined)
    return operation
  }

  async create(input: ProfileDraft, selection?: ProfileProxySelection): Promise<BrowserProfile> {
    return (await this.createDrafts([input], selection))[0]
  }

  async createMany(inputs: ProfileDraft[]): Promise<BrowserProfile[]> {
    return this.createDrafts(inputs)
  }

  private async createDrafts(inputs: ProfileDraft[], selection?: ProfileProxySelection): Promise<BrowserProfile[]> {
    return this.mutate(async () => {
      if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('没有可创建的浏览器环境')
      if (inputs.length > 500) throw new Error('单次最多创建 500 个浏览器环境')
      const drafts = inputs.map(validateProfileDraft)
      if (this.nextSerialNumber + drafts.length - 1 > MAX_PROFILE_SERIAL) throw new Error('环境编号空间已用尽')
      const firstSerialNumber = this.nextSerialNumber
      this.nextSerialNumber += drafts.length
      const now = new Date().toISOString()
      const created = drafts.map((draft, index) => {
        const id = randomUUID()
        return {
          ...draft,
          id,
          serialNumber: firstSerialNumber + index,
          ...this.resolveProfileProxy(draft.proxy, selection),
          fingerprint: {
            ...draft.fingerprint,
            seed: Number.isInteger(draft.fingerprint.seed) ? draft.fingerprint.seed : seedFromId(id)
          },
          createdAt: now,
          updatedAt: now,
          favorite: false,
          status: 'closed' as const
        }
      })

      try {
        await Promise.all(created.map((profile) => this.ensureProfileDirectories(profile.id)))
        for (const profile of created) this.profiles.set(profile.id, profile)
        await this.persist()
        return created
      } catch (error) {
        for (const profile of created) this.profiles.delete(profile.id)
        await Promise.allSettled(created.map((profile) => rm(join(this.vaultPath, 'profiles', profile.id), { recursive: true, force: true })))
        throw error
      }
    })
  }

  async update(id: string, input: ProfileDraft, selection?: ProfileProxySelection): Promise<BrowserProfile> {
    return this.withProfileDataOperation(id, () => this.mutate(async () => {
      const current = this.get(id)
      if (current.status !== 'closed' && current.status !== 'error') {
        throw new Error('请先关闭浏览器环境再修改配置')
      }
      const draft = validateProfileDraft(input)
      const profile: BrowserProfile = {
        ...current,
        ...draft,
        ...this.resolveProfileProxy(draft.proxy, selection, current),
        id,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
        status: current.status
      }
      if (!sameProxy(profile.proxy, current.proxy)) {
        delete profile.proxyCheck
      }
      this.profiles.set(id, profile)
      await this.persist()
      return profile
    }))
  }

  async duplicate(id: string): Promise<BrowserProfile> {
    const source = this.get(id)
    const seed = seedFromId(randomUUID())
    return this.create({
      name: suffixedProfileName('{0} 副本', source.name),
      note: source.note,
      group: source.group,
      tags: [...source.tags],
      extensionIds: [...source.extensionIds],
      color: source.color,
      startUrls: [...source.startUrls],
      kernelVersion: source.kernelVersion,
      window: { ...source.window },
      proxy: { ...source.proxy },
      fingerprint: refreshSeededGpuIdentity({ ...source.fingerprint, seed })
    }, source.proxyLibraryId ? { mode: 'library', id: source.proxyLibraryId } : undefined)
  }

  async classifyMany(idsInput: string[], patch: ProfileBatchClassification): Promise<BrowserProfile[]> {
    return this.mutate(async () => {
      if (!Array.isArray(idsInput) || !patch || typeof patch !== 'object') throw new Error('批量修改参数无效')
      const ids = [...new Set(idsInput)]
      if (!ids.length) throw new Error('没有选择浏览器环境')
      if (ids.length > 500) throw new Error('单次最多修改 500 个浏览器环境')
      if (patch.group === undefined && !patch.addTags?.length) throw new Error('请填写分组或要追加的标签')
      if (patch.group !== undefined && typeof patch.group !== 'string') throw new Error('环境分组格式无效')
      if (patch.addTags !== undefined && (!Array.isArray(patch.addTags) || !patch.addTags.every((tag) => typeof tag === 'string'))) {
        throw new Error('环境标签格式无效')
      }
      const now = new Date().toISOString()
      const nextProfiles = ids.map((id) => {
        const current = this.get(id)
        const validated = validateProfileDraft({
          name: current.name,
          note: current.note,
          group: patch.group === undefined ? current.group : patch.group,
          tags: [...current.tags, ...(patch.addTags ?? [])],
          extensionIds: current.extensionIds,
          color: current.color,
          startUrls: current.startUrls,
          kernelVersion: current.kernelVersion,
          window: current.window,
          proxy: current.proxy,
          fingerprint: current.fingerprint
        })
        return { ...current, ...validated, proxy: current.proxy, updatedAt: now }
      })
      for (const profile of nextProfiles) this.profiles.set(profile.id, profile)
      await this.persist()
      return nextProfiles
    })
  }

  private resolveProfileProxy(
    draft: ProxyConfig, selection?: ProfileProxySelection, current?: BrowserProfile
  ): Pick<BrowserProfile, 'proxy' | 'proxyLibraryId'> {
    if (selection?.mode === 'library') {
      const entry = this.savedProxy(selection.id)
      return { proxy: { ...entry.proxy }, proxyLibraryId: entry.id }
    }
    if (selection && selection.mode !== 'manual' && selection.mode !== 'save') throw new Error('代理选择无效')
    const keepPassword = current && draft.protocol !== 'direct'
      && !draft.password && draft.passwordStored && sameProxyIdentity(draft, current.proxy)
    const proxy = privateProxyConfig({ ...draft, password: keepPassword ? current.proxy.password : draft.password })
    if (selection?.mode === 'save') {
      const entry = this.recordProxy(libraryInput({ name: '', group: '', proxy }))
      return { proxy, proxyLibraryId: entry.id }
    }
    const proxyLibraryId = !selection && current && sameProxy(proxy, current.proxy) ? current.proxyLibraryId : undefined
    return { proxy, proxyLibraryId }
  }

  private savedProxy(id: string): SavedProxy {
    const entry = this.proxyLibrary.get(id)
    if (!entry) throw new Error('代理库中的代理已不存在')
    return entry
  }

  private recordProxy(input: Pick<SavedProxy, 'name' | 'group' | 'proxy'>): SavedProxy {
    const match = [...this.proxyLibrary.values()].find(entry => sameProxy(entry.proxy, input.proxy))
    if (match) return match
    const names = new Set([...this.proxyLibrary.values()].map(entry => entry.name))
    let name = input.name
    for (let suffix = 2; names.has(name); suffix++) {
      const ending = ` (${suffix})`
      name = input.name.slice(0, 160 - ending.length) + ending
    }
    const entry = { id: randomUUID(), ...input, name }
    this.proxyLibrary.set(entry.id, entry)
    return entry
  }

  private linkedProfiles(proxyId: string): BrowserProfile[] {
    return [...this.profiles.values()].filter(profile => profile.proxyLibraryId === proxyId)
  }

  private proxyProfileView(profile: BrowserProfile): ProxyLibraryProfile {
    const { id, name, serialNumber, status, updatedAt } = profile
    return { id, name, serialNumber, status, updatedAt }
  }

  listProxyLibrary(): ProxyLibraryView {
    const candidates: { proxy: ProxyConfig; view: ProxyLibraryView['existing'][number] }[] = []
    const linked = new Map<string, ProxyLibraryProfile[]>()
    for (const profile of [...this.profiles.values()].sort((a, b) => a.serialNumber - b.serialNumber)) {
      const view = this.proxyProfileView(profile)
      if (profile.proxyLibraryId) {
        const profiles = linked.get(profile.proxyLibraryId) ?? []
        profiles.push(view)
        linked.set(profile.proxyLibraryId, profiles)
      } else if (profile.proxy.protocol !== 'direct') {
        const match = candidates.find(item => sameProxy(item.proxy, profile.proxy))
        if (match) match.view.profiles.push(view)
        else candidates.push({
          proxy: profile.proxy,
          view: {
            id: profile.id,
            label: proxyLabel(profile.proxy),
            alreadySaved: [...this.proxyLibrary.values()].some(entry => sameProxy(entry.proxy, profile.proxy)),
            profiles: [view]
          }
        })
      }
    }
    const entries: ProxyLibraryEntry[] = [...this.proxyLibrary.values()].map(entry => ({
      ...entry,
      proxy: { ...entry.proxy, password: '', passwordStored: Boolean(entry.proxy.password) },
      profiles: linked.get(entry.id) ?? []
    }))
    return { entries, existing: candidates.map(item => item.view) }
  }

  async saveLibraryProxy(input: ProxyLibraryInput, id?: string): Promise<BrowserProfile[]> {
    if (id === undefined) {
      return this.mutate(async () => {
        this.recordProxy(libraryInput(input))
        await this.persist()
        return []
      })
    }
    const reserved = this.linkedProfiles(id).map(profile => profile.id)
    return this.withProfileDataOperations(reserved, () => this.mutate(async () => {
      const previous = this.savedProxy(id)
      const next = libraryInput(input, previous)
      const linked = this.linkedProfiles(id)
      if (linked.some(profile => !reserved.includes(profile.id))) throw new Error('关联环境已变化，请刷新后重试')
      const changed = !sameProxy(previous.proxy, next.proxy)
      if (changed && [...this.proxyLibrary.values()].some(entry => entry.id !== id && sameProxy(entry.proxy, next.proxy))) {
        throw new Error('代理库已存在相同的代理，请直接换绑到该代理')
      }
      const updated = changed ? linked.map(profile => {
        this.assertProxyEditable(profile)
        return this.withEffectiveProxy(profile, next.proxy, id)
      }) : []
      this.proxyLibrary.set(id, { ...previous, ...next, check: changed ? undefined : previous.check })
      for (const profile of updated) this.profiles.set(profile.id, profile)
      await this.persist()
      return updated
    }))
  }

  async importLibraryProxies(text: string, group: string): Promise<{ added: number; duplicates: number }> {
    const inputs = parseProxyLines(text).map(input => libraryInput({ ...input, group }))
    return this.mutate(async () => {
      const size = this.proxyLibrary.size
      for (const input of inputs) this.recordProxy(input)
      const added = this.proxyLibrary.size - size
      if (added) await this.persist()
      return { added, duplicates: inputs.length - added }
    })
  }

  async collectExistingProxies(refs: { id: string; updatedAt: string }[], bind: boolean): Promise<{ profiles: BrowserProfile[]; proxyIds: string[] }> {
    if (!Array.isArray(refs) || !refs.length || refs.length > this.profiles.size || typeof bind !== 'boolean'
      || refs.some(ref => !ref || typeof ref.id !== 'string' || typeof ref.updatedAt !== 'string')) throw new Error('代理选择无效')
    const ids = [...new Set(refs.map(ref => ref.id))]
    return this.withProfileDataOperations(bind ? ids : [], () => this.mutate(async () => {
      const updated: BrowserProfile[] = []
      const proxyIds = new Set<string>()
      for (const { id, updatedAt } of refs) {
        const profile = this.get(id)
        if (profile.proxyLibraryId) {
          proxyIds.add(profile.proxyLibraryId)
          continue
        }
        if (updatedAt !== profile.updatedAt || profile.proxy.protocol === 'direct') throw new Error('环境配置已变化，请刷新后重试')
        if (bind) this.assertProxyEditable(profile)
        const entry = this.recordProxy(libraryInput({ name: '', group: '', proxy: profile.proxy }))
        proxyIds.add(entry.id)
        if (bind) {
          const next = this.withEffectiveProxy(profile, entry.proxy, entry.id)
          this.profiles.set(id, next)
          updated.push(next)
        }
      }
      await this.persist()
      return { profiles: updated, proxyIds: [...proxyIds] }
    }))
  }

  private assertProxyEditable(profile: BrowserProfile): void {
    if (profile.status !== 'closed' && profile.status !== 'error') throw new Error('请先关闭浏览器环境再修改配置')
  }

  private withEffectiveProxy(profile: BrowserProfile, proxy: ProxyConfig, proxyLibraryId?: string): BrowserProfile {
    const next = { ...profile, proxy: { ...proxy }, proxyLibraryId, updatedAt: new Date().toISOString() }
    if (!sameProxy(profile.proxy, proxy)) delete next.proxyCheck
    return next
  }

  async bindLibraryProxies(assignments: { profileId: string; proxyId: string | null }[]): Promise<BrowserProfile[]> {
    if (!Array.isArray(assignments) || !assignments.length || assignments.length > 500
      || assignments.some(item => !item || typeof item.profileId !== 'string'
        || (item.proxyId !== null && typeof item.proxyId !== 'string'))) throw new Error('代理选择无效')
    const ids = assignments.map(item => item.profileId)
    if (new Set(ids).size !== ids.length) throw new Error('环境选择重复')
    return this.withProfileDataOperations(ids, () => this.mutate(async () => {
      const updated = assignments.map(({ profileId, proxyId }) => {
        const profile = this.get(profileId)
        this.assertProxyEditable(profile)
        const entry = proxyId === null ? undefined : this.savedProxy(proxyId)
        return this.withEffectiveProxy(profile, entry?.proxy ?? profile.proxy, entry?.id)
      })
      for (const profile of updated) this.profiles.set(profile.id, profile)
      await this.persist()
      return updated
    }))
  }

  async removeLibraryProxy(id: string): Promise<void> {
    return this.mutate(async () => {
      this.savedProxy(id)
      if (this.linkedProfiles(id).length) throw new Error('此代理仍有关联环境，请先换绑或取消绑定')
      this.proxyLibrary.delete(id)
      await this.persist()
    })
  }

  async probeLibraryProxy(id: string, test: (proxy: ProxyConfig) => Promise<ProxyTestResult>): Promise<ProxyTestResult> {
    return test(this.savedProxy(id).proxy)
  }

  async testLibraryProxies(ids: string[], test: (proxy: ProxyConfig) => Promise<ProxyTestResult>): Promise<void> {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string')) {
      throw new Error('请选择 1–100 条代理进行检测')
    }
    const entries = [...new Set(ids)].map(id => this.savedProxy(id))
    const checked: { entry: SavedProxy; result: ProxyCheckSummary }[] = []
    for (let index = 0; index < entries.length; index += 5) {
      checked.push(...await Promise.all(entries.slice(index, index + 5).map(async entry => ({
        entry,
        result: { ...await test(entry.proxy), checkedAt: new Date().toISOString() }
      }))))
    }
    await this.mutate(async () => {
      for (const { entry, result } of checked) {
        const current = this.proxyLibrary.get(entry.id)
        if (current && sameProxy(current.proxy, entry.proxy)) {
          this.proxyLibrary.set(entry.id, { ...current, check: safeProxyCheck(result) })
        }
      }
      await this.persist()
    })
  }

  async removeMany(idsInput: string[]): Promise<void> {
    if (!Array.isArray(idsInput)) throw new Error('批量删除参数无效')
    const ids = [...new Set(idsInput)]
    if (!ids.length) throw new Error('没有选择浏览器环境')
    if (ids.length > 500) throw new Error('单次最多删除 500 个浏览器环境')
    for (const id of ids) {
      const profile = this.get(id)
      if (profile.status !== 'closed' && profile.status !== 'error') throw new Error(`环境“${profile.name}”正在运行，不能删除`)
    }
    for (const id of ids) await this.remove(id)
  }

  async remove(id: string): Promise<void> {
    return this.withProfileDataOperation(id, () => this.mutate(async () => {
      const profile = this.get(id)
      if (profile.status !== 'closed' && profile.status !== 'error') throw new Error('运行中的环境不能删除')
      await this.assertProfileDataIdentity(id)
      const source = join(this.vaultPath, 'profiles', id)
      const recycle = join(this.vaultPath, 'recycle-bin', 'profiles')
      await mkdir(recycle, { recursive: true })
      const deletedAt = new Date().toISOString()
      const record: DeletedProfileRecord = {
        schemaVersion: 1,
        deletedAt,
        profile: {
          ...profile,
          status: 'closed',
          lastError: undefined,
          proxy: { ...profile.proxy, password: this.secrets.encode(profile.proxy.password) }
        }
      }
      const marker = join(source, 'deleted-profile.json')
      await writeFile(marker, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 })
      const target = join(recycle, `${id}-${Date.now()}`)
      try {
        await rename(source, target)
      } catch (error) {
        await rm(marker, { force: true }).catch(() => undefined)
        throw error
      }
      this.profiles.delete(id)
      try {
        await this.persist()
      } catch (error) {
        await rename(target, source)
        await rm(marker, { force: true }).catch(() => undefined)
        throw error
      }
    }))
  }

  async listTrash(): Promise<DeletedProfileSummary[]> {
    const root = join(this.vaultPath, 'recycle-bin', 'profiles')
    await mkdir(root, { recursive: true })
    const result: DeletedProfileSummary[] = []
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const record = JSON.parse(await readFile(join(root, entry.name, 'deleted-profile.json'), 'utf8')) as DeletedProfileRecord
        if (record.schemaVersion !== 1 || !record.profile?.id || !record.profile.name) continue
        result.push({
          trashId: entry.name,
          profileId: record.profile.id,
          serialNumber: validProfileSerial(record.profile.serialNumber) ? record.profile.serialNumber : undefined,
          name: record.profile.name,
          deletedAt: record.deletedAt,
          sizeBytes: await safePathSize(join(root, entry.name))
        })
      } catch {
        // Old or incomplete recycle entries remain recoverable on disk but are not shown as restorable profiles.
      }
    }
    return result.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
  }

  async usesExtension(id: string): Promise<boolean> {
    if (this.list().some((profile) => profile.extensionIds.includes(id))) return true
    const root = join(this.vaultPath, 'recycle-bin', 'profiles')
    await mkdir(root, { recursive: true })
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const record = JSON.parse(await readFile(join(root, entry.name, 'deleted-profile.json'), 'utf8')) as DeletedProfileRecord
        if (record.profile?.extensionIds?.includes(id)) return true
      } catch {
        // Ignore legacy recycle entries without restorable metadata.
      }
    }
    return false
  }

  async kernelUsers(version: string): Promise<string[]> {
    const names = this.list().filter((profile) => profile.kernelVersion === version).map((profile) => profile.name)
    const root = join(this.vaultPath, 'recycle-bin', 'profiles')
    await mkdir(root, { recursive: true })
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const record = JSON.parse(await readFile(join(root, entry.name, 'deleted-profile.json'), 'utf8')) as DeletedProfileRecord
        if (record.profile?.kernelVersion === version && typeof record.profile.name === 'string') names.push(record.profile.name)
      } catch {
        // Ignore legacy recycle entries without restorable metadata.
      }
    }
    return names
  }

  async purgeTrash(trashId: string): Promise<void> {
    if (!/^[a-zA-Z0-9-]+$/.test(trashId)) throw new Error('回收站条目标识无效')
    const target = join(this.vaultPath, 'recycle-bin', 'profiles', trashId)
    let record: DeletedProfileRecord
    try {
      record = JSON.parse(await readFile(join(target, 'deleted-profile.json'), 'utf8')) as DeletedProfileRecord
    } catch {
      throw new Error('回收站条目不完整，已取消永久删除')
    }
    if (record.schemaVersion !== 1 || !record.profile?.id) throw new Error('回收站条目元数据无效，已取消永久删除')
    await rm(target, { recursive: true, force: true })
  }

  async emptyTrash(): Promise<number> {
    const items = await this.listTrash()
    for (const item of items) await this.purgeTrash(item.trashId)
    return items.length
  }

  async purgeTrashOlderThan(days: number): Promise<number> {
    if (days === 0) return 0
    if (days !== 7 && days !== 30 && days !== 90) throw new Error('回收站保留天数无效')
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    const root = join(this.vaultPath, 'recycle-bin', 'profiles')
    await mkdir(root, { recursive: true })
    const expired: string[] = []
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const record = JSON.parse(await readFile(join(root, entry.name, 'deleted-profile.json'), 'utf8')) as DeletedProfileRecord
        if (record.schemaVersion === 1 && record.profile?.id && Date.parse(record.deletedAt) < cutoff) expired.push(entry.name)
      } catch {
        // Incomplete entries are deliberately preserved for manual inspection.
      }
    }
    for (const trashId of expired) await this.purgeTrash(trashId)
    return expired.length
  }

  async restore(trashId: string): Promise<BrowserProfile> {
    return this.mutate(async () => {
      if (!/^[a-zA-Z0-9-]+$/.test(trashId)) throw new Error('回收站条目标识无效')
      const source = join(this.vaultPath, 'recycle-bin', 'profiles', trashId)
      let record: DeletedProfileRecord
      try {
        record = JSON.parse(await readFile(join(source, 'deleted-profile.json'), 'utf8')) as DeletedProfileRecord
      } catch {
        throw new Error('回收站中的环境数据不完整')
      }
      if (record.schemaVersion !== 1 || !record.profile?.id) throw new Error('回收站中的环境元数据无效')
      if (this.profiles.has(record.profile.id)) throw new Error('相同 ID 的环境已经存在，无法恢复')
      const profile: BrowserProfile = {
        ...record.profile,
        proxyLibraryId: undefined,
        serialNumber: validProfileSerial(record.profile.serialNumber)
          && !this.list().some((item) => item.serialNumber === record.profile.serialNumber)
          ? record.profile.serialNumber
          : this.nextSerialNumber++,
        kernelVersion: typeof record.profile.kernelVersion === 'string' ? record.profile.kernelVersion : '',
        group: typeof record.profile.group === 'string' ? record.profile.group : '',
        tags: Array.isArray(record.profile.tags) ? record.profile.tags : [],
        extensionIds: Array.isArray(record.profile.extensionIds) ? record.profile.extensionIds : [],
        fingerprint: {
          ...record.profile.fingerprint,
          webrtcPolicy: safeWebRtcPolicy(record.profile.fingerprint?.webrtcPolicy)
        },
        window: record.profile.window ?? defaultProfileWindow(),
        favorite: record.profile.favorite === true,
        proxy: privateProxyConfig({ ...record.profile.proxy, password: this.secrets.decode(record.profile.proxy.password) }),
        status: 'closed',
        lastError: undefined,
        updatedAt: new Date().toISOString()
      }
      if (profile.serialNumber >= this.nextSerialNumber) this.nextSerialNumber = profile.serialNumber + 1
      if (this.nextSerialNumber > MAX_PROFILE_SERIAL) throw new Error('环境编号空间已用尽')
      const target = join(this.vaultPath, 'profiles', profile.id)
      await rename(source, target)
      try {
        await this.ensureProfileDirectories(profile.id)
        this.profiles.set(profile.id, profile)
        await this.persist()
        await rm(join(target, 'deleted-profile.json'), { force: true }).catch(() => undefined)
        return profile
      } catch (error) {
        await rename(target, source)
        throw error
      }
    })
  }

  async setRuntime(
    id: string,
    patch: Pick<BrowserProfile, 'status'> & Partial<Pick<BrowserProfile, 'lastError' | 'lastOpenedAt'>>
  ): Promise<BrowserProfile> {
    return this.mutate(async () => {
      const current = this.get(id)
      const profile = {
        ...current,
        ...patch,
        updatedAt: current.updatedAt
      }
      if (patch.lastError === undefined) delete profile.lastError
      this.profiles.set(id, profile)
      if (patch.lastOpenedAt || patch.status === 'closed' || patch.status === 'error') await this.persist()
      return profile
    }, false)
  }

  async setProxyCheck(id: string, check: ProxyCheckSummary, baselineIp?: string, expectedProxy?: ProxyConfig): Promise<BrowserProfile> {
    return this.mutate(async () => {
      const current = this.get(id)
      if (expectedProxy && !sameProxy(expectedProxy, current.proxy)) {
        throw new Error('检测期间代理配置已变更，本次结果未保存')
      }
      const nextCheck = safeProxyCheck(check)
      if (!nextCheck) throw new Error('代理检测结果无效')
      const previousIp = baselineIp ?? (current.proxyCheck?.ok ? current.proxyCheck.ip : undefined)
      if (previousIp && nextCheck.ok && nextCheck.ip && previousIp !== nextCheck.ip) {
        nextCheck.exitChanged = true
        nextCheck.previousIp = previousIp
      } else {
        nextCheck.exitChanged = false
        nextCheck.previousIp = undefined
      }
      const profile: BrowserProfile = { ...current, proxyCheck: nextCheck }
      this.profiles.set(id, profile)
      await this.persist()
      return profile
    })
  }

  async setFavorite(id: string, favorite: boolean): Promise<BrowserProfile> {
    return this.mutate(async () => {
      if (typeof favorite !== 'boolean') throw new Error('收藏状态无效')
      const current = this.get(id)
      const profile: BrowserProfile = { ...current, favorite, updatedAt: new Date().toISOString() }
      this.profiles.set(id, profile)
      await this.persist()
      return profile
    })
  }

  profileDataPath(id: string): string {
    return join(this.vaultPath, 'profiles', id, 'user-data')
  }

  profileRuntimePath(id: string): string {
    return join(this.vaultPath, 'profiles', id, 'runtime')
  }

  profileOwnerPath(id: string): string {
    return join(this.vaultPath, 'profiles', id, PROFILE_OWNER_FILE)
  }

  async assertProfileDataIdentity(id: string): Promise<void> {
    this.get(id)
    await this.verifyProfileDataIdentity(id)
  }

  private async verifyProfileDataIdentity(id: string): Promise<void> {
    const root = join(this.vaultPath, 'profiles', id)
    const [rootInfo, markerInfo, dataInfo, runtimeInfo] = await Promise.all([
      lstat(root),
      lstat(this.profileOwnerPath(id)),
      lstat(this.profileDataPath(id)),
      lstat(this.profileRuntimePath(id))
    ]).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('环境数据目录不完整，为保护数据已取消操作')
      }
      throw error
    })
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()
      || !markerInfo.isFile() || markerInfo.isSymbolicLink()
      || !dataInfo.isDirectory() || dataInfo.isSymbolicLink()
      || !runtimeInfo.isDirectory() || runtimeInfo.isSymbolicLink()) {
      throw new Error('环境数据目录结构异常或包含符号链接，为保护数据已取消操作')
    }
    let marker: ProfileOwnerMarker
    try {
      marker = JSON.parse(await readFile(this.profileOwnerPath(id), 'utf8')) as ProfileOwnerMarker
    } catch {
      throw new Error('环境数据身份标记损坏，为保护数据已取消操作')
    }
    if (marker.schemaVersion !== 1 || marker.profileId !== id) {
      throw new Error('环境数据目录与环境 ID 不匹配，为保护数据已取消操作')
    }
  }

  private async ensureProfileDirectories(id: string): Promise<void> {
    const root = join(this.vaultPath, 'profiles', id)
    await mkdir(root, { recursive: true })
    try {
      await writeFile(this.profileOwnerPath(id), JSON.stringify({
        schemaVersion: 1,
        profileId: id
      } satisfies ProfileOwnerMarker, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    await mkdir(this.profileDataPath(id), { recursive: true })
    await mkdir(this.profileRuntimePath(id), { recursive: true })
    await this.verifyProfileDataIdentity(id)
  }

  private persist(): Promise<void> {
    const entries = [...this.proxyLibrary.values()].map(entry => ({
      ...entry,
      proxy: { ...entry.proxy, password: this.secrets.encodeProtected
        ? this.secrets.encodeProtected(entry.proxy.password)
        : this.secrets.encode(entry.proxy.password) }
    }))
    const encoded = new Map(entries.map(entry => [entry.id, entry.proxy.password]))
    const bindings: NonNullable<StoreFile['proxyLibrary']>['bindings'] = []
    const data: StoreFile = {
      schemaVersion: 11,
      nextSerialNumber: this.nextSerialNumber,
      profiles: this.list().map(({ proxyLibraryId, ...profile }) => {
        if (proxyLibraryId) bindings.push([profile.id, proxyLibraryId])
        const password = proxyLibraryId ? encoded.get(proxyLibraryId) : this.secrets.encode(profile.proxy.password)
        if (password === undefined) throw new Error('环境引用的代理已不存在')
        // The effective inline config also keeps existing exports and older app versions usable.
        return { ...profile, proxy: { ...profile.proxy, password } }
      })
    }
    if (entries.length) data.proxyLibrary = { entries, bindings }
    const operation = this.writeQueue.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.profilesPath), { recursive: true })
      const temporary = `${this.profilesPath}.tmp`
      await writeFile(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.profilesPath)
      const backupTemporary = `${this.backupPath}.tmp`
      try {
        if (!this.preservePreviousBackupOnce) {
          try {
            await copyFile(this.backupPath, this.previousBackupPath)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
        }
        await copyFile(this.profilesPath, backupTemporary)
        await rm(this.backupPath, { force: true })
        await rename(backupTemporary, this.backupPath)
        this.preservePreviousBackupOnce = false
        this.health = { ...this.health, backupHealthy: true, backupError: undefined }
      } catch (error) {
        await rm(backupTemporary, { force: true }).catch(() => undefined)
        this.health = {
          ...this.health,
          backupHealthy: false,
          backupError: error instanceof Error ? error.message : String(error)
        }
      }
    })
    this.writeQueue = operation
    return operation
  }
}
