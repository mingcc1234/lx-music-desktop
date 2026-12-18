import path from 'node:path'
import fs from 'node:fs'
import { app } from 'electron'
import { buildSignedApk } from './apkBuilder'

const APK_FILE_NAME = 'lx-ktv-screen.apk'
const TEMPLATE_FILE_NAME = 'template.apk'
const KEY_FILE_NAME = 'signing-key.pem'
const CERT_FILE_NAME = 'signing-cert.pem'
const META_FILE_NAME = 'meta.json'

export interface ScreenApkMeta {
  fileName: string
  size: number
  at: number
}

export interface ScreenApkInfo extends ScreenApkMeta {
  url: string
}

const getApkDir = () => path.join((global as any).lxDataPath || app.getPath('userData'), 'ktv', 'apk')
const getMetaPath = () => path.join(getApkDir(), META_FILE_NAME)

// 随应用分发的 APK 模板与签名文件（源码运行与打包后都能找到）
const findTemplateDir = (): string => {
  const resourcesPath = (process as any).resourcesPath as string | undefined
  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'ktv-apk') : '',
    path.join(app.getAppPath(), 'resources', 'ktv-apk'),
    path.join(process.cwd(), 'resources', 'ktv-apk'),
    path.join(__dirname, '..', 'resources', 'ktv-apk'),
    path.join(__dirname, '..', '..', 'resources', 'ktv-apk'),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, TEMPLATE_FILE_NAME))) return dir
  }
  return ''
}

export const getScreenApkFilePath = (fileName: string): string => {
  if (!fileName || fileName != path.basename(fileName) || !/\.apk$/i.test(fileName)) return ''
  return path.join(getApkDir(), fileName)
}

const getScreenApkMeta = (): ScreenApkMeta | null => {
  try {
    const data = JSON.parse(fs.readFileSync(getMetaPath(), 'utf8'))
    if (!data || typeof data.fileName != 'string') return null
    if (!fs.existsSync(path.join(getApkDir(), data.fileName))) return null
    return {
      fileName: data.fileName,
      size: Number(data.size) || 0,
      at: Number(data.at) || 0,
    }
  } catch {
    return null
  }
}

export const getScreenApkInfo = (baseUrl: string): ScreenApkInfo | null => {
  const meta = getScreenApkMeta()
  if (!meta) return null
  return {
    ...meta,
    url: `${baseUrl}/ktv/apk/${encodeURIComponent(meta.fileName)}?v=${meta.at}`,
  }
}

export const generateScreenApk = (options: {
  screenUrl: string
  hostName: string
  baseUrl: string
}): { ok: boolean, message: string, data?: ScreenApkInfo } => {
  const templateDir = findTemplateDir()
  if (!templateDir) return { ok: false, message: '缺少大屏 APK 模板文件，无法生成' }
  try {
    const template = fs.readFileSync(path.join(templateDir, TEMPLATE_FILE_NAME))
    const privateKeyPem = fs.readFileSync(path.join(templateDir, KEY_FILE_NAME), 'utf8')
    const certificatePem = fs.readFileSync(path.join(templateDir, CERT_FILE_NAME), 'utf8')
    // 大屏网页只内置当前连接信息：把当前大屏地址写进 APK，安装后打开即直接进入
    const config = Buffer.from(JSON.stringify({
      url: options.screenUrl,
      hostName: options.hostName,
    }), 'utf8')
    const apk = buildSignedApk(template, { 'assets/ktv-config.json': config }, { privateKeyPem, certificatePem })
    fs.mkdirSync(getApkDir(), { recursive: true })
    fs.writeFileSync(path.join(getApkDir(), APK_FILE_NAME), apk)
    const meta: ScreenApkMeta = {
      fileName: APK_FILE_NAME,
      size: apk.length,
      at: Date.now(),
    }
    fs.writeFileSync(getMetaPath(), JSON.stringify(meta))
    return {
      ok: true,
      message: '大屏 APK 已生成',
      data: {
        ...meta,
        url: `${options.baseUrl}/ktv/apk/${encodeURIComponent(APK_FILE_NAME)}?v=${meta.at}`,
      },
    }
  } catch (err: any) {
    return { ok: false, message: err?.message ?? '生成大屏 APK 失败' }
  }
}
