import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { app } from 'electron'
import { generate } from 'selfsigned'
import { getAddress } from '@common/utils/nodejs'
import { ACME_RENEW_BEFORE_MS, issueAcmeCertificate, loadAcmeCertificate, setAcmeProgress } from './acme'

const CA_FILE = 'ca.crt'
const CA_KEY_FILE = 'ca.key'
const SERVER_FILE = 'server.crt'
const SERVER_KEY_FILE = 'server.key'
const META_FILE = 'meta.json'

const DAY = 24 * 60 * 60 * 1000
const CA_VALID_DAYS = 3650
// 叶子证书保持一年有效期，快到期时用同一 CA 自动续签，手机端无需重新安装 CA
const SERVER_VALID_DAYS = 365
const RENEW_BEFORE_MS = 30 * DAY

export interface KtvCertificateBundle {
  key: string
  cert: string
  caCert: string
  caCertPath: string
  certDir: string
  caFingerprint: string
  serverFingerprint: string
  caValidTo: number
  serverValidTo: number
  mobileConfig: string
  sans: string
  // 当前实际生效的证书来源：自签 / 用户配置的自定义证书 / Let's Encrypt 自动申请
  source: 'selfsigned' | 'custom' | 'acme'
  certFingerprint: string
  certSubject: string
  certIssuer: string
  certValidTo: number
  certNames: string
  warning: string
}

interface CertMeta {
  version: 1
  sans: string
  caFingerprint: string
}

interface RequiredSans {
  dns: string[]
  ips: string[]
  key: string
}

const getCertDir = () => path.join((global as any).lxDataPath || app.getPath('userData'), 'ktv', 'certs')

const readText = (filePath: string): string | null => {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

const parseCert = (pem: string | null): crypto.X509Certificate | null => {
  if (!pem) return null
  try {
    return new crypto.X509Certificate(pem)
  } catch {
    return null
  }
}

const isUsable = (cert: crypto.X509Certificate | null): boolean => {
  if (!cert) return false
  const validTo = Date.parse(cert.validTo)
  return Number.isFinite(validTo) && validTo > Date.now() + RENEW_BEFORE_MS
}

const isIssuedBy = (leaf: crypto.X509Certificate, ca: crypto.X509Certificate): boolean => {
  try {
    return leaf.checkIssued(ca) && leaf.verify(ca.publicKey)
  } catch {
    return false
  }
}

// 手机通过局域网 IP 访问，证书 SAN 必须覆盖所有当前局域网地址与本机名
const getRequiredSans = (): RequiredSans => {
  const dns = new Set<string>(['localhost'])
  const hostname = (os.hostname() || '').trim().toLowerCase()
  if (hostname && hostname.length <= 63 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(hostname)) {
    dns.add(hostname)
    dns.add(`${hostname}.local`)
  }
  const ips = new Set<string>(['127.0.0.1', '::1'])
  for (const ip of getAddress()) ips.add(ip)
  const dnsList = [...dns].sort()
  const ipList = [...ips].sort()
  return {
    dns: dnsList,
    ips: ipList,
    key: [...dnsList.map(value => `dns:${value}`), ...ipList.map(value => `ip:${value}`)].join('|'),
  }
}

const readMeta = (filePath: string): CertMeta | null => {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || parsed.version != 1) return null
    return parsed as CertMeta
  } catch {
    return null
  }
}

const generateCa = async(): Promise<{ cert: string, key: string }> => {
  const now = Date.now()
  const pems = await generate([
    { name: 'commonName', value: 'LX Music KTV Local CA' },
    { name: 'organizationName', value: 'LX Music' },
  ], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(now - 5 * 60 * 1000),
    notAfterDate: new Date(now + CA_VALID_DAYS * DAY),
    extensions: [
      { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    ],
  })
  return { cert: pems.cert, key: pems.private }
}

const generateServerCert = async(caCert: string, caKey: string, sans: RequiredSans): Promise<{ cert: string, key: string }> => {
  const now = Date.now()
  const altNames = [
    ...sans.dns.map(value => ({ type: 2 as const, value })),
    ...sans.ips.map(ip => ({ type: 7 as const, ip })),
  ]
  const pems = await generate([
    { name: 'commonName', value: 'LX Music KTV' },
    { name: 'organizationName', value: 'LX Music' },
  ], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(now - 5 * 60 * 1000),
    notAfterDate: new Date(now + SERVER_VALID_DAYS * DAY),
    ca: { cert: caCert, key: caKey },
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  })
  return { cert: pems.cert, key: pems.private }
}

const pemToBase64Der = (pem: string) => pem
  .replace(/-----BEGIN [^-]+-----/g, '')
  .replace(/-----END [^-]+-----/g, '')
  .replace(/\s+/g, '')

const uuidFromSeed = (seed: string) => {
  const hex = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

// iOS 描述文件：把 CA 证书包成 .mobileconfig，Safari 下载后可直接到设置里安装
const buildMobileConfig = (caCertPem: string, caFingerprint: string) => {
  const certBase64 = pemToBase64Der(caCertPem)
  const certUuid = uuidFromSeed(`lx-music-ktv-ca-cert:${caFingerprint}`)
  const profileUuid = uuidFromSeed(`lx-music-ktv-ca-profile:${caFingerprint}`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key>
      <string>lx-music-ktv-ca.crt</string>
      <key>PayloadContent</key>
      <data>${certBase64}</data>
      <key>PayloadDescription</key>
      <string>用于信任局域网内 LX Music K歌 服务的 HTTPS 证书</string>
      <key>PayloadDisplayName</key>
      <string>LX Music KTV Local CA</string>
      <key>PayloadIdentifier</key>
      <string>local.lxmusic.ktv.ca.${caFingerprint.replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 16)}</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>${certUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>安装后手机浏览器才会信任 LX Music K歌 的本地 HTTPS 证书</string>
  <key>PayloadDisplayName</key>
  <string>LX Music KTV CA</string>
  <key>PayloadIdentifier</key>
  <string>local.lxmusic.ktv.profile.${caFingerprint.replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 16)}</string>
  <key>PayloadOrganization</key>
  <string>LX Music</string>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${profileUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`
}

let generating: Promise<KtvCertificateBundle> | null = null
// 当前生效的自定义证书叶子节点，用于按最新 publicHost 动态检查域名匹配
let customLeafCert: crypto.X509Certificate | null = null

/**
 * 确保本地 CA 与服务端自签证书可用：
 * - CA 长期有效，保存在数据目录，手机只需安装信任一次；
 * - 服务端证书由 CA 签发，局域网 IP / 主机名变化或临期时自动重签；
 * - 首次启动或重新签发需要一点时间，使用 Promise 合并并发调用。
 */
const buildSelfSignedBundle = async(): Promise<KtvCertificateBundle> => {
  const certDir = getCertDir()
  fs.mkdirSync(certDir, { recursive: true })
  const caCertPath = path.join(certDir, CA_FILE)
  const caKeyPath = path.join(certDir, CA_KEY_FILE)
  const serverCertPath = path.join(certDir, SERVER_FILE)
  const serverKeyPath = path.join(certDir, SERVER_KEY_FILE)
  const metaPath = path.join(certDir, META_FILE)
  const sans = getRequiredSans()

  let caCertPem = readText(caCertPath)
  let caKeyPem = readText(caKeyPath)
  let caX509 = parseCert(caCertPem)
  if (!caCertPem || !caKeyPem || !caX509?.ca || !isUsable(caX509)) {
    const next = await generateCa()
    caCertPem = next.cert
    caKeyPem = next.key
    fs.writeFileSync(caCertPath, caCertPem)
    fs.writeFileSync(caKeyPath, caKeyPem, { mode: 0o600 })
    caX509 = parseCert(caCertPem)
    // CA 换了，旧的服务端证书作废
    fs.rmSync(serverCertPath, { force: true })
    fs.rmSync(serverKeyPath, { force: true })
    fs.rmSync(metaPath, { force: true })
  }
  if (!caX509) throw new Error('本地 CA 证书生成失败')
  const caFingerprint = caX509.fingerprint256

  let serverCertPem = readText(serverCertPath)
  let serverKeyPem = readText(serverKeyPath)
  let serverX509 = parseCert(serverCertPem)
  const meta = readMeta(metaPath)
  const serverValid = !!serverCertPem && !!serverKeyPem && !!serverX509 &&
      isUsable(serverX509) &&
      isIssuedBy(serverX509, caX509) &&
      meta?.sans == sans.key &&
      meta.caFingerprint == caFingerprint
  if (!serverValid) {
    const next = await generateServerCert(caCertPem, caKeyPem, sans)
    serverCertPem = next.cert
    serverKeyPem = next.key
    fs.writeFileSync(serverCertPath, serverCertPem)
    fs.writeFileSync(serverKeyPath, serverKeyPem, { mode: 0o600 })
    fs.writeFileSync(metaPath, JSON.stringify({ version: 1, sans: sans.key, caFingerprint } satisfies CertMeta))
    serverX509 = parseCert(serverCertPem)
  }
  if (!serverX509) throw new Error('服务端证书生成失败')

  return {
    key: serverKeyPem ?? '',
    cert: serverCertPem ?? '',
    caCert: caCertPem,
    caCertPath,
    certDir,
    caFingerprint,
    serverFingerprint: serverX509.fingerprint256,
    caValidTo: Date.parse(caX509.validTo),
    serverValidTo: Date.parse(serverX509.validTo),
    mobileConfig: buildMobileConfig(caCertPem, caFingerprint),
    sans: sans.key,
    source: 'selfsigned',
    certFingerprint: serverX509.fingerprint256,
    certSubject: serverX509.subject,
    certIssuer: serverX509.issuer,
    certValidTo: Date.parse(serverX509.validTo),
    certNames: serverX509.subjectAltName ?? '',
    warning: '',
  }
}

const extractFirstCertPem = (pem: string) => {
  const match = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)
  if (!match) throw new Error('证书文件中没有找到 PEM 证书')
  return match[0]
}

const extractHost = (raw: string) => {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    return url.hostname.replace(/^\[|\]$/g, '')
  } catch {
    return value.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0]
  }
}

const certMatchesHost = (cert: crypto.X509Certificate, host: string): boolean => {
  try {
    // IPv4/IPv6 必须用 checkIP，域名用 checkHost
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return !!cert.checkIP(host)
    return !!cert.checkHost(host)
  } catch {
    return false
  }
}

interface CustomCertificate {
  key: string
  cert: string
  leaf: crypto.X509Certificate
  validTo: number
  warning: string
}

// 加载用户配置的证书与私钥（证书文件可包含完整证书链，私钥支持 PKCS#1/PKCS#8 PEM）
const loadCustomCertificate = (certPath: string, keyPath: string): CustomCertificate => {
  let certPem: string
  try {
    certPem = fs.readFileSync(certPath, 'utf8')
  } catch {
    throw new Error('无法读取证书文件')
  }
  let keyPem: string
  try {
    keyPem = fs.readFileSync(keyPath, 'utf8')
  } catch {
    throw new Error('无法读取私钥文件')
  }
  const leafPem = extractFirstCertPem(certPem)
  let leaf: crypto.X509Certificate
  try {
    leaf = new crypto.X509Certificate(leafPem)
  } catch {
    throw new Error('证书文件格式无效')
  }
  let privateKey: crypto.KeyObject
  try {
    privateKey = crypto.createPrivateKey(keyPem)
  } catch {
    throw new Error('私钥文件格式无效')
  }
  if (!leaf.checkPrivateKey(privateKey)) throw new Error('证书与私钥不匹配')
  const now = Date.now()
  const validFrom = Date.parse(leaf.validFrom)
  const validTo = Date.parse(leaf.validTo)
  if (!Number.isFinite(validTo) || validTo <= now) throw new Error('证书已过期')
  if (Number.isFinite(validFrom) && validFrom > now + 5 * 60 * 1000) throw new Error('证书尚未生效')
  const warning = validTo - now < 14 * DAY ? `证书将在 ${new Date(validTo).toLocaleDateString()} 过期，请及时续期` : ''
  return { key: keyPem, cert: certPem, leaf, validTo, warning }
}

// 公网域名 / 局域网地址与自定义证书不匹配时返回提示（反向代理终止 TLS 时仍建议配置匹配证书，避免误解）
export const getHostMismatchWarning = (publicHost: string): string => {
  const leaf = customLeafCert
  if (!leaf) return ''
  const host = extractHost(publicHost)
  if (host) {
    if (!certMatchesHost(leaf, host)) return `自定义证书不包含 ${host}，手机通过该地址访问时仍会提示证书不受信任`
    return ''
  }
  const lan = getAddress()[0]
  if (lan && !certMatchesHost(leaf, lan)) {
    return `自定义证书不包含本机局域网地址 ${lan}，请配置与证书匹配的公网域名后再用手机访问`
  }
  return ''
}

const isAcmeDomain = (domain: string): boolean => {
  if (!domain) return false
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain) || domain.includes(':')) return false
  const lower = domain.toLowerCase()
  if (lower == 'localhost' || lower.endsWith('.local') || lower.endsWith('.localhost')) return false
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)
}

const readAcmeOptions = () => {
  const rawHost = String(global.lx.appSetting?.['ktv.publicHost'] ?? '').trim()
  const domain = extractHost(rawHost)
  const email = String(global.lx.appSetting?.['ktv.acmeEmail'] ?? '').trim()
  const portRaw = Number(global.lx.appSetting?.['ktv.acmeHttpPort'])
  const httpPort = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : 80
  return { rawHost, domain, email, httpPort }
}

const buildAcmeBundle = (
  base: KtvCertificateBundle,
  cert: { key: string, cert: string, validTo: number },
  warning: string,
): KtvCertificateBundle => {
  const leaf = parseCert(extractFirstCertPem(cert.cert))
  if (!leaf) throw new Error('证书格式无效')
  customLeafCert = leaf
  return {
    ...base,
    key: cert.key,
    cert: cert.cert,
    source: 'acme',
    certFingerprint: leaf.fingerprint256,
    certSubject: leaf.subject,
    certIssuer: leaf.issuer,
    certValidTo: cert.validTo,
    certNames: leaf.subjectAltName ?? '',
    warning,
  }
}

export const ensureCertificates = async(options?: { forceAcme?: boolean }): Promise<KtvCertificateBundle> => {
  if (generating) return await generating
  const task = (async(): Promise<KtvCertificateBundle> => {
    // 自签证书始终保留：自定义证书不可用时回退，同时保留手机端证书安装引导页能力
    const base = await buildSelfSignedBundle()
    const mode = String(global.lx.appSetting?.['ktv.httpsCertMode'] ?? 'selfsigned')
    if (mode == 'acme') {
      const { rawHost, domain, email, httpPort } = readAcmeOptions()
      const challengeType = global.lx.appSetting?.['ktv.acmeChallengeType'] === 'dns-01' ? 'dns-01' : 'http-01'
      if (!isAcmeDomain(domain)) {
        customLeafCert = null
        const reason = `请在「对外域名」填写有效的公网域名（当前：${rawHost || '未填写'}）`
        setAcmeProgress({
          status: 'error',
          stage: 'error',
          percent: 100,
          domain,
          challenge: challengeType,
          waitingDns: false,
          message: 'Let\'s Encrypt 证书申请失败',
          error: reason,
        })
        return {
          ...base,
          warning: `Let's Encrypt 自动申请需要有效的公网域名，${reason}，已回退为本地自签证书`,
        }
      }
      const acmeDir = path.join(base.certDir, 'acme')
      let cached = loadAcmeCertificate(acmeDir, domain)
      let warning = ''
      let warningIsError = false
      if (options?.forceAcme === true || !cached || cached.validTo - Date.now() < ACME_RENEW_BEFORE_MS) {
        // DNS-01 需要人工添加 TXT 记录，只在用户手动点击申请时执行，避免自动启动/续期时阻塞等待
        if (challengeType == 'dns-01' && options?.forceAcme !== true) {
          if (cached) {
            warning = '证书即将到期，请点击「立即申请 / 续期证书」并完成 DNS TXT 验证续期'
          } else {
            customLeafCert = null
            setAcmeProgress({
              status: 'idle',
              stage: 'idle',
              percent: 0,
              domain,
              challenge: 'dns-01',
              dnsRecordName: '',
              dnsRecordValue: '',
              waitingDns: false,
              message: 'DNS-01 验证需要手动添加 TXT 记录，请点击「立即申请 / 续期证书」',
              error: '',
            })
            return {
              ...base,
              warning: '当前为 DNS-01 验证方式，需要点击「立即申请 / 续期证书」并按提示添加 TXT 记录，已暂用本地自签证书',
            }
          }
        } else {
          try {
            cached = await issueAcmeCertificate({ domain, email, httpPort, challengeType, acmeDir })
          } catch (err: any) {
            const reason = err?.message || '网络错误'
            warningIsError = true
            if (cached) {
              warning = `Let's Encrypt 证书自动续期失败（${reason}），暂时继续使用当前证书`
              setAcmeProgress({
                status: 'error',
                stage: 'error',
                percent: 100,
                domain,
                challenge: challengeType,
                waitingDns: false,
                message: 'Let\'s Encrypt 证书续期失败，暂时继续使用当前证书',
                error: reason,
              })
            } else {
              customLeafCert = null
              setAcmeProgress({
                status: 'error',
                stage: 'error',
                percent: 100,
                domain,
                challenge: challengeType,
                waitingDns: false,
                message: 'Let\'s Encrypt 证书申请失败，已回退为本地自签证书',
                error: reason,
              })
              return {
                ...base,
                warning: `Let's Encrypt 证书自动申请失败（${reason}），已回退为本地自签证书`,
              }
            }
          }
        }
      }
      if (!cached) {
        customLeafCert = null
        setAcmeProgress({
          status: 'error',
          stage: 'error',
          percent: 100,
          domain,
          challenge: challengeType,
          waitingDns: false,
          message: 'Let\'s Encrypt 证书不可用，已回退为本地自签证书',
          error: '未获取到可用证书',
        })
        return { ...base, warning: 'Let\'s Encrypt 证书不可用，已回退为本地自签证书' }
      }
      if (!warning && cached.validTo - Date.now() < 14 * DAY) {
        warning = `Let's Encrypt 证书将在 ${new Date(cached.validTo).toLocaleDateString()} 过期，请检查自动续期`
      }
      try {
        const bundle = buildAcmeBundle(base, cached, warning)
        if (!warningIsError) {
          setAcmeProgress({
            status: 'success',
            stage: 'success',
            percent: 100,
            domain,
            challenge: challengeType,
            waitingDns: false,
            message: `Let's Encrypt 证书已就绪，有效期至 ${new Date(cached.validTo).toLocaleDateString()}`,
            error: '',
          })
        }
        return bundle
      } catch (err: any) {
        customLeafCert = null
        const reason = err?.message || '读取失败'
        setAcmeProgress({
          status: 'error',
          stage: 'error',
          percent: 100,
          domain,
          challenge: challengeType,
          waitingDns: false,
          message: 'Let\'s Encrypt 证书不可用，已回退为本地自签证书',
          error: reason,
        })
        return {
          ...base,
          warning: `Let's Encrypt 证书不可用（${reason}），已回退为本地自签证书`,
        }
      }
    }
    if (mode != 'custom') {
      customLeafCert = null
      return base
    }
    const certPath = String(global.lx.appSetting?.['ktv.httpsCertPath'] ?? '').trim()
    const keyPath = String(global.lx.appSetting?.['ktv.httpsKeyPath'] ?? '').trim()
    if (!certPath || !keyPath) {
      customLeafCert = null
      return { ...base, warning: '已选择自定义证书，但未填写证书文件或私钥文件，已回退为本地自签证书' }
    }
    try {
      const custom = loadCustomCertificate(certPath, keyPath)
      customLeafCert = custom.leaf
      return {
        ...base,
        key: custom.key,
        cert: custom.cert,
        source: 'custom',
        certFingerprint: custom.leaf.fingerprint256,
        certSubject: custom.leaf.subject,
        certIssuer: custom.leaf.issuer,
        certValidTo: custom.validTo,
        certNames: custom.leaf.subjectAltName ?? '',
        warning: custom.warning,
      }
    } catch (err: any) {
      customLeafCert = null
      return { ...base, warning: `自定义证书不可用（${err?.message ?? '读取失败'}），已回退为本地自签证书` }
    }
  })()
  generating = task
  try {
    return await task
  } finally {
    // eslint-disable-next-line require-atomic-updates
    generating = null
  }
}

const escapeHtml = (value: string) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

// 手机浏览器打开 HTTP 引导页（此时还不信任自签证书），完成证书安装后再跳转 HTTPS 点歌页
export const renderCertInstallPage = (input: {
  bundle: KtvCertificateBundle
  joinUrl: string
  fixedUrl: string
}): string => {
  const fingerprint = escapeHtml(input.bundle.caFingerprint)
  const joinUrl = escapeHtml(input.joinUrl)
  const fixedUrl = escapeHtml(input.fixedUrl)
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>安装 K歌 证书</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px 16px 40px; font: 15px/1.65 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #1f2328; background: #f5f6f8; }
  h1 { margin: 0 0 8px; font-size: 21px; }
  .lead { margin: 0 0 18px; color: #57606a; font-size: 14px; }
  .card { margin-bottom: 14px; padding: 16px; border-radius: 12px; background: #fff; border: 1px solid #e5e8ec; }
  .card h2 { margin: 0 0 8px; font-size: 16px; }
  .card p { margin: 0 0 8px; color: #57606a; font-size: 14px; }
  ol { margin: 8px 0 12px; padding-left: 20px; color: #3a424b; font-size: 14px; }
  li { margin-bottom: 4px; }
  .btn { display: block; width: 100%; padding: 12px 16px; border-radius: 10px; background: #0f8a4b; color: #fff; text-align: center; text-decoration: none; font-weight: 600; font-size: 16px; }
  .btn.secondary { background: #eef1f4; color: #1f2328; }
  .fingerprint { margin-top: 14px; padding: 10px 12px; border-radius: 8px; background: #eef1f4; color: #57606a; font: 11px/1.5 ui-monospace, Menlo, Consolas, monospace; word-break: break-all; }
  .note { margin-top: 14px; color: #8a9199; font-size: 13px; }
  .done { text-align: center; }
  .done .btn { margin-top: 10px; }
</style>
</head>
<body>
  <h1>LX Music K歌 证书安装</h1>
  <p class="lead">手机浏览器只在 HTTPS 安全连接下才允许使用麦克风。K歌 使用本地自签证书，按下面步骤安装信任一次即可，以后可以长期使用。</p>

  <div class="card">
    <h2>iPhone / iPad（Safari）</h2>
    <a class="btn" href="/ktv/ca.mobileconfig">下载配置描述文件</a>
    <ol>
      <li>点击上方按钮下载描述文件，弹出提示时选择「允许」</li>
      <li>打开「设置」→「通用」→「VPN 与设备管理」，安装「LX Music KTV CA」</li>
      <li>打开「设置」→「通用」→「关于本机」→「证书信任设置」，开启「LX Music KTV CA」完全信任</li>
    </ol>
  </div>

  <div class="card">
    <h2>Android</h2>
    <a class="btn" href="/ktv/ca.crt">下载 CA 证书</a>
    <ol>
      <li>点击上方按钮下载证书文件</li>
      <li>在系统设置中搜索「证书」→「安装 CA 证书」（部分机型在「安全」→「加密与凭据」中）</li>
      <li>选择刚下载的 <code>lx-music-ktv-ca.crt</code> 完成安装（部分机型需先设置锁屏密码）</li>
    </ol>
  </div>

  <div class="card done">
    <h2>安装完成后</h2>
    <p>重新打开点歌页面即可通过 HTTPS 访问，手机也能被选作麦克风。</p>
    <a class="btn" href="${joinUrl}">打开点歌页面</a>
    <a class="btn secondary" href="${fixedUrl}">打开固定点歌地址</a>
  </div>

  <p class="note">安装时可在系统证书详情里核对 CA 证书指纹（SHA-256）：</p>
  <div class="fingerprint">${fingerprint}</div>
</body>
</html>
`
}
