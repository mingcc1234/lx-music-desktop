import { userApis as defaultUserApis } from './config'
import { STORE_NAMES } from '@common/constants'
import { log } from '@common/utils'
import getStore from '@main/utils/store'
import { app } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

let userApis: LX.UserApi.UserApiInfo[] | null
const scripts = new Map<string, string>()

const saveData = () => {
  getStore(STORE_NAMES.USER_API).set('userApis', userApis!.map(api => {
    return {
      ...api,
      script: scripts.get(api.id),
    }
  }))
}

const deflateScriptSync = (script: string): string => {
  return 'gz_' + zlib.deflateSync(Buffer.from(script, 'utf8')).toString('base64')
}

const inflateScriptSync = (script: string): string => {
  if (!script.startsWith('gz_')) return script
  return zlib.inflateSync(Buffer.from(script.substring(3), 'base64')).toString('utf8')
}

const hashScript = (script: string): string => {
  return crypto.createHash('sha256').update(script, 'utf8').digest('hex')
}

const getBundledSourceDir = (): string | null => {
  const resourcesPath = (process as any).resourcesPath as string | undefined
  const candidates: string[] = []
  try {
    if (resourcesPath) candidates.push(path.join(resourcesPath, 'music-source'))
  } catch {}
  try {
    candidates.push(path.join(app.getAppPath(), 'resources', 'music-source'))
  } catch {}
  candidates.push(
    path.join(process.cwd(), 'resources', 'music-source'),
    path.join(__dirname, '..', 'resources', 'music-source'),
    path.join(__dirname, '..', '..', 'resources', 'music-source'),
  )
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir
    } catch {}
  }
  return null
}

interface BundledSource {
  key: string
  script: string
  hash: string
  info: ReturnType<typeof parseScriptInfo>
}

const readBundledSources = (): BundledSource[] => {
  const dir = getBundledSourceDir()
  if (!dir) return []
  const list: BundledSource[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'archive' || entry.name.startsWith('.')) continue
    const file = path.join(dir, entry.name, 'latest.js')
    let script: string
    try {
      script = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    try {
      const info = parseScriptInfo(script)
      list.push({
        key: entry.name,
        script,
        hash: hashScript(script),
        info,
      })
    } catch (err) {
      console.warn(`load bundled api failed: ${entry.name}`, err)
    }
  }
  return list.sort((a, b) => a.key.localeCompare(b.key))
}

const syncBundledApis = (infoFull: LX.UserApi.UserApiInfoFull[]): boolean => {
  const bundled = readBundledSources()
  if (!bundled.length) return false
  let changed = false

  // 已存在的自定义源按脚本内容去重，避免与内置源重复
  const existingHashes = new Set<string>()
  for (const api of infoFull) {
    if (api.origin === 'bundled' || api.bundledKey) continue
    if (api.scriptHash) {
      existingHashes.add(api.scriptHash)
      continue
    }
    if (!api.script) continue
    try {
      existingHashes.add(hashScript(inflateScriptSync(api.script)))
    } catch {}
  }

  for (const item of bundled) {
    const id = `bundled_${item.key}`
    let existing = infoFull.find(api => api.id === id)
    if (!existing && existingHashes.has(item.hash)) continue
    if (existing) {
      existing.origin = 'bundled'
      existing.bundledKey = item.key
      existing.allowShowUpdateAlert = false
      existing.enabled ??= true
      existing.name = item.info.name
      existing.description = item.info.description
      existing.author = item.info.author
      existing.homepage = item.info.homepage
      existing.version = item.info.version
      if (existing.scriptHash !== item.hash || !existing.script) {
        existing.scriptHash = item.hash
        existing.script = deflateScriptSync(item.script)
        delete existing.sources
        changed = true
      }
    } else {
      existing = {
        id,
        name: item.info.name,
        description: item.info.description,
        author: item.info.author,
        homepage: item.info.homepage,
        version: item.info.version,
        allowShowUpdateAlert: false,
        enabled: true,
        origin: 'bundled',
        bundledKey: item.key,
        scriptHash: item.hash,
        script: deflateScriptSync(item.script),
      }
      infoFull.push(existing)
      changed = true
    }
  }
  return changed
}

export const getUserApis = (): LX.UserApi.UserApiInfo[] => {
  if (userApis) return userApis

  const electronStore_userApi = getStore(STORE_NAMES.USER_API)
  let infoFull = electronStore_userApi.get('userApis') as LX.UserApi.UserApiInfoFull[] | undefined
  let requiredUpdate = false
  if (infoFull) {
    for (let i = 0; i < infoFull.length; i++) {
      const api = infoFull[i]
      if (api.version != null) continue
      requiredUpdate ||= true
      try {
        infoFull.splice(i, 1, {
          ...parseScriptInfo(api.script),
          ...api,
        })
      } catch (e) {
        infoFull.splice(i, 1)
        i--
      }
    }
  } else {
    infoFull = [...defaultUserApis]
    requiredUpdate = true
  }
  if (syncBundledApis(infoFull)) requiredUpdate = true
  userApis = infoFull.map(api => {
    if (api.allowShowUpdateAlert == null) api.allowShowUpdateAlert = false
    if (api.enabled == null) api.enabled = true
    if (api.origin == null) api.origin = 'custom'
    const { script, ...info } = api
    if (script) scripts.set(api.id, script)
    return info
  })
  if (requiredUpdate) saveData()
  return userApis
}

const INFO_NAMES = {
  name: 24,
  description: 36,
  author: 56,
  homepage: 1024,
  version: 36,
} as const
type INFO_NAMES_Type = typeof INFO_NAMES
const matchInfo = (scriptInfo: string) => {
  const infoArr = scriptInfo.split(/\r?\n/)
  const rxp = /^\s?\*\s?@(\w+)\s(.+)$/
  const infos: Partial<Record<keyof typeof INFO_NAMES, string>> = {}
  for (const info of infoArr) {
    const result = rxp.exec(info)
    if (!result) continue
    const key = result[1] as keyof typeof INFO_NAMES
    if (INFO_NAMES[key] == null) continue
    infos[key] = result[2].trim()
  }

  for (const [key, len] of Object.entries(INFO_NAMES) as Array<{ [K in keyof INFO_NAMES_Type]: [K, INFO_NAMES_Type[K]] }[keyof INFO_NAMES_Type]>) {
    infos[key] ||= ''
    if (infos[key] == null) infos[key] = ''
    else if (infos[key].length > len) infos[key] = infos[key].substring(0, len) + '...'
  }

  return infos as Record<keyof typeof INFO_NAMES, string>
}
function parseScriptInfo(script: string) {
  const result = /^\/\*[\S|\s]+?\*\//.exec(script)
  if (!result) throw new Error('无效的自定义源文件')

  let scriptInfo = matchInfo(result[0])

  scriptInfo.name ||= `user_api_${new Date().toLocaleString()}`
  return scriptInfo
}
const deflateScript = async(script: string) => new Promise<string>((resolve, reject) => {
  zlib.deflate(Buffer.from(script, 'utf8'), (err, buf) => {
    if (err) {
      reject(err)
      return
    }
    resolve('gz_' + buf.toString('base64'))
  })
})
const inflateScript = async(script: string) => new Promise<string>((resolve, reject) => {
  if (script.startsWith('gz_')) {
    zlib.inflate(Buffer.from(script.substring(3), 'base64'), (err, buf) => {
      if (err) {
        reject(err)
        return
      }
      resolve(buf.toString('utf8'))
    })
  } else resolve(script)
})
export const importApi = async(scriptRaw: string): Promise<LX.UserApi.UserApiInfo> => {
  let scriptInfo = parseScriptInfo(scriptRaw)
  const script = await deflateScript(scriptRaw)
  const scriptHash = hashScript(scriptRaw)
  userApis ??= []
  for (const api of userApis) {
    if (api.scriptHash === scriptHash) {
      throw new Error(`导入失败，脚本内容与已有的源「${api.name}」相同`)
    }
    const existingScript = scripts.get(api.id)
    if (existingScript === script) {
      throw new Error(`导入失败，脚本内容与已有的源「${api.name}」相同`)
    }
  }
  const apiInfo = {
    id: `user_api_${Math.random().toString().substring(2, 5)}_${Date.now()}`,
    ...scriptInfo,
    allowShowUpdateAlert: true,
    enabled: true,
    origin: 'custom' as const,
    scriptHash,
  }
  userApis.push(apiInfo)
  scripts.set(apiInfo.id, script)
  saveData()
  return apiInfo
}

export const removeApi = (ids: string[]) => {
  if (!userApis) return
  for (let index = userApis.length - 1; index > -1; index--) {
    const api = userApis[index]
    if (api.origin === 'bundled' || !ids.includes(api.id)) continue
    scripts.delete(api.id)
    userApis.splice(index, 1)
  }
  saveData()
}

export const setApiEnabled = (id: string, enable: boolean) => {
  const targetApi = userApis?.find(api => api.id == id)
  if (!targetApi) return
  targetApi.enabled = enable
  // 用户手动切换开关后清除自检停用标记与原因
  delete targetApi.autoDisabled
  delete targetApi.disabledReason
  saveData()
}

// 记录启动自检结果：通过则启用并清除原因，失败则停用并写明原因
export const reportApiCheck = (id: string, ok: boolean, reason?: string): LX.UserApi.UserApiInfo[] => {
  const targetApi = userApis?.find(api => api.id == id)
  if (!targetApi) return getUserApis()
  if (ok) {
    targetApi.enabled = true
    delete targetApi.autoDisabled
    delete targetApi.disabledReason
  } else {
    let message = (reason ?? '').trim()
    if (!message) message = '获取歌曲失败'
    targetApi.enabled = false
    targetApi.autoDisabled = true
    targetApi.disabledReason = message
    console.warn(`[userApi] 音源「${targetApi.name}」未启动：${message}`)
    log.warn(`[userApi] 音源「${targetApi.name}」未启动：${message}`)
  }
  saveData()
  return getUserApis()
}

export const setAllowShowUpdateAlert = (id: string, enable: boolean) => {
  const targetApi = userApis?.find(api => api.id == id)
  if (!targetApi) return
  if (targetApi.origin === 'bundled') return
  targetApi.allowShowUpdateAlert = enable
  saveData()
}

export const getScript = async(id: string) => {
  return inflateScript(scripts.get(id) ?? '')
}
