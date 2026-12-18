import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { lookup, resolveTxt } from 'node:dns/promises'
import { session } from 'electron'
import * as acme from 'acme-client'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { sendEvent } from '@main/modules/winMain'

const ACCOUNT_KEY_FILE = 'account.key'
const DOMAIN_KEY_FILE = 'domain.key'
const CERT_FILE = 'fullchain.pem'
const KEY_FILE = 'privkey.pem'
const META_FILE = 'meta.json'

// 证书到期前 30 天内自动续期
export const ACME_RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000
const ACME_TIMEOUT_MS = 120 * 1000
const HTTP_CHALLENGE_PREFIX = '/.well-known/acme-challenge/'
const ACME_DIRECTORY_URL = acme.directory.letsencrypt.production
const ACME_REQUEST_TIMEOUT_MS = 15000

let acmeProgress: LX.Ktv.AcmeProgress = {
  status: 'idle',
  stage: 'idle',
  message: '',
  percent: 0,
  domain: '',
  challenge: '',
  dnsRecordName: '',
  dnsRecordValue: '',
  waitingDns: false,
  error: '',
  updatedAt: 0,
}

let pendingDnsWait: { settle: (error?: Error) => void } | null = null

export const confirmAcmeDnsChallenge = (): { ok: boolean, message: string } => {
  if (!pendingDnsWait) return { ok: false, message: '当前没有等待确认的 DNS 验证' }
  pendingDnsWait.settle()
  return { ok: true, message: '已继续验证' }
}

export const cancelAcmeDnsChallenge = (): { ok: boolean, message: string } => {
  if (!pendingDnsWait) return { ok: false, message: '当前没有正在进行的 DNS 验证申请' }
  pendingDnsWait.settle(new Error('已取消申请'))
  return { ok: true, message: '已取消申请' }
}

export const getAcmeProgress = (): LX.Ktv.AcmeProgress => ({ ...acmeProgress })

// 更新申请进度并实时推送给渲染进程
export const setAcmeProgress = (patch: Partial<LX.Ktv.AcmeProgress>): LX.Ktv.AcmeProgress => {
  acmeProgress = {
    ...acmeProgress,
    ...patch,
    updatedAt: Date.now(),
  }
  sendEvent(KTV_RENDERER_EVENT_NAME.acmeProgress, { ...acmeProgress })
  return { ...acmeProgress }
}

// 将 Let's Encrypt 返回的英文验证错误转换成更直观的中文提示
const formatAcmeIssueError = (raw: string): string => {
  const message = String(raw ?? '').trim()
  if (!message) return '申请失败'
  if (/Timeout during connect/i.test(message)) {
    return `Let's Encrypt 访问域名的 80 端口超时：可能是路由器未把公网 80 端口映射到本机、Windows 防火墙拦截，或宽带运营商封禁了 80 端口；如确认映射无误仍超时，请改用 DNS-01 验证方式（原始信息：${message}）`
  }
  if (/Connection refused/i.test(message)) {
    return `Let's Encrypt 访问 80 端口被拒绝：验证服务未能在公网 80 端口被访问到，请检查端口映射与占用（原始信息：${message}）`
  }
  if (/Invalid response from/i.test(message) && /\b(?:404|403|301|302|500|502|503)\b/.test(message)) {
    return `Let's Encrypt 访问到了 80 端口但返回异常内容：请确认路由器 80 端口转发到了运行本程序的电脑（原始信息：${message}）`
  }
  if (/Incorrect TXT record|no TXT record|TXT record.*not found|DNS problem.*TXT/i.test(message)) {
    return `未检测到正确的 TXT 验证记录：请确认 _acme-challenge 域名已添加正确记录并等待生效后重试（原始信息：${message}）`
  }
  if (/No valid A records|DNS problem|NXDOMAIN|Could not resolve/i.test(message)) {
    return `域名解析异常：请确认域名已正确解析到本机公网 IP（原始信息：${message}）`
  }
  if (/rate ?limit|too many/i.test(message)) {
    return `Let's Encrypt 请求过于频繁，已被临时限流，请稍后再试（原始信息：${message}）`
  }
  return message
}

const formatNetworkError = (error: any): string => {
  const code = String(error?.code ?? '')
  const proxyHint = '请检查网络连接，或在「设置 → 网络」中开启代理后重试'
  if (code == 'ECONNABORTED' || code == 'ETIMEDOUT' || code == 'ESOCKETTIMEDOUT') {
    return `连接 Let's Encrypt 服务器超时，${proxyHint}`
  }
  if (code == 'ENOTFOUND' || code == 'EAI_AGAIN') {
    return `无法解析 Let's Encrypt 服务器域名，${proxyHint}`
  }
  if (code == 'ECONNREFUSED' || code == 'ECONNRESET' || code == 'EPIPE') {
    return `无法连接 Let's Encrypt 服务器，${proxyHint}`
  }
  if (code && /CERT|SSL|TLS/i.test(code)) {
    return `与 Let's Encrypt 服务器建立安全连接失败（${code}）`
  }
  return `连接 Let's Encrypt 服务器失败（${error?.message || code || '网络错误'}），${proxyHint}`
}

// acme-client 自带的 axios 拦截器在网络错误（无 response）时会误报读取 config 失败，
// 这里包装其 rejected 处理器，把这类错误转换成可读的提示；同时限制请求超时与重试次数
const patchAcmeAxios = () => {
  const defaults = acme.axios.defaults as any
  defaults.timeout = ACME_REQUEST_TIMEOUT_MS
  if (defaults.acmeSettings) defaults.acmeSettings.retryMaxAttempts = 1
  const handlers = (acme.axios.interceptors.response as any).handlers
  const handler = handlers?.[0]
  if (!handler || typeof handler.rejected != 'function' || handler.__lxPatched) return
  const originalRejected = handler.rejected
  handler.rejected = async(error: any) => {
    try {
      return await originalRejected(error)
    } catch (err: any) {
      if (err instanceof TypeError && !error?.response) throw new Error(formatNetworkError(error))
      throw err
    }
  }
  handler.__lxPatched = true
}

type ProxySource = 'app' | 'env' | 'system'

interface HttpProxyConfig {
  host: string
  port: number
  source: ProxySource
}

const parseSystemProxy = (value: string): HttpProxyConfig | null => {
  for (const part of String(value ?? '').split(';')) {
    const match = /^(?:PROXY|HTTP|HTTPS)\s+(\S+)/i.exec(part.trim())
    if (!match) continue
    const hostPort = match[1]
    const index = hostPort.lastIndexOf(':')
    if (index <= 0) continue
    const host = hostPort.slice(0, index).replace(/^\[|\]$/g, '')
    const port = Number(hostPort.slice(index + 1))
    if (host && Number.isInteger(port) && port > 0 && port <= 65535) return { host, port, source: 'system' }
  }
  return null
}

const resolveEnvProxy = (): HttpProxyConfig | null => {
  const raw = [
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
  ].find(Boolean) ?? ''
  if (!raw) return null
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`)
    const port = Number(url.port) || (url.protocol == 'https:' ? 443 : 80)
    return url.hostname ? { host: url.hostname, port, source: 'env' } : null
  } catch {
    return null
  }
}

const resolveAcmeProxy = async(): Promise<HttpProxyConfig | null> => {
  const setting = global.lx?.appSetting
  if (setting?.['network.proxy.enable'] && setting['network.proxy.host']) {
    const host = String(setting['network.proxy.host']).trim()
    const port = Number(setting['network.proxy.port'] || '80')
    if (host && Number.isInteger(port) && port > 0 && port <= 65535) return { host, port, source: 'app' }
  }
  const envProxy = resolveEnvProxy()
  if (envProxy) return envProxy
  try {
    const resolved = await session.defaultSession.resolveProxy(ACME_DIRECTORY_URL)
    return parseSystemProxy(resolved)
  } catch {}
  return null
}

const applyAcmeProxy = async(): Promise<HttpProxyConfig | null> => {
  const defaults = acme.axios.defaults as any
  const proxy = await resolveAcmeProxy()
  if (proxy) {
    defaults.proxy = { host: proxy.host, port: proxy.port, protocol: 'http' }
  } else {
    delete defaults.proxy
  }
  return proxy
}

export interface AcmeCertificate {
  key: string
  cert: string
  domain: string
  issuedAt: number
  validTo: number
}

interface AcmeMeta {
  version: 1
  domain: string
  email: string
  issuedAt: number
  validTo: number
}

const readText = (filePath: string): string => {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

const readBuffer = (filePath: string): Buffer | null => {
  try {
    return fs.readFileSync(filePath)
  } catch {
    return null
  }
}

const extractFirstCertPem = (pem: string) => {
  const match = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)
  if (!match) throw new Error('证书文件中没有找到 PEM 证书')
  return match[0]
}

const isValidPrivateKey = (data: Buffer | string) => {
  try {
    crypto.createPrivateKey(data)
    return true
  } catch {
    return false
  }
}

const readMeta = (acmeDir: string): AcmeMeta | null => {
  try {
    const parsed = JSON.parse(readText(path.join(acmeDir, META_FILE)))
    if (!parsed || parsed.version != 1 || typeof parsed.domain != 'string') return null
    return parsed as AcmeMeta
  } catch {
    return null
  }
}

// 读取本地缓存的 Let's Encrypt 证书，域名不匹配、私钥不匹配或已过期时返回 null
export const loadAcmeCertificate = (acmeDir: string, domain: string): AcmeCertificate | null => {
  const meta = readMeta(acmeDir)
  if (!meta || meta.domain.toLowerCase() != domain.toLowerCase()) return null
  const cert = readText(path.join(acmeDir, CERT_FILE))
  const key = readText(path.join(acmeDir, KEY_FILE))
  if (!cert || !key) return null
  try {
    const leaf = new crypto.X509Certificate(extractFirstCertPem(cert))
    const privateKey = crypto.createPrivateKey(key)
    if (!leaf.checkPrivateKey(privateKey)) return null
    if (!leaf.checkHost(domain)) return null
    const now = Date.now()
    const validFrom = Date.parse(leaf.validFrom)
    const validTo = Date.parse(leaf.validTo)
    if (!Number.isFinite(validTo) || validTo <= now) return null
    if (Number.isFinite(validFrom) && validFrom > now + 5 * 60 * 1000) return null
    return {
      key,
      cert,
      domain,
      issuedAt: Number(meta.issuedAt) || validFrom || now,
      validTo,
    }
  } catch {
    return null
  }
}

const listenChallengeServer = async(server: http.Server, httpPort: number) => new Promise<void>((resolve, reject) => {
  const cleanup = () => {
    server.removeListener('listening', onListening)
    server.removeListener('error', onError)
  }
  const onListening = () => {
    cleanup()
    resolve()
  }
  const onError = (err: any) => {
    cleanup()
    if (err?.code == 'EADDRINUSE') {
      reject(new Error(`HTTP 验证端口 ${httpPort} 已被占用，请更换验证端口并同步修改路由器端口映射`))
    } else if (err?.code == 'EACCES') {
      reject(new Error(`没有权限监听 HTTP 验证端口 ${httpPort}`))
    } else {
      reject(new Error(err?.message ?? 'HTTP 验证服务启动失败'))
    }
  }
  server.once('listening', onListening)
  server.once('error', onError)
  server.listen(httpPort, '0.0.0.0')
})

const closeChallengeServer = async(server: http.Server): Promise<void> => {
  await new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    try {
      // 保持长连接会阻止 close 回调，主动清理空闲连接
      const anyServer = server as any
      if (typeof anyServer.closeIdleConnections == 'function') anyServer.closeIdleConnections()
      if (typeof anyServer.closeAllConnections == 'function') anyServer.closeAllConnections()
      server.close(done)
    } catch {
      done()
    }
    const timer = setTimeout(done, 1500)
    timer.unref?.()
  })
}

const waitForDnsChallenge = async(recordName: string, recordValue: string, isStopped: () => boolean): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let pollTimer: NodeJS.Timeout | null = null
    const settle = (error?: Error) => {
      if (settled) return
      settled = true
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (pendingDnsWait?.settle === settle) pendingDnsWait = null
      if (!isStopped() && !error) {
        setAcmeProgress({
          status: 'running',
          stage: 'validating',
          percent: 60,
          waitingDns: false,
          message: '已确认 DNS 记录，正在等待 Let\'s Encrypt 验证…',
        })
      }
      if (error) reject(error)
      else resolve()
    }
    pendingDnsWait = { settle }
    // 自动轮询 TXT 记录，检测到后无需手动点确认也能继续
    pollTimer = setInterval(() => {
      if (settled) return
      void resolveTxt(recordName).then(records => {
        if (settled) return
        const values = records.map(chunks => chunks.join(''))
        if (values.includes(recordValue)) settle()
      }).catch(() => {})
    }, 5000)
    pollTimer.unref?.()
  })
}

/**
 * 通过 Let's Encrypt ACME 自动申请（或续期）域名证书：
 * 1. 本地临时监听 HTTP 验证端口，响应 /.well-known/acme-challenge/<token>
 * 2. 使用已保存的账户私钥注册/复用 ACME 账户
 * 3. 生成域名私钥与 CSR，完成 HTTP-01 验证并下载完整证书链
 */
export const issueAcmeCertificate = async(options: {
  domain: string
  email: string
  httpPort: number
  challengeType: 'http-01' | 'dns-01'
  acmeDir: string
}): Promise<AcmeCertificate> => {
  try {
    const cert = await runAcmeIssuance(options)
    setAcmeProgress({
      status: 'success',
      stage: 'success',
      percent: 100,
      domain: options.domain,
      challenge: options.challengeType,
      waitingDns: false,
      message: `Let's Encrypt 证书已就绪，有效期至 ${new Date(cert.validTo).toLocaleDateString()}`,
      error: '',
    })
    return cert
  } catch (err: any) {
    const reason = formatAcmeIssueError(err?.message || '申请失败')
    setAcmeProgress({
      status: 'error',
      stage: 'error',
      percent: 100,
      domain: options.domain,
      challenge: options.challengeType,
      waitingDns: false,
      message: 'Let\'s Encrypt 证书申请失败',
      error: reason,
    })
    throw new Error(reason)
  }
}

const runAcmeIssuance = async(options: {
  domain: string
  email: string
  httpPort: number
  challengeType: 'http-01' | 'dns-01'
  acmeDir: string
}): Promise<AcmeCertificate> => {
  const { domain, email, httpPort, challengeType, acmeDir } = options
  const isDnsChallenge = challengeType == 'dns-01'
  fs.mkdirSync(acmeDir, { recursive: true })
  patchAcmeAxios()
  setAcmeProgress({
    status: 'running',
    stage: 'preparing',
    percent: 5,
    domain,
    challenge: challengeType,
    dnsRecordName: '',
    dnsRecordValue: '',
    waitingDns: false,
    message: '正在准备申请（生成密钥与证书请求）…',
    error: '',
  })
  await applyAcmeProxy()

  const accountKeyPath = path.join(acmeDir, ACCOUNT_KEY_FILE)
  let accountKey = readBuffer(accountKeyPath)
  if (!accountKey || !isValidPrivateKey(accountKey)) {
    accountKey = Buffer.from(await acme.crypto.createPrivateKey(2048))
    fs.writeFileSync(accountKeyPath, accountKey, { mode: 0o600 })
  }

  const domainKeyPath = path.join(acmeDir, DOMAIN_KEY_FILE)
  let domainKey = readBuffer(domainKeyPath)
  if (!domainKey || !isValidPrivateKey(domainKey)) {
    domainKey = Buffer.from(await acme.crypto.createPrivateKey(2048))
    fs.writeFileSync(domainKeyPath, domainKey, { mode: 0o600 })
  }

  const [, csr] = await acme.crypto.createCsr({ commonName: domain, altNames: [domain] }, domainKey)

  const tokens = new Map<string, string>()
  let challengeServer: http.Server | null = null
  if (!isDnsChallenge) {
    challengeServer = http.createServer((req, res) => {
      const pathname = (req.url ?? '/').split('?')[0]
      if (req.method == 'GET' && pathname.startsWith(HTTP_CHALLENGE_PREFIX)) {
        let token = ''
        try {
          token = decodeURIComponent(pathname.slice(HTTP_CHALLENGE_PREFIX.length))
        } catch {}
        const value = token ? tokens.get(token) : ''
        if (value) {
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          res.end(value)
          return
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
    })
    await listenChallengeServer(challengeServer, httpPort)
  }
  setAcmeProgress({
    status: 'running',
    stage: 'connecting',
    percent: 15,
    domain,
    challenge: challengeType,
    message: '正在连接 Let\'s Encrypt 服务器并创建证书订单…',
  })
  let timeoutTimer: NodeJS.Timeout | null = null
  // 本次申请已结束（超时/失败/完成）后，忽略 acme-client 后续异步回调，避免把失败状态覆盖回进行中
  let finished = false
  try {
    const client = new acme.Client({
      directoryUrl: ACME_DIRECTORY_URL,
      accountKey,
      backoffAttempts: 6,
      backoffMin: 1000,
      backoffMax: 4000,
    })
    const timeoutMs = isDnsChallenge ? 10 * 60 * 1000 : ACME_TIMEOUT_MS
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        reject(new Error(isDnsChallenge
          ? '等待 DNS 验证确认超时，请重新点击「立即申请 / 续期证书」'
          : '申请超时：可能是 Let\'s Encrypt 无法从外网访问公网 80 端口（常见于运营商封禁 80 端口或端口映射未生效），请改用 DNS-01 验证方式重试'))
      }, timeoutMs)
      timeoutTimer.unref?.()
    })
    const certResult = await Promise.race([
      client.auto({
        csr,
        email: email || undefined,
        termsOfServiceAgreed: true,
        challengePriority: [challengeType],
        // 家庭网络内未必能通过公网域名回访自己，跳过本地预校验，直接交给 Let's Encrypt 验证
        skipChallengeVerification: true,
        challengeCreateFn: async(authz, challenge, keyAuthorization) => {
          if (challenge.type == 'dns-01') {
            const idValue = authz.identifier?.value || domain
            const recordName = `_acme-challenge.${idValue}`
            if (!finished) {
              setAcmeProgress({
                status: 'running',
                stage: 'dns-01',
                percent: 45,
                domain,
                challenge: 'dns-01',
                dnsRecordName: recordName,
                dnsRecordValue: keyAuthorization,
                waitingDns: true,
                message: `请添加 TXT 记录 ${recordName} = ${keyAuthorization}，添加后点击「我已添加解析，继续验证」`,
              })
            }
            await waitForDnsChallenge(recordName, keyAuthorization, () => finished)
            return
          }
          tokens.set(challenge.token, keyAuthorization)
          if (!finished) {
            setAcmeProgress({
              status: 'running',
              stage: 'validating',
              percent: 45,
              domain,
              challenge: 'http-01',
              message: `正在进行 HTTP-01 域名验证（${httpPort} 端口），等待 Let's Encrypt 回访…`,
            })
          }
        },
        challengeRemoveFn: async(authz, challenge) => {
          tokens.delete(challenge.token)
          if (challenge.type == 'dns-01' && pendingDnsWait) {
            pendingDnsWait.settle()
          }
        },
      }),
      timeoutPromise,
    ])
    const cert = (Buffer.isBuffer(certResult) ? certResult.toString('utf8') : String(certResult)).trim() + '\n'
    const leaf = new crypto.X509Certificate(extractFirstCertPem(cert))
    if (!leaf.checkPrivateKey(crypto.createPrivateKey(domainKey))) throw new Error('新证书与私钥不匹配')
    if (!leaf.checkHost(domain)) throw new Error(`新证书不包含域名 ${domain}`)
    const validTo = Date.parse(leaf.validTo)
    const issuedAt = Date.now()
    setAcmeProgress({
      status: 'running',
      stage: 'issuing',
      percent: 90,
      domain,
      message: '证书签发成功，正在保存证书文件…',
    })
    fs.writeFileSync(path.join(acmeDir, CERT_FILE), cert)
    fs.writeFileSync(path.join(acmeDir, KEY_FILE), domainKey.toString('utf8'), { mode: 0o600 })
    const meta: AcmeMeta = {
      version: 1,
      domain,
      email,
      issuedAt,
      validTo,
    }
    fs.writeFileSync(path.join(acmeDir, META_FILE), JSON.stringify(meta))
    return {
      key: domainKey.toString('utf8'),
      cert,
      domain,
      issuedAt,
      validTo,
    }
  } finally {
    finished = true
    if (pendingDnsWait) pendingDnsWait.settle(new Error('申请已取消或已超时'))
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (challengeServer) await closeChallengeServer(challengeServer)
  }
}

const extractAcmeHost = (raw: string): string => {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    return url.hostname.replace(/^\[|\]$/g, '')
  } catch {
    return value.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0]
  }
}

const isValidAcmeDomain = (domain: string): boolean => {
  if (!domain) return false
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain) || domain.includes(':')) return false
  const lower = domain.toLowerCase()
  if (lower == 'localhost' || lower.endsWith('.local') || lower.endsWith('.localhost')) return false
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)
}

const isPrivateAddress = (address: string): boolean => {
  if (/^10\./.test(address) || /^127\./.test(address) || /^192\.168\./.test(address)) return true
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(address)) return true
  if (/^169\.254\./.test(address)) return true
  const lower = address.toLowerCase()
  if (lower == '::1' || lower == '::') return true
  if (/^f[cd][0-9a-f]{2}:/.test(lower) || /^fe80:/.test(lower)) return true
  return false
}

const httpRequestText = async(options: {
  host: string
  port: number
  path: string
  timeout?: number
  hostHeader?: string
}): Promise<{ status: number, body: string }> => {
  return await new Promise((resolve, reject) => {
    const req = http.request({
      host: options.host,
      port: options.port,
      path: options.path,
      method: 'GET',
      timeout: options.timeout ?? 5000,
      headers: options.hostHeader ? { Host: options.hostHeader } : undefined,
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        if (body.length < 2048) body += chunk
      })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body }) })
    })
    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * 申请前自检：在不真正下单申请的情况下逐项检查域名、DNS、本机验证端口、
 * 公网 80 端口回访以及 Let's Encrypt 服务器连通性，帮助提前定位问题
 */
export const runAcmePreflight = async(options: {
  publicHost: string
  email: string
  httpPort: number
  challengeType: 'http-01' | 'dns-01'
}): Promise<LX.Ktv.AcmePreflightResult> => {
  const items: LX.Ktv.DiagnoseItem[] = []
  const push = (item: LX.Ktv.DiagnoseItem) => { items.push(item) }
  const rawHost = String(options.publicHost ?? '').trim()
  const email = String(options.email ?? '').trim()
  const httpPort = options.httpPort
  const challengeType = options.challengeType == 'dns-01' ? 'dns-01' : 'http-01'
  const domain = extractAcmeHost(rawHost)
  const domainValid = isValidAcmeDomain(domain)

  if (!domainValid) {
    push({
      id: 'acmeDomain',
      label: '对外域名',
      status: 'error',
      detail: rawHost ? `当前对外地址「${rawHost}」不是可用于 Let's Encrypt 的域名` : '尚未填写对外域名',
      suggestion: '请填写已解析到本机公网 IP 的域名，例如 https://mingmingcc.cc；不要填写 IP 或 localhost',
    })
  } else {
    push({
      id: 'acmeDomain',
      label: '对外域名',
      status: 'ok',
      detail: challengeType == 'dns-01'
        ? `${domain}（使用 DNS-01 验证，无需开放 80 端口）`
        : `${domain}（HTTP 验证固定使用公网 80 端口，与对外地址中的端口无关）`,
    })
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      push({
        id: 'acmeEmail',
        label: '账户邮箱',
        status: 'warn',
        detail: `邮箱格式可能无效：${email}`,
        suggestion: '可以留空，或填写正确的邮箱地址',
      })
    }
  }
  push({
    id: 'acmeChallengeMode',
    label: '验证方式',
    status: 'ok',
    detail: challengeType == 'dns-01'
      ? 'DNS-01：申请时按提示在域名 DNS 服务商添加一条 TXT 记录，无需开放公网 80 端口'
      : `HTTP-01：需要公网 80 端口能够访问到本机 ${httpPort} 端口`,
  })

  let resolvedIps: string[] = []
  if (domainValid) {
    try {
      const list = await lookup(domain, { all: true })
      resolvedIps = [...new Set(list.map(item => item.address))]
    } catch {}
    if (!resolvedIps.length) {
      push({
        id: 'acmeDns',
        label: '域名解析',
        status: 'error',
        detail: `${domain} 解析失败，未查询到 A/AAAA 记录`,
        suggestion: '请检查域名 DNS 解析是否生效、DDNS 是否指向当前公网 IP',
      })
    } else {
      const privateIps = resolvedIps.filter(isPrivateAddress)
      const publicIps = resolvedIps.filter(ip => !isPrivateAddress(ip))
      const hasIpv4 = publicIps.some(ip => !ip.includes(':'))
      if (!publicIps.length) {
        push({
          id: 'acmeDns',
          label: '域名解析',
          status: 'error',
          detail: `${domain} 解析到内网/本机地址：${resolvedIps.join('、')}`,
          suggestion: 'Let\'s Encrypt 无法访问内网地址，请把域名解析到本机公网 IP',
        })
      } else if (!hasIpv4) {
        push({
          id: 'acmeDns',
          label: '域名解析',
          status: 'warn',
          detail: `${domain} 仅解析到 IPv6 地址：${publicIps.join('、')}`,
          suggestion: '请确认公网 IPv6 可访问并已放行端口，否则建议添加 A 记录指向公网 IPv4',
        })
      } else {
        push({
          id: 'acmeDns',
          label: '域名解析',
          status: 'ok',
          detail: `${domain} 解析到 ${publicIps.join('、')}${privateIps.length ? `（另有内网地址 ${privateIps.join('、')}）` : ''}`,
        })
      }
    }
  }

  if (challengeType == 'http-01') {
    const token = crypto.randomBytes(12).toString('hex')
    const challengePath = `${HTTP_CHALLENGE_PREFIX}${token}`
    let challengeServer: http.Server | null = null
    try {
      const server = http.createServer((req, res) => {
        const pathname = (req.url ?? '/').split('?')[0]
        if (pathname == challengePath) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(token)
          return
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not Found')
      })
      await listenChallengeServer(server, httpPort)
      challengeServer = server
      let localOk = false
      try {
        const localRes = await httpRequestText({ host: '127.0.0.1', port: httpPort, path: challengePath, timeout: 3000 })
        localOk = localRes.status == 200 && localRes.body.trim() == token
      } catch {}
      if (localOk) {
        push({
          id: 'acmeLocalPort',
          label: '本机验证端口',
          status: 'ok',
          detail: `本机 ${httpPort} 端口可以正常监听并响应 HTTP 验证请求`,
        })
      } else {
        push({
          id: 'acmeLocalPort',
          label: '本机验证端口',
          status: 'error',
          detail: `本机 ${httpPort} 端口监听成功，但本地访问验证响应失败`,
          suggestion: '请检查本机防火墙或安全软件是否拦截了本地请求',
        })
      }

      const publicIp = resolvedIps.find(ip => !ip.includes(':') && !isPrivateAddress(ip)) ??
      resolvedIps.find(ip => !isPrivateAddress(ip))
      if (domainValid && publicIp) {
        try {
          const publicRes = await httpRequestText({
            host: publicIp,
            port: 80,
            path: challengePath,
            timeout: 4000,
            hostHeader: domain,
          })
          if (publicRes.status == 200 && publicRes.body.trim() == token) {
            push({
              id: 'acmePublicPort',
              label: '公网 80 端口',
              status: 'warn',
              detail: `本机访问 ${domain}:80 成功，但这只说明本机网络回环可达，无法证明 Let's Encrypt 从外网能连入`,
              suggestion: '如果申请时仍提示超时或连接失败，多为宽带运营商封禁了公网 80 端口，请改用 DNS-01 验证方式',
            })
          } else {
            push({
              id: 'acmePublicPort',
              label: '公网 80 端口',
              status: 'error',
              detail: `访问 ${domain}:80 返回了其他内容（HTTP ${publicRes.status}）`,
              suggestion: `路由器公网 80 端口可能转发到了其他设备或服务，请改为转发到本机 ${httpPort} 端口`,
            })
          }
        } catch (err: any) {
          const code = err?.code || err?.message || '连接失败'
          push({
            id: 'acmePublicPort',
            label: '公网 80 端口',
            status: 'warn',
            detail: `从本机无法访问 ${domain}:80（${code}）；可能是路由器未映射公网 80 端口、路由器不支持回环访问，或宽带运营商封禁了 80 端口`,
            suggestion: `请确认路由器已把公网 TCP 80 映射到本机 ${httpPort} 端口并在 Windows 防火墙放行；申请时可用手机 4G/5G 访问 http://${domain}/ 或外部端口检测工具验证`,
          })
        }
      }
    } catch (err: any) {
      push({
        id: 'acmeLocalPort',
        label: '本机验证端口',
        status: 'error',
        detail: err?.message || `无法监听本机 ${httpPort} 端口`,
        suggestion: `请关闭占用 ${httpPort} 端口的程序，或在设置中更换验证端口并同步修改路由器 80 端口映射`,
      })
    } finally {
      if (challengeServer) await closeChallengeServer(challengeServer)
    }
  }

  patchAcmeAxios()
  const proxy = await applyAcmeProxy()
  const proxyText = proxy
    ? `通过${proxy.source == 'app' ? '应用内代理' : proxy.source == 'env' ? '环境变量代理' : '系统代理'} ${proxy.host}:${proxy.port}`
    : '直连'
  try {
    const startedAt = Date.now()
    const res = await acme.axios.get(ACME_DIRECTORY_URL, { timeout: 8000 })
    if (res.status == 200) {
      push({
        id: 'acmeApi',
        label: "Let's Encrypt 服务",
        status: 'ok',
        detail: `连接成功（${Date.now() - startedAt}ms，${proxyText}）`,
      })
    } else {
      push({
        id: 'acmeApi',
        label: "Let's Encrypt 服务",
        status: 'error',
        detail: `连接返回 HTTP ${res.status}（${proxyText}）`,
        suggestion: '请检查网络，或在「设置 → 网络」中开启代理后重试',
      })
    }
  } catch (err: any) {
    const message = err?.message || '连接失败'
    push({
      id: 'acmeApi',
      label: "Let's Encrypt 服务",
      status: 'error',
      detail: `${message}（${proxyText}）`,
      suggestion: '请检查网络连接；如国内网络无法访问 Let\'s Encrypt，请在「设置 → 网络」开启代理后重试',
    })
  }

  return {
    ok: items.every(item => item.status != 'error'),
    items,
    at: Date.now(),
  }
}
