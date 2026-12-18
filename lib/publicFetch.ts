import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { HttpError } from '../httpError.js'

const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, prefix, 'ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(address, prefix, 'ipv6')
}

export function isPublicAddress(address: string) {
  const family = isIP(address)
  return family === 4 ? !blocked.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

export function publicHttpsUrl(value: string, base?: string): URL {
  const url = URL.parse(value, base)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
      isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.') ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion)\.?$/i.test(url.hostname)) {
    throw new HttpError(400, 'Unsupported recipe source')
  }
  url.hash = ''
  return url
}

// This callback is used by the actual TLS connection. There is no second DNS
// resolution between validation and connection (including on each redirect).
export function createPublicLookup(resolve = lookup): LookupFunction {
  return (hostname, options, callback) => {
    void resolve(hostname, { all: true, verbatim: true }).then(addresses => {
      if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) {
        callback(new Error('Unsupported recipe destination'), '', 4)
        return
      }
      if (options.all) callback(null, addresses)
      else callback(null, addresses[0]!.address, addresses[0]!.family)
    }, () => callback(new Error('Recipe destination unavailable'), '', 4))
  }
}

export interface PublicResource {
  url: string
  bytes: Buffer
  contentType: string
}
export interface PublicFetchOptions {
  signal: AbortSignal
  maxBytes: number
  kind: 'html' | 'image' | 'subtitle' | 'cover'
  timeoutMs?: number
}
export type PublicFetcher = (url: string, options: PublicFetchOptions) => Promise<PublicResource>

const imageTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
const allowedTypes = {
  html: ['text/html', 'application/xhtml+xml'],
  image: imageTypes,
  cover: imageTypes,
  // TikTok serves even its plain WebVTT and JSON tracks as video/mp4.
  // The caller validates the actual text format before using any bytes.
  subtitle: ['text/vtt', 'text/plain', 'application/json', 'application/octet-stream', 'video/mp4'],
}

export function isTikTokCoverHost(host: string) {
  return /^(?:[a-z0-9-]+\.)+(?:tiktokcdn(?:-[a-z]{2})?|tiktok)\.com$/.test(host)
}

export function createPublicFetcher(send = request): PublicFetcher {
  return async (source, options) => {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 8000)])
    let url = publicHttpsUrl(source)
    for (let hop = 0; hop <= 3; hop++) {
      signal.throwIfAborted()
      if (options.kind === 'subtitle' && !/^v\d+-webapp\.tiktok\.com$/.test(url.hostname)) {
        throw new HttpError(400, 'Unsupported subtitle source')
      }
      if (options.kind === 'cover' && !isTikTokCoverHost(url.hostname)) {
        throw new HttpError(400, 'Unsupported cover source')
      }
      const result = await new Promise<PublicResource | { redirect: string }>((resolve, reject) => {
        const req = send(url, {
          method: 'GET', agent: false, lookup: createPublicLookup(), signal,
          headers: { Accept: options.kind === 'image' || options.kind === 'cover' ? 'image/*' : allowedTypes[options.kind].join(','), 'Accept-Encoding': 'identity' },
        }, res => {
          const status = res.statusCode ?? 0
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.destroy()
            resolve({ redirect: res.headers.location })
            return
          }
          const contentType = res.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? ''
          if (status >= 400 && status < 500 && status !== 408) {
            res.destroy()
            reject(new HttpError(status, 'Recipe source unavailable'))
            return
          }
          const supported = allowedTypes[options.kind].includes(contentType)
          if (status !== 200 || !supported || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
            res.destroy()
            reject(new HttpError(424, 'Recipe source unavailable'))
            return
          }
          if (Number(res.headers['content-length']) > options.maxBytes) {
            res.destroy()
            reject(new HttpError(413, 'Recipe source is too large'))
            return
          }
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > options.maxBytes) {
              res.destroy()
              reject(new HttpError(413, 'Recipe source is too large'))
            } else chunks.push(chunk)
          })
          res.on('end', () => resolve({ url: url.href, bytes: Buffer.concat(chunks), contentType }))
          res.on('error', () => reject(new HttpError(424, 'Recipe source unavailable')))
          res.on('aborted', () => reject(new HttpError(424, 'Recipe source interrupted')))
        })
        req.on('error', () => reject(new HttpError(signal.aborted ? 504 : 424, 'Recipe source unavailable')))
        req.end()
      })
      if ('bytes' in result) return result
      url = publicHttpsUrl(result.redirect, url.href)
    }
    throw new HttpError(424, 'Too many recipe source redirects')
  }
}

export const fetchPublicResource = createPublicFetcher()
