import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { fetch } from 'undici'

const WEB_STORE_HOST = 'chromewebstore.google.com'
const UPDATE_HOST = 'clients2.google.com'
const DOWNLOAD_HOST = 'clients2.googleusercontent.com'
const CRX3_MAGIC = Buffer.from('Cr24')
const CRX3_CONTEXT = Buffer.from('CRX3 SignedData\0', 'ascii')
const MAX_CRX_BYTES = 200 * 1024 * 1024
const MAX_ARCHIVE_FILES = 20_000
const MAX_REDIRECTS = 3

interface ProtoField {
  number: number
  wireType: number
  bytes?: Buffer
}

interface CrxProof {
  publicKey: Buffer
  signature: Buffer
}

export interface VerifiedCrx3 {
  extensionId: string
  publicKey: Buffer
  archive: Buffer
}

export interface ChromeWebStoreDownload {
  extensionId: string
  listingUrl: string
  downloadUrl: string
  crx: Buffer
}

export type ChromeWebStoreFetcher = typeof fetch

function readVarint(buffer: Buffer, start: number): { value: number; next: number } {
  let value = 0
  let shift = 0
  let offset = start
  while (offset < buffer.length && shift <= 49) {
    const byte = buffer[offset++]
    value += (byte & 0x7f) * (2 ** shift)
    if ((byte & 0x80) === 0) return { value, next: offset }
    shift += 7
  }
  throw new Error('CRX3 元数据格式无效')
}

function parseProto(buffer: Buffer): ProtoField[] {
  const fields: ProtoField[] = []
  let offset = 0
  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset)
    offset = tag.next
    const number = Math.floor(tag.value / 8)
    const wireType = tag.value & 7
    if (!number) throw new Error('CRX3 元数据字段无效')
    if (wireType === 2) {
      const length = readVarint(buffer, offset)
      offset = length.next
      if (length.value < 0 || offset + length.value > buffer.length) throw new Error('CRX3 元数据长度无效')
      fields.push({ number, wireType, bytes: buffer.subarray(offset, offset + length.value) })
      offset += length.value
    } else if (wireType === 0) {
      const value = readVarint(buffer, offset)
      offset = value.next
      fields.push({ number, wireType })
    } else if (wireType === 1) {
      if (offset + 8 > buffer.length) throw new Error('CRX3 元数据长度无效')
      offset += 8
      fields.push({ number, wireType })
    } else if (wireType === 5) {
      if (offset + 4 > buffer.length) throw new Error('CRX3 元数据长度无效')
      offset += 4
      fields.push({ number, wireType })
    } else {
      throw new Error('CRX3 元数据包含不支持的字段')
    }
  }
  return fields
}

function parseProof(buffer: Buffer): CrxProof {
  const fields = parseProto(buffer)
  const publicKey = fields.find((field) => field.number === 1 && field.wireType === 2)?.bytes
  const signature = fields.find((field) => field.number === 2 && field.wireType === 2)?.bytes
  if (!publicKey?.length || !signature?.length) throw new Error('CRX3 签名证明不完整')
  return { publicKey, signature }
}

export function extensionIdFromPublicKey(publicKey: Buffer): string {
  const hex = createHash('sha256').update(publicKey).digest('hex').slice(0, 32)
  return [...hex].map((character) => String.fromCharCode(97 + Number.parseInt(character, 16))).join('')
}

export function parseChromeWebStoreUrl(input: string): { extensionId: string; listingUrl: string } {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('请输入有效的 Chrome 应用商店地址')
  }
  if (url.protocol !== 'https:' || url.hostname !== WEB_STORE_HOST) throw new Error('只支持 Chrome 应用商店的 HTTPS 地址')
  const segments = url.pathname.split('/').filter(Boolean)
  const extensionId = segments.at(-1)?.toLowerCase() ?? ''
  if (!/^[a-p]{32}$/.test(extensionId) || !segments.includes('detail')) throw new Error('地址中没有有效的 Chrome 扩展 ID')
  return {
    extensionId,
    listingUrl: `https://${WEB_STORE_HOST}/detail/${extensionId}`
  }
}

export function verifyCrx3(crx: Buffer, expectedExtensionId: string): VerifiedCrx3 {
  if (!/^[a-p]{32}$/.test(expectedExtensionId)) throw new Error('Chrome 扩展 ID 无效')
  if (crx.length < 16 || !crx.subarray(0, 4).equals(CRX3_MAGIC)) throw new Error('下载内容不是有效的 CRX 文件')
  if (crx.readUInt32LE(4) !== 3) throw new Error('仅支持 CRX3 扩展包')
  const headerLength = crx.readUInt32LE(8)
  const archiveOffset = 12 + headerLength
  if (headerLength <= 0 || archiveOffset >= crx.length) throw new Error('CRX3 文件头长度无效')
  const header = crx.subarray(12, archiveOffset)
  const fields = parseProto(header)
  const signedHeader = fields.find((field) => field.number === 10000 && field.wireType === 2)?.bytes
  if (!signedHeader?.length) throw new Error('CRX3 缺少签名数据')
  const crxId = parseProto(signedHeader).find((field) => field.number === 1 && field.wireType === 2)?.bytes
  if (!crxId || crxId.length !== 16) throw new Error('CRX3 扩展身份无效')
  const archive = crx.subarray(archiveOffset)
  if (archive.readUInt32LE(0) !== 0x04034b50) throw new Error('CRX3 内容不是有效的 ZIP 扩展包')
  const length = Buffer.alloc(4)
  length.writeUInt32LE(signedHeader.length)
  const signedPayload = Buffer.concat([CRX3_CONTEXT, length, signedHeader, archive])
  const proofs = fields
    .filter((field) => (field.number === 2 || field.number === 3) && field.wireType === 2 && field.bytes)
    .map((field) => parseProof(field.bytes!))
  for (const proof of proofs) {
    const digest = createHash('sha256').update(proof.publicKey).digest().subarray(0, 16)
    if (!digest.equals(crxId) || extensionIdFromPublicKey(proof.publicKey) !== expectedExtensionId) continue
    try {
      const key = createPublicKey({ key: proof.publicKey, format: 'der', type: 'spki' })
      if (verify('sha256', signedPayload, key, proof.signature)) {
        return { extensionId: expectedExtensionId, publicKey: proof.publicKey, archive }
      }
    } catch {
      // Try the next proof. A valid CRX3 only needs one matching verified proof.
    }
  }
  throw new Error('CRX3 签名或扩展 ID 校验失败')
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function safeArchivePath(name: string): string {
  if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[a-z]:/i.test(name)) {
    throw new Error('扩展包包含不安全的文件路径')
  }
  const normalized = posix.normalize(name)
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) throw new Error('扩展包包含越界文件路径')
  return normalized.replace(/\/$/, '')
}

export async function extractVerifiedZip(archive: Buffer, destination: string): Promise<void> {
  const minimum = Math.max(0, archive.length - 65_557)
  let eocd = -1
  for (let offset = archive.length - 22; offset >= minimum; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break }
  }
  if (eocd < 0) throw new Error('扩展 ZIP 目录无效')
  const fileCount = archive.readUInt16LE(eocd + 10)
  const centralSize = archive.readUInt32LE(eocd + 12)
  const centralOffset = archive.readUInt32LE(eocd + 16)
  if (fileCount === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) throw new Error('不支持 ZIP64 扩展包')
  if (fileCount > MAX_ARCHIVE_FILES || centralOffset + centralSize > eocd) throw new Error('扩展 ZIP 目录超出限制')
  const seen = new Set<string>()
  let offset = centralOffset
  let totalBytes = 0
  await mkdir(destination, { recursive: true, mode: 0o700 })
  for (let index = 0; index < fileCount; index += 1) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== 0x02014b50) throw new Error('扩展 ZIP 文件项无效')
    const flags = archive.readUInt16LE(offset + 8)
    const method = archive.readUInt16LE(offset + 10)
    const checksum = archive.readUInt32LE(offset + 16)
    const compressedSize = archive.readUInt32LE(offset + 20)
    const uncompressedSize = archive.readUInt32LE(offset + 24)
    const nameLength = archive.readUInt16LE(offset + 28)
    const extraLength = archive.readUInt16LE(offset + 30)
    const commentLength = archive.readUInt16LE(offset + 32)
    const externalAttributes = archive.readUInt32LE(offset + 38)
    const localOffset = archive.readUInt32LE(offset + 42)
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength
    if (nextOffset > archive.length) throw new Error('扩展 ZIP 文件名无效')
    const rawName = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    const relative = safeArchivePath(rawName)
    offset = nextOffset
    if (!relative) continue
    if (seen.has(relative)) throw new Error('扩展 ZIP 包含重复文件')
    seen.add(relative)
    const unixMode = externalAttributes >>> 16
    if ((unixMode & 0o170000) === 0o120000) throw new Error('扩展 ZIP 不能包含符号链接')
    if (rawName.endsWith('/')) {
      await mkdir(join(destination, relative), { recursive: true, mode: 0o700 })
      continue
    }
    if ((flags & 1) !== 0) throw new Error('不支持加密的扩展 ZIP')
    if (method !== 0 && method !== 8) throw new Error('扩展 ZIP 使用了不支持的压缩方式')
    if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('扩展 ZIP 本地文件头无效')
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength
    if (dataOffset + compressedSize > archive.length) throw new Error('扩展 ZIP 文件内容不完整')
    const compressed = archive.subarray(dataOffset, dataOffset + compressedSize)
    const content = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: MAX_CRX_BYTES + 1 })
    if (content.length !== uncompressedSize || crc32(content) !== checksum) throw new Error('扩展 ZIP 文件校验失败')
    totalBytes += content.length
    if (totalBytes > MAX_CRX_BYTES) throw new Error('扩展解压后不能超过 200 MB')
    const target = join(destination, relative)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, content, { mode: 0o600 })
  }
  if (offset !== centralOffset + centralSize) throw new Error('扩展 ZIP 中央目录长度不一致')
}

async function readBoundedBody(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > MAX_CRX_BYTES) throw new Error('商店扩展包不能超过 200 MB')
  if (!response.body) throw new Error('Chrome 应用商店未返回扩展内容')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength
    if (bytes > MAX_CRX_BYTES) throw new Error('商店扩展包不能超过 200 MB')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks, bytes)
}

export async function downloadChromeWebStoreExtension(input: string, fetcher: ChromeWebStoreFetcher = fetch): Promise<ChromeWebStoreDownload> {
  const parsed = parseChromeWebStoreUrl(input)
  const x = encodeURIComponent(`id=${parsed.extensionId}&uc`)
  let current = new URL(`https://${UPDATE_HOST}/service/update2/crx?response=redirect&prodversion=150.0.0.0&acceptformat=crx3&x=${x}`)
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const response = await fetcher(current.toString(), {
      method: 'GET',
      headers: { 'user-agent': 'Mozilla/5.0 Prism Browser Extension Installer' },
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000)
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location || redirect === MAX_REDIRECTS) throw new Error('Chrome 应用商店重定向无效')
      const next = new URL(location, current)
      if (next.protocol !== 'https:' || (next.hostname !== UPDATE_HOST && next.hostname !== DOWNLOAD_HOST)) {
        throw new Error('Chrome 应用商店返回了不可信的下载地址')
      }
      current = next
      continue
    }
    if (!response.ok) {
      if (response.status === 204 || response.status === 404) throw new Error('Chrome 应用商店中未找到该扩展，或当前地区不可用')
      throw new Error(`Chrome 应用商店下载失败（HTTP ${response.status}）`)
    }
    if (current.hostname !== DOWNLOAD_HOST && current.hostname !== UPDATE_HOST) throw new Error('扩展下载来源不可信')
    return {
      ...parsed,
      downloadUrl: current.toString(),
      crx: await readBoundedBody(response as unknown as Response)
    }
  }
  throw new Error('Chrome 应用商店重定向次数过多')
}
