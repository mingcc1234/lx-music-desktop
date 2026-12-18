import crypto from 'node:crypto'
import zlib from 'node:zlib'

// 极简 APK 打包与签名工具：读取模板 APK，替换内置配置资源，重建 ZIP 并生成 v1 + v2 签名。
// 只依赖 Node 内置模块，运行时不依赖 Android SDK / Java。

export interface ApkSignOptions {
  privateKeyPem: string
  certificatePem: string
}

interface ZipTemplateEntry {
  name: string
  method: number
  data: Buffer
}

const SIG_V2_BLOCK_ID = 0x7109871a
const SIG_V2_ALG_RSA_PKCS1_SHA256 = 0x0103
const APK_SIG_BLOCK_MAGIC = Buffer.from('APK Sig Block 42', 'ascii')

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

const crc32 = (data: Buffer): number => {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const getDosTimeDate = (date = new Date()) => {
  const year = Math.max(1980, date.getFullYear())
  return {
    time: ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f),
  }
}

const parseZipEntries = (zip: Buffer): ZipTemplateEntry[] => {
  // 从尾部查找 EOCD
  const minEocdOffset = Math.max(0, zip.length - 65557)
  let eocdOffset = -1
  for (let i = zip.length - 22; i >= minEocdOffset; i--) {
    if (zip.readUInt32LE(i) == 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('模板 APK 格式无效')
  const entryCount = zip.readUInt16LE(eocdOffset + 10)
  const cdOffset = zip.readUInt32LE(eocdOffset + 16)
  const entries: ZipTemplateEntry[] = []
  let offset = cdOffset
  for (let i = 0; i < entryCount; i++) {
    if (zip.readUInt32LE(offset) != 0x02014b50) throw new Error('模板 APK 中央目录损坏')
    const method = zip.readUInt16LE(offset + 10)
    const compSize = zip.readUInt32LE(offset + 20)
    const nameLen = zip.readUInt16LE(offset + 28)
    const extraLen = zip.readUInt16LE(offset + 30)
    const commentLen = zip.readUInt16LE(offset + 32)
    const localOffset = zip.readUInt32LE(offset + 42)
    const name = zip.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    const localNameLen = zip.readUInt16LE(localOffset + 26)
    const localExtraLen = zip.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const raw = zip.subarray(dataStart, dataStart + compSize)
    let data: Buffer
    if (method == 0) data = Buffer.from(raw)
    else if (method == 8) data = zlib.inflateRawSync(raw)
    else throw new Error(`模板 APK 使用了不支持的压缩方式：${method}`)
    entries.push({ name, method, data })
    offset += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

interface BuiltEntry {
  name: string
  method: number
  data: Buffer
  compressed: Buffer
  crc: number
}

const buildEntry = (name: string, data: Buffer, method: number): BuiltEntry => {
  const compressed = method == 0 ? data : zlib.deflateRawSync(data, { level: 9 })
  return { name, method, data, compressed, crc: crc32(data) }
}

const createZipSections = (entries: BuiltEntry[]) => {
  const { time, date } = getDosTimeDate()
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const useStored = entry.method == 0
    // 存储型条目（resources.arsc / 图片等）需要 4 字节对齐，通过本地 extra 字段填充
    let extra = Buffer.alloc(0)
    if (useStored) {
      const padding = (4 - ((offset + 30 + nameBuf.length) % 4)) % 4
      if (padding) extra = Buffer.alloc(padding)
    }
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(useStored ? 0 : 8, 8)
    localHeader.writeUInt16LE(time, 10)
    localHeader.writeUInt16LE(date, 12)
    localHeader.writeUInt32LE(entry.crc, 14)
    localHeader.writeUInt32LE(entry.compressed.length, 18)
    localHeader.writeUInt32LE(entry.data.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(extra.length, 28)
    localParts.push(localHeader, nameBuf, extra, entry.compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(0x031e, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(useStored ? 0 : 8, 10)
    centralHeader.writeUInt16LE(time, 12)
    centralHeader.writeUInt16LE(date, 14)
    centralHeader.writeUInt32LE(entry.crc, 16)
    centralHeader.writeUInt32LE(entry.compressed.length, 20)
    centralHeader.writeUInt32LE(entry.data.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, nameBuf)

    offset += localHeader.length + nameBuf.length + extra.length + entry.compressed.length
  }

  const entriesBuffer = Buffer.concat(localParts)
  const centralDirBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirBuffer.length, 12)
  eocd.writeUInt32LE(entriesBuffer.length, 16)
  eocd.writeUInt16LE(0, 20)
  return { entriesBuffer, centralDirBuffer, eocd }
}

/* ---------- DER / PKCS#7 ---------- */

const derLength = (len: number): Buffer => {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let value = len
  while (value > 0) {
    bytes.unshift(value & 0xff)
    value = Math.floor(value / 256)
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

const derTlv = (tag: number, content: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), derLength(content.length), content])

const derSeq = (...items: Buffer[]): Buffer => derTlv(0x30, Buffer.concat(items))
const derSet = (...items: Buffer[]): Buffer => derTlv(0x31, Buffer.concat(items))
const derNull = (): Buffer => Buffer.from([0x05, 0x00])
const derOctetString = (data: Buffer): Buffer => derTlv(0x04, data)

const derInt = (data: Buffer): Buffer => {
  let bytes = data
  while (bytes.length > 1 && bytes[0] == 0 && (bytes[1] & 0x80) == 0) bytes = bytes.subarray(1)
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes])
  return derTlv(0x02, bytes)
}

const derOid = (oid: string): Buffer => {
  const parts = oid.split('.').map(Number)
  const bytes: number[] = [parts[0] * 40 + parts[1]]
  for (let i = 2; i < parts.length; i++) {
    let value = parts[i]
    const stack: number[] = [value & 0x7f]
    value = Math.floor(value / 128)
    while (value > 0) {
      stack.unshift((value & 0x7f) | 0x80)
      value = Math.floor(value / 128)
    }
    bytes.push(...stack)
  }
  return derTlv(0x06, Buffer.from(bytes))
}

const OID_SHA256 = '2.16.840.1.101.3.4.2.1'
const OID_RSA = '1.2.840.113549.1.1.1'
const OID_DATA = '1.2.840.113549.1.7.1'
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2'

const derAlgorithm = (oid: string) => derSeq(derOid(oid), derNull())

// 解析证书 DER：读取 TBSCertificate 的 serialNumber 与 issuer 原始 TLV（PKCS#7 签名者信息需要）
const parseCertificateIssuerAndSerial = (certDer: Buffer) => {
  const readTlv = (buf: Buffer, offset: number) => {
    const tag = buf[offset]
    let len = buf[offset + 1]
    let headerLen = 2
    if (len & 0x80) {
      const count = len & 0x7f
      len = 0
      for (let i = 0; i < count; i++) len = len * 256 + buf[offset + 2 + i]
      headerLen = 2 + count
    }
    return { tag, start: offset, headerLen, contentLength: len, totalLength: headerLen + len, raw: buf.subarray(offset, offset + headerLen + len) }
  }
  const cert = readTlv(certDer, 0)
  const tbs = readTlv(certDer, cert.headerLen)
  let cursor = tbs.start + tbs.headerLen
  const tbsEnd = tbs.start + tbs.totalLength
  let serial: Buffer | null = null
  let issuer: Buffer | null = null
  let seenSerial = false
  let seenSignature = false
  while (cursor < tbsEnd) {
    const node = readTlv(certDer, cursor)
    if (!seenSerial) {
      if (node.tag == 0x02) {
        serial = node.raw
        seenSerial = true
      }
    } else if (!seenSignature) {
      // serialNumber 之后第一个 SEQUENCE 为 signature AlgorithmIdentifier
      if (node.tag == 0x30) seenSignature = true
    } else if (node.tag == 0x30) {
      // 下一个 SEQUENCE 为 issuer Name
      issuer = node.raw
      break
    }
    cursor += node.totalLength
  }
  if (!serial || !issuer) throw new Error('无法解析签名证书')
  return { serial, issuer }
}

const buildPkcs7Signature = (certSf: Buffer, privateKeyPem: string, certDer: Buffer): Buffer => {
  const { serial, issuer } = parseCertificateIssuerAndSerial(certDer)
  const signature = crypto.sign('sha256', certSf, privateKeyPem)
  const signerInfo = derSeq(
    derInt(Buffer.from([1])),
    derSeq(issuer, serial),
    derAlgorithm(OID_SHA256),
    derAlgorithm(OID_RSA),
    derOctetString(signature),
  )
  const signedData = derSeq(
    derInt(Buffer.from([1])),
    derSet(derAlgorithm(OID_SHA256)),
    derSeq(derOid(OID_DATA), derTlv(0xa0, derOctetString(certSf))),
    derTlv(0xa0, certDer),
    derSet(signerInfo),
  )
  return derSeq(derOid(OID_SIGNED_DATA), derTlv(0xa0, signedData))
}

const certPemToDer = (pem: string): Buffer => {
  const base64 = pem.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '')
  return Buffer.from(base64, 'base64')
}

/* ---------- v1 (JAR) 签名 ---------- */

const buildV1Files = (entries: BuiltEntry[], privateKeyPem: string, certDer: Buffer) => {
  const targets = entries.filter(entry => !entry.name.startsWith('META-INF/'))
  const manifestSections: Buffer[] = []
  const sfSections: Buffer[] = []
  const manifestHeader = Buffer.from('Manifest-Version: 1.0\r\nCreated-By: LX Music KTV\r\n\r\n', 'utf8')
  for (const entry of targets) {
    const digest = crypto.createHash('sha256').update(entry.data).digest('base64')
    const section = Buffer.from(`Name: ${entry.name}\r\nSHA-256-Digest: ${digest}\r\n\r\n`, 'utf8')
    manifestSections.push(section)
    const sectionDigest = crypto.createHash('sha256').update(section).digest('base64')
    sfSections.push(Buffer.from(`Name: ${entry.name}\r\nSHA-256-Digest: ${sectionDigest}\r\n\r\n`, 'utf8'))
  }
  const manifest = Buffer.concat([manifestHeader, ...manifestSections])
  const manifestDigest = crypto.createHash('sha256').update(manifest).digest('base64')
  const sf = Buffer.concat([
    Buffer.from(`Signature-Version: 1.0\r\nCreated-By: LX Music KTV\r\nSHA-256-Digest-Manifest: ${manifestDigest}\r\n\r\n`, 'utf8'),
    ...sfSections,
  ])
  const rsa = buildPkcs7Signature(sf, privateKeyPem, certDer)
  return { manifest, sf, rsa }
}

/* ---------- v2 签名 ---------- */

const u32le = (value: number): Buffer => {
  const buf = Buffer.alloc(4)
  buf.writeUInt32LE(value >>> 0, 0)
  return buf
}
const u64le = (value: number): Buffer => {
  const buf = Buffer.alloc(8)
  buf.writeUInt32LE(value >>> 0, 0)
  buf.writeUInt32LE(Math.floor(value / 0x100000000), 4)
  return buf
}
const lp = (data: Buffer): Buffer => Buffer.concat([u32le(data.length), data])

const computeChunkedDigest = (sections: Buffer[]): Buffer => {
  const chunkSize = 1024 * 1024
  const chunkDigests: Buffer[] = []
  for (const section of sections) {
    let offset = 0
    while (offset < section.length) {
      const end = Math.min(section.length, offset + chunkSize)
      const chunk = section.subarray(offset, end)
      const hash = crypto.createHash('sha256')
      hash.update(Buffer.from([0xa5]))
      hash.update(u32le(chunk.length))
      hash.update(chunk)
      chunkDigests.push(hash.digest())
      offset = end
    }
  }
  const hash = crypto.createHash('sha256')
  hash.update(Buffer.from([0x5a]))
  hash.update(u32le(chunkDigests.length))
  for (const digest of chunkDigests) hash.update(digest)
  return hash.digest()
}

const buildV2SigningBlock = (sections: Buffer[], privateKeyPem: string, certDer: Buffer): Buffer => {
  const digest = computeChunkedDigest(sections)
  const digestRecord = Buffer.concat([u32le(SIG_V2_ALG_RSA_PKCS1_SHA256), lp(digest)])
  const signedData = Buffer.concat([
    lp(lp(digestRecord)),
    lp(lp(certDer)),
    lp(Buffer.alloc(0)),
  ])
  const signature = crypto.sign('sha256', signedData, privateKeyPem)
  const signatureRecord = Buffer.concat([u32le(SIG_V2_ALG_RSA_PKCS1_SHA256), lp(signature)])
  const publicKeyDer = crypto.createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' }) as Buffer
  const signer = Buffer.concat([
    lp(signedData),
    lp(lp(signatureRecord)),
    lp(publicKeyDer),
  ])
  const v2BlockValue = lp(lp(signer))
  const pair = Buffer.concat([u64le(4 + v2BlockValue.length), u32le(SIG_V2_BLOCK_ID), v2BlockValue])
  const sizeOfBlock = pair.length + 8 + APK_SIG_BLOCK_MAGIC.length
  return Buffer.concat([u64le(sizeOfBlock), pair, u64le(sizeOfBlock), APK_SIG_BLOCK_MAGIC])
}

/**
 * 用模板 APK 生成带有新配置资源的已签名 APK（同时包含 v1 与 v2 签名）
 */
export const buildSignedApk = (
  templateApk: Buffer,
  overrides: Record<string, Buffer>,
  options: ApkSignOptions,
): Buffer => {
  const templateEntries = parseZipEntries(templateApk)
  const entries = templateEntries.map(entry => {
    const data = overrides[entry.name]
    return buildEntry(entry.name, data ?? entry.data, entry.method)
  })
  for (const name of Object.keys(overrides)) {
    if (!templateEntries.some(entry => entry.name == name)) {
      entries.push(buildEntry(name, overrides[name], 8))
    }
  }

  const certDer = certPemToDer(options.certificatePem)
  const v1 = buildV1Files(entries, options.privateKeyPem, certDer)
  entries.push(buildEntry('META-INF/MANIFEST.MF', v1.manifest, 8))
  entries.push(buildEntry('META-INF/CERT.SF', v1.sf, 8))
  entries.push(buildEntry('META-INF/CERT.RSA', v1.rsa, 8))

  const { entriesBuffer, centralDirBuffer, eocd } = createZipSections(entries)
  const signingBlock = buildV2SigningBlock([entriesBuffer, centralDirBuffer, eocd], options.privateKeyPem, certDer)
  const finalEocd = Buffer.from(eocd)
  finalEocd.writeUInt32LE(entriesBuffer.length + signingBlock.length, 16)
  return Buffer.concat([entriesBuffer, signingBlock, centralDirBuffer, finalEocd])
}
