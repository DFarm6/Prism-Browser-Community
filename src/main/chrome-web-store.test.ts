import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  downloadChromeWebStoreExtension,
  extensionIdFromPublicKey,
  extractVerifiedZip,
  parseChromeWebStoreUrl,
  verifyCrx3
} from './chrome-web-store'

const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function storedZip(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let localOffset = 0
  for (const [name, value] of Object.entries(files)) {
    const fileName = Buffer.from(name)
    const content = Buffer.from(value)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt32LE(crc32(content), 14)
    local.writeUInt32LE(content.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(fileName.length, 26)
    localParts.push(local, fileName, content)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x800, 8)
    central.writeUInt32LE(crc32(content), 16)
    central.writeUInt32LE(content.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(fileName.length, 28)
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, fileName)
    localOffset += local.length + fileName.length + content.length
  }
  const central = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(localOffset, 16)
  return Buffer.concat([...localParts, central, eocd])
}

function varint(value: number): Buffer {
  const bytes: number[] = []
  do {
    let byte = value & 0x7f
    value = Math.floor(value / 128)
    if (value) byte |= 0x80
    bytes.push(byte)
  } while (value)
  return Buffer.from(bytes)
}

function bytesField(number: number, value: Buffer): Buffer {
  return Buffer.concat([varint(number * 8 + 2), varint(value.length), value])
}

function signedCrx(): { crx: Buffer; extensionId: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  const extensionId = extensionIdFromPublicKey(publicDer)
  const crxId = createHash('sha256').update(publicDer).digest().subarray(0, 16)
  const signedHeader = bytesField(1, crxId)
  const archive = storedZip({
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Signed fixture', version: '1.0.0' }),
    'worker.js': 'console.log("fixture")'
  })
  const length = Buffer.alloc(4)
  length.writeUInt32LE(signedHeader.length)
  const payload = Buffer.concat([Buffer.from('CRX3 SignedData\0'), length, signedHeader, archive])
  const signature = sign('sha256', payload, privateKey)
  const proof = Buffer.concat([bytesField(1, publicDer), bytesField(2, signature)])
  const crxHeader = Buffer.concat([bytesField(2, proof), bytesField(10000, signedHeader)])
  const prefix = Buffer.alloc(12)
  prefix.write('Cr24')
  prefix.writeUInt32LE(3, 4)
  prefix.writeUInt32LE(crxHeader.length, 8)
  return { crx: Buffer.concat([prefix, crxHeader, archive]), extensionId }
}

describe('Chrome Web Store extension installer', () => {
  it('parses a store listing and rejects lookalike domains', () => {
    expect(parseChromeWebStoreUrl('https://chromewebstore.google.com/detail/okx-wallet/mcohilncbfahbmgdjkbpemcciiolgcge').extensionId)
      .toBe('mcohilncbfahbmgdjkbpemcciiolgcge')
    expect(() => parseChromeWebStoreUrl('https://chromewebstore.google.com.evil.example/detail/name/mcohilncbfahbmgdjkbpemcciiolgcge'))
      .toThrow('只支持 Chrome 应用商店')
  })

  it('uses the selected fetch transport for both Google update and download hosts', async () => {
    const fixture = signedCrx()
    const listing = `https://chromewebstore.google.com/detail/test/${fixture.extensionId}`
    const calls: string[] = []
    const fetcher = (async (input: string | URL | Request) => {
      const url = input.toString()
      calls.push(url)
      if (new URL(url).hostname === 'clients2.google.com') {
        return new Response(null, {
          status: 302,
          headers: { location: `https://clients2.googleusercontent.com/crx/${fixture.extensionId}` }
        })
      }
      const body = fixture.crx.buffer.slice(fixture.crx.byteOffset, fixture.crx.byteOffset + fixture.crx.byteLength) as ArrayBuffer
      return new Response(body, { status: 200, headers: { 'content-length': String(fixture.crx.length) } })
    }) as never
    const download = await downloadChromeWebStoreExtension(listing, fetcher)
    expect(download.crx.equals(fixture.crx)).toBe(true)
    expect(calls.map((url) => new URL(url).hostname)).toEqual(['clients2.google.com', 'clients2.googleusercontent.com'])
  })

  it('verifies the CRX3 identity and safely extracts its ZIP payload', async () => {
    const fixture = signedCrx()
    const verified = verifyCrx3(fixture.crx, fixture.extensionId)
    const output = await mkdtemp(join(tmpdir(), 'prism-crx3-'))
    temporaryPaths.push(output)
    await extractVerifiedZip(verified.archive, output)
    expect(JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8')).name).toBe('Signed fixture')

    const tampered = Buffer.from(fixture.crx)
    tampered[tampered.length - 30] ^= 1
    expect(() => verifyCrx3(tampered, fixture.extensionId)).toThrow('签名')
  })

  it.skipIf(process.env.PRISM_LIVE_WEB_STORE_TEST !== '1')('downloads and verifies the current OKX Wallet package from Google', async () => {
    const storeUrl = 'https://chromewebstore.google.com/detail/okx-wallet/mcohilncbfahbmgdjkbpemcciiolgcge'
    const download = await downloadChromeWebStoreExtension(storeUrl)
    const verified = verifyCrx3(download.crx, download.extensionId)
    const output = await mkdtemp(join(tmpdir(), 'prism-okx-crx3-'))
    temporaryPaths.push(output)
    await mkdir(output, { recursive: true })
    await extractVerifiedZip(verified.archive, output)
    const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8')) as { version: string; manifest_version: number }
    expect(download.extensionId).toBe('mcohilncbfahbmgdjkbpemcciiolgcge')
    expect(manifest.version).toMatch(/^\d+(?:\.\d+){1,3}$/)
    expect([2, 3]).toContain(manifest.manifest_version)
  }, 90_000)
})
