import { randomUUID } from 'node:crypto'
import { access, cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import type { BrowserExtension } from '../shared/types'
import type { Logger } from './app-logger'
import { downloadChromeWebStoreExtension, extensionIdFromPublicKey, extractVerifiedZip, verifyCrx3, type ChromeWebStoreFetcher } from './chrome-web-store'

interface ChromeExtensionManifest {
  manifest_version?: number
  name?: string
  version?: string
  description?: string
  default_locale?: string
  key?: string
}

type ExtensionOriginMetadata = Pick<BrowserExtension, 'source' | 'storeId' | 'sourceUrl'>

const MAX_EXTENSION_BYTES = 200 * 1024 * 1024
const MAX_EXTENSION_FILES = 20_000

async function inspectDirectory(root: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0
  let files = 0
  const visit = async (path: string): Promise<void> => {
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error('扩展目录不能包含符号链接')
    if (!info.isDirectory()) {
      bytes += info.size
      files += 1
      if (bytes > MAX_EXTENSION_BYTES) throw new Error('扩展目录不能超过 200 MB')
      if (files > MAX_EXTENSION_FILES) throw new Error('扩展文件数量不能超过 20000 个')
      return
    }
    for (const entry of await readdir(path)) await visit(join(path, entry))
  }
  await visit(root)
  return { bytes, files }
}

export class ExtensionStore {
  private readonly root: string
  private readonly extensions = new Map<string, BrowserExtension>()

  constructor(private readonly vaultPath: string, private readonly logger?: Logger) {
    this.root = join(vaultPath, 'extensions')
  }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true })
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      try {
        const metadata = JSON.parse(await readFile(join(this.root, entry.name, 'metadata.json'), 'utf8')) as BrowserExtension
        if (metadata.id !== entry.name || !/^[a-f\d-]{36}$/i.test(metadata.id)) throw new Error('扩展元数据 ID 无效')
        await access(join(this.root, entry.name, 'extension', 'manifest.json'))
        this.extensions.set(metadata.id, {
          ...metadata,
          globalEnabled: metadata.globalEnabled === true,
          path: join(this.root, entry.name, 'extension')
        })
      } catch (error) {
        this.logger?.error('忽略不完整的本地扩展', { id: entry.name, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  list(): BrowserExtension[] {
    return [...this.extensions.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map((item) => ({ ...item }))
  }

  paths(ids: string[]): string[] {
    const resolvedIds = [...new Set([
      ...ids,
      ...this.list().filter((extension) => extension.globalEnabled).map((extension) => extension.id)
    ])]
    return resolvedIds.map((id) => {
      const extension = this.extensions.get(id)
      if (!extension) throw new Error(`环境引用的扩展 ${id.slice(0, 8)} 不存在，请编辑环境配置`)
      return extension.path
    })
  }

  sourcePath(id: string): string {
    if (typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)) throw new Error('浏览器扩展 ID 无效')
    const extension = this.extensions.get(id)
    if (!extension) throw new Error('浏览器扩展不存在')
    return extension.path
  }

  async importDirectory(sourceInput: string, origin: ExtensionOriginMetadata = { source: 'local' }): Promise<BrowserExtension> {
    const source = resolve(sourceInput)
    const root = resolve(this.root)
    if (source === root || source.startsWith(`${root}${sep}`)) throw new Error('不能从扩展仓库内部重复导入')
    return this.importValidatedDirectory(source, origin)
  }

  async importWebStore(url: string, fetcher?: ChromeWebStoreFetcher): Promise<BrowserExtension> {
    const download = await downloadChromeWebStoreExtension(url, fetcher)
    const duplicate = this.list().find((extension) => extension.storeId === download.extensionId)
    if (duplicate) throw new Error(`扩展“${duplicate.name}”已经从 Chrome 应用商店导入`)
    const verified = verifyCrx3(download.crx, download.extensionId)
    const temporary = join(this.root, `.web-store-${randomUUID()}`)
    const unpacked = join(temporary, 'extension')
    try {
      await extractVerifiedZip(verified.archive, unpacked)
      const manifestPath = join(unpacked, 'manifest.json')
      const manifest = await this.readManifest(manifestPath)
      if (manifest.key) {
        let manifestKey: Buffer
        const encodedKey = manifest.key.replace(/\s/g, '')
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encodedKey) || encodedKey.length % 4 !== 0) throw new Error('商店扩展 manifest 中的公钥无效')
        manifestKey = Buffer.from(encodedKey, 'base64')
        if (!manifestKey.length || extensionIdFromPublicKey(manifestKey) !== download.extensionId) {
          throw new Error('商店扩展 manifest 公钥与扩展 ID 不一致')
        }
      } else {
        manifest.key = verified.publicKey.toString('base64')
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 })
      }
      const imported = await this.importValidatedDirectory(unpacked, {
        source: 'chrome-web-store',
        storeId: download.extensionId,
        sourceUrl: download.listingUrl
      })
      this.logger?.info('Chrome 应用商店扩展已导入', {
        extensionId: imported.id,
        storeId: download.extensionId,
        name: imported.name,
        version: imported.version
      })
      return imported
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  private async readManifest(manifestPath: string): Promise<ChromeExtensionManifest> {
    let manifest: ChromeExtensionManifest
    try {
      if ((await stat(manifestPath)).size > 1024 * 1024) throw new Error('扩展 manifest.json 不能超过 1 MB')
      manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ChromeExtensionManifest
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('扩展 manifest.json 不是有效 JSON')
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('所选目录缺少 manifest.json')
      throw error
    }
    return manifest
  }

  private async resolveMessage(source: string, value: string, manifest: ChromeExtensionManifest): Promise<string> {
    const match = /^__MSG_([^_].*?)__$/.exec(value)
    if (!match || typeof manifest.default_locale !== 'string' || !/^[A-Za-z0-9_@-]+$/.test(manifest.default_locale)) return value
    try {
      const messages = JSON.parse(await readFile(join(source, '_locales', manifest.default_locale, 'messages.json'), 'utf8')) as Record<string, { message?: unknown }>
      const entry = Object.entries(messages).find(([key]) => key.toLowerCase() === match[1].toLowerCase())?.[1]
      return typeof entry?.message === 'string' && entry.message.trim() ? entry.message.trim() : value
    } catch {
      return value
    }
  }

  private async importValidatedDirectory(
    source: string,
    origin: ExtensionOriginMetadata
  ): Promise<BrowserExtension> {
    const manifestPath = join(source, 'manifest.json')
    const manifest = await this.readManifest(manifestPath)
    if (manifest.manifest_version !== 2 && manifest.manifest_version !== 3) throw new Error('只支持 Manifest V2 或 V3 扩展')
    if (typeof manifest.name !== 'string' || !manifest.name.trim()) throw new Error('扩展 manifest 缺少名称')
    if (typeof manifest.version !== 'string' || !/^\d+(?:\.\d+){0,3}$/.test(manifest.version)) {
      throw new Error('扩展 manifest 版本号无效')
    }
    await inspectDirectory(source)

    const id = randomUUID()
    const staging = join(this.root, `.import-${id}`)
    const target = join(this.root, id)
    await mkdir(staging, { recursive: true })
    try {
      await cp(source, join(staging, 'extension'), { recursive: true, errorOnExist: true })
      const resolvedName = await this.resolveMessage(source, manifest.name.trim(), manifest)
      const resolvedDescription = typeof manifest.description === 'string'
        ? await this.resolveMessage(source, manifest.description.trim(), manifest)
        : ''
      const extension: BrowserExtension = {
        id,
        name: resolvedName.startsWith('__MSG_') ? basename(source) : resolvedName,
        version: manifest.version,
        description: resolvedDescription.startsWith('__MSG_') ? '' : resolvedDescription,
        manifestVersion: manifest.manifest_version,
        installedAt: new Date().toISOString(),
        path: join(target, 'extension'),
        globalEnabled: false,
        ...origin
      }
      await writeFile(join(staging, 'metadata.json'), JSON.stringify(extension, null, 2), { encoding: 'utf8', mode: 0o600 })
      await rename(staging, target)
      this.extensions.set(id, extension)
      this.logger?.info('浏览器扩展已导入', { extensionId: id, name: extension.name, version: extension.version })
      return { ...extension }
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
  }

  async remove(id: string): Promise<void> {
    if (!/^[a-f\d-]{36}$/i.test(id) || !this.extensions.has(id)) throw new Error('浏览器扩展不存在')
    const recycle = join(this.vaultPath, 'recycle-bin', 'extensions')
    await mkdir(recycle, { recursive: true })
    await rename(join(this.root, id), join(recycle, `${id}-${Date.now()}`))
    this.extensions.delete(id)
    this.logger?.info('浏览器扩展已移入回收目录', { extensionId: id })
  }

  async setGlobalEnabled(id: string, enabled: boolean): Promise<BrowserExtension> {
    if (typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)) throw new Error('浏览器扩展 ID 无效')
    if (typeof enabled !== 'boolean') throw new Error('扩展全局启用状态无效')
    const current = this.extensions.get(id)
    if (!current) throw new Error('浏览器扩展不存在')
    const next = { ...current, globalEnabled: enabled }
    await writeFile(join(this.root, id, 'metadata.json'), JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    this.extensions.set(id, next)
    this.logger?.info(enabled ? '浏览器扩展已全局启用' : '浏览器扩展已取消全局启用', { extensionId: id })
    return { ...next }
  }

  async rollbackMigrationImports(ids: string[]): Promise<void> {
    for (const id of ids) {
      if (!this.extensions.has(id)) continue
      this.extensions.delete(id)
      await rm(join(this.root, id), { recursive: true, force: true })
    }
  }
}
