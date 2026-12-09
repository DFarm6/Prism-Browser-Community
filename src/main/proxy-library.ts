import type { ProxyConfig, ProxyLibraryInput, ProxyLibraryEntry } from '../shared/types'
import { validateProxyConfig } from '../shared/validation'
import { privateProxyConfig, sameProxyIdentity } from './profile-secrets'

export interface SavedProxy extends Omit<ProxyLibraryEntry, 'proxy' | 'profiles'> {
  proxy: ProxyConfig
}

export function sameProxy(first: ProxyConfig, second: ProxyConfig): boolean {
  return sameProxyIdentity(first, second) && first.password === second.password
}

export function proxyLabel(proxy: ProxyConfig): string {
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host
  return `${proxy.protocol.toUpperCase()} ${host}:${proxy.port}`
}

export function libraryInput(input: ProxyLibraryInput, previous?: SavedProxy): Pick<SavedProxy, 'name' | 'group' | 'proxy'> {
  if (!input || typeof input.name !== 'string' || typeof input.group !== 'string') throw new Error('代理条目无效')
  const validated = validateProxyConfig(input.proxy)
  if (validated.protocol === 'direct') throw new Error('本地网络无需保存到代理库')
  if (validated.passwordStored && !validated.password &&
    (!previous || !sameProxyIdentity(validated, previous.proxy))) {
    throw new Error('代理地址或账号已变化，请填写密码或取消保留密码')
  }
  const proxy = privateProxyConfig({
    ...validated,
    password: validated.passwordStored && !validated.password ? previous!.proxy.password : validated.password
  })
  const name = input.name.trim() || proxyLabel(proxy).slice(0, 160)
  const group = input.group.trim()
  if (input.name.trim().length > 160 || group.length > 60) throw new Error('代理名称或分组过长')
  return { name, group, proxy }
}

export function parseProxyLines(raw: string): ProxyLibraryInput[] {
  if (typeof raw !== 'string' || raw.length > 320_000) throw new Error('代理导入内容过长')
  const rows = raw.split(/\r?\n/).map((line, index) => ({ line: line.trim(), index })).filter(row => row.line)
  if (!rows.length || rows.length > 100) throw new Error('请一次导入 1–100 条代理')
  return rows.map(({ line, index }) => {
    try {
      const parts = /^(http|https|socks5):\/\/(.+)$/i.exec(line)
      if (!parts) throw new Error()
      const [, protocol, authority] = parts
      const at = authority.lastIndexOf('@')
      const endpoint = at < 0 ? authority : authority.slice(at + 1)
      const credentials = at < 0 ? '' : authority.slice(0, at)
      const address = /^(\[[^\]]+\]|[^:[\]]+):(\d+)$/.exec(endpoint)
      if (!address || /[/?#\s]/.test(authority) || credentials.includes('@')) throw new Error()
      const colon = credentials.indexOf(':')
      if (at >= 0 && (!credentials || colon < 0)) throw new Error()
      return libraryInput({
        name: '',
        group: '',
        proxy: {
          protocol: protocol.toLowerCase() as ProxyConfig['protocol'],
          host: address[1],
          port: Number(address[2]),
          username: decodeURIComponent(colon < 0 ? credentials : credentials.slice(0, colon)),
          password: decodeURIComponent(colon < 0 ? '' : credentials.slice(colon + 1))
        }
      })
    } catch {
      throw new Error(`第 ${index + 1} 行代理格式无效`)
    }
  })
}
