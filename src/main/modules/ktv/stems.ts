import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import crypto from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { app, net, shell } from 'electron'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { sendEvent } from '@main/modules/winMain'
import type { StemWorkerJob, StemWorkerMessage } from '@main/worker/stemSeparation/types'
import * as songsStore from './songs'

// 模型/缓存结构或参数变化时更新版本号，使旧缓存自动失效
const STEM_VERSION = 'mdx-inst-hq3-v1'
const MODEL_FILE = 'UVR-MDX-NET-Inst_HQ_3.onnx'
const MODEL_URL = 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_3.onnx'
const MODEL_SIZE = 66759214
const MIN_MODEL_SIZE = 60 * 1024 * 1024
// 分轨缓存上限（GB）：可在 K歌页面调整，超出后按时间淘汰最旧的
const DEFAULT_CACHE_MAX_GB = 5
const MIN_CACHE_MAX_GB = 0.5
const MAX_CACHE_MAX_GB = 100
const getCacheMaxBytes = () => {
  const configured = Number((global as any).lx?.appSetting?.['ktv.cacheMaxSize'])
  const gb = Number.isFinite(configured) && configured > 0
    ? Math.min(MAX_CACHE_MAX_GB, Math.max(MIN_CACHE_MAX_GB, configured))
    : DEFAULT_CACHE_MAX_GB
  return Math.floor(gb * 1024 * 1024 * 1024)
}

const KEY_PATTERN = /^[a-f0-9]{24}$/
const STEM_FILES = {
  instrumental: 'instrumental.wav',
  vocal: 'vocals.wav',
} as const

interface StemMeta {
  version: string
  key: string
  musicId: string
  source: string
  name?: string
  singer?: string
  audioFile?: string
  audioSize?: number
  audioType?: string
  audioAt?: number
  frames?: number
  sampleRate?: number
  duration?: number
  createdAt: number
  instrumentalSize?: number
  vocalSize?: number
}

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  webm: 'audio/webm',
}

const normalizeAudioType = (mime: unknown) => {
  const value = String(mime ?? '').trim().toLowerCase().split(';')[0]
  return /^audio\/[a-z0-9.+-]+$/.test(value) ? value : 'audio/mpeg'
}

const getAudioExt = (mime: string) => {
  const lower = mime.toLowerCase()
  if (lower.includes('flac')) return 'flac'
  if (lower.includes('wav')) return 'wav'
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a'
  if (lower.includes('ogg') || lower.includes('opus')) return 'ogg'
  if (lower.includes('webm')) return 'webm'
  return 'mp3'
}

const isSafeAudioFile = (fileName: unknown): fileName is string =>
  typeof fileName == 'string' && /^audio\.[a-z0-9]{1,5}$/i.test(fileName)

interface RunJobInput {
  musicInfo: LX.Music.MusicInfo
  key: string
  pcmPath: string
  frames: number
  sampleRate?: number
}

interface ActiveWorkerJob {
  id: string
  key: string
  resolve: (result: { frames: number, sampleRate: number, duration: number }) => void
  reject: (err: Error) => void
}

interface QueuedJob {
  key: string
  musicId: string
  source: string
  musicInfo: LX.Music.MusicInfo
  pcmPath: string
  frames: number
  resolve: (result: LX.Ktv.StemReadyResult) => void
  reject: (err: Error) => void
}

// 统一缓存根目录：歌曲缓存索引 songs.json 与按「歌名 - 歌手」命名的伴奏分轨文件夹都在 ktv/cache 下
const getKtvDir = () => path.join((global as any).lxDataPath ?? '', 'ktv')
const getCacheDir = () => path.join(getKtvDir(), 'cache')
const getTmpDir = () => path.join(getCacheDir(), 'tmp')
const getLegacyStemRootDir = () => path.join(getKtvDir(), 'stems')
const getLegacyCacheDir = () => path.join(getLegacyStemRootDir(), 'cache')
const getModelDir = () => path.join(getKtvDir(), 'models')
const getLegacyModelPath = () => path.join(getLegacyStemRootDir(), 'models', MODEL_FILE)
const getModelPath = () => path.join(getModelDir(), MODEL_FILE)
const getTmpPcmPath = (key: string) => path.join(getTmpDir(), `${key}.f32`)

const ensureDir = (dir: string) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

// 把歌名/歌手转成合法的文件夹名片段
const sanitizeNamePart = (value: unknown, fallback: string) => {
  const cleaned = String(value ?? '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .split('')
    .filter(char => char.charCodeAt(0) > 31)
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 60)
  return cleaned || fallback
}
const buildCacheFolderBase = (info: { name?: string, singer?: string } | null | undefined) => {
  const name = sanitizeNamePart(info?.name, '未命名歌曲')
  const singer = sanitizeNamePart(info?.singer, '未知歌手')
  return `${name} - ${singer}`.slice(0, 100).replace(/[. ]+$/g, '')
}

const sendStemEvent = (data: LX.Ktv.StemEvent) => {
  sendEvent(KTV_RENDERER_EVENT_NAME.stem, data)
}

const createStemKey = (musicInfo: LX.Music.MusicInfo) => {
  const toggleId = (musicInfo as any).meta?.toggleMusicInfo?.id ?? ''
  return crypto
    .createHash('sha1')
    .update(`${STEM_VERSION}|${musicInfo.source}|${musicInfo.id}|${toggleId}|${musicInfo.name}|${musicInfo.singer}`)
    .digest('hex')
    .slice(0, 24)
}

// 当前实际监听端口（由服务启动成功后写入），避免设置里填了非法端口时拼出错误地址
let serverPort = ''
export const setServerPort = (port: string) => {
  serverPort = port
}

const getUrls = (key: string): LX.Ktv.StemUrls => {
  const port = serverPort || String(global.lx.appSetting['ktv.port'] ?? '23333')
  const base = `http://127.0.0.1:${port}/ktv/stem/${key}`
  return {
    instrumental: `${base}/${STEM_FILES.instrumental}`,
    vocal: `${base}/${STEM_FILES.vocal}`,
  }
}

const parseMeta = (dir: string): StemMeta | null => {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as StemMeta
    if (parsed?.version != STEM_VERSION) return null
    return parsed
  } catch {
    return null
  }
}

const hasValidStems = (dir: string) => {
  try {
    const inst = path.join(dir, STEM_FILES.instrumental)
    const voc = path.join(dir, STEM_FILES.vocal)
    if (!fs.existsSync(inst) || !fs.existsSync(voc)) return false
    return fs.statSync(inst).size >= 1024 && fs.statSync(voc).size >= 1024
  } catch {
    return false
  }
}

const hasValidAudio = (dir: string, meta: StemMeta | null) => {
  if (!meta || !isSafeAudioFile(meta.audioFile)) return false
  try {
    const stat = fs.statSync(path.join(dir, meta.audioFile))
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

// 有效缓存条目（缓存了原曲音频或已分轨均可）
const readCacheMeta = (dir: string): StemMeta | null => {
  const meta = parseMeta(dir)
  if (!meta) return null
  if (!hasValidStems(dir) && !hasValidAudio(dir, meta)) return null
  return meta
}

// 分轨已就绪的条目
const readMetaFile = (dir: string): StemMeta | null => {
  const meta = parseMeta(dir)
  if (!meta) return null
  if (!hasValidStems(dir)) return null
  return meta
}

const pickAvailableDirName = (base: string, key: string) => {
  const cacheDir = getCacheDir()
  let candidate = base
  let index = 2
  while (true) {
    const dir = path.join(cacheDir, candidate)
    if (!fs.existsSync(dir)) return candidate
    const existing = readMetaFile(dir)
    if (!existing || existing.key == key) return candidate
    candidate = `${base} (${index})`
    index++
  }
}

// key -> 缓存文件夹映射（文件夹名按歌曲与歌手命名，url 仍用稳定的 hash key）
let cacheIndexLoaded = false
const cacheIndex = new Map<string, { dirName: string, meta: StemMeta }>()

// 旧版缓存目录 ktv/stems/cache/<hash> 首次加载时迁移到 ktv/cache/<歌名 - 歌手>
const migrateLegacyCache = () => {
  const legacyDir = getLegacyCacheDir()
  const cacheDir = getCacheDir()
  if (legacyDir == cacheDir) return
  try {
    if (!fs.existsSync(legacyDir)) return
    ensureDir(cacheDir)
    const entries = fs.readdirSync(legacyDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const oldDir = path.join(legacyDir, entry.name)
      const meta = readMetaFile(oldDir)
      if (!meta) continue
      const info = meta.name ? { name: meta.name, singer: meta.singer } : songsStore.findSongById(meta.musicId)
      const base = info?.name ? buildCacheFolderBase(info) : entry.name
      const targetDir = path.join(cacheDir, pickAvailableDirName(base, meta.key))
      if (fs.existsSync(targetDir)) continue
      try {
        fs.renameSync(oldDir, targetDir)
      } catch {
        // 跨盘或占用等原因改名失败时跳过，保留旧目录
      }
    }
    try {
      if (!fs.readdirSync(legacyDir).length) fs.rmdirSync(legacyDir)
    } catch {}
  } catch {}
}

const loadCacheIndex = () => {
  if (cacheIndexLoaded) return
  cacheIndexLoaded = true
  migrateLegacyCache()
  const cacheDir = getCacheDir()
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name == 'tmp') continue
    const dir = path.join(cacheDir, entry.name)
    const meta = readCacheMeta(dir)
    if (!meta) continue
    cacheIndex.set(meta.key, { dirName: entry.name, meta })
  }
}

// 分轨缓存读取（必须已生成伴奏/人声轨；仅缓存原曲音频的条目返回 null 但保留索引）
const readMeta = (key: string): StemMeta | null => {
  if (!KEY_PATTERN.test(key)) return null
  loadCacheIndex()
  const entry = cacheIndex.get(key)
  if (!entry) return null
  const dir = path.join(getCacheDir(), entry.dirName)
  const meta = readMetaFile(dir)
  if (!meta) {
    const cacheMeta = readCacheMeta(dir)
    if (!cacheMeta) cacheIndex.delete(key)
    else entry.meta = cacheMeta
    return null
  }
  entry.meta = meta
  return meta
}

const buildReadyResult = (key: string, meta: StemMeta): LX.Ktv.StemReadyResult => ({
  status: 'ready',
  key,
  urls: getUrls(key),
  duration: meta.duration ?? 0,
  frames: meta.frames ?? 0,
  sampleRate: meta.sampleRate ?? 44100,
})

// 渲染端先拿缓存结果；未缓存时返回需要写入的 PCM 临时文件路径
export const prepare = (musicInfo: LX.Music.MusicInfo): LX.Ktv.StemPrepareResult => {
  if (!musicInfo?.id) throw new Error('歌曲信息不完整')
  const key = createStemKey(musicInfo)
  const meta = readMeta(key)
  if (meta) return buildReadyResult(key, meta)
  ensureDir(getTmpDir())
  const pcmPath = getTmpPcmPath(key)
  try {
    fs.rmSync(pcmPath, { force: true })
  } catch {}
  return {
    status: 'need-pcm',
    key,
    pcmPath,
  }
}

let worker: Worker | null = null
let workerJob: ActiveWorkerJob | null = null
let workerSeq = 0

const resetWorker = (reason?: Error) => {
  const current = workerJob
  workerJob = null
  if (current) current.reject(reason ?? new Error('分轨 Worker 已停止'))
  const currentWorker = worker
  worker = null
  if (currentWorker) {
    void currentWorker.terminate().catch(() => {})
  }
}

const getWorker = () => {
  if (worker) return worker
  const created = new Worker(new URL('../../worker/stemSeparation', import.meta.url))
  created.on('message', (message: StemWorkerMessage) => {
    const active = workerJob
    if (!active || message.id != active.id) return
    if (message.type == 'progress') {
      sendStemEvent({
        key: active.key,
        status: 'processing',
        progress: Math.min(1, Math.max(0, message.progress)),
        phase: message.phase,
      })
      return
    }
    if (message.type == 'done') {
      workerJob = null
      active.resolve({ frames: message.frames, sampleRate: message.sampleRate, duration: message.duration })
      return
    }
    if (message.type == 'error') {
      workerJob = null
      active.reject(new Error(message.message))
    }
  })
  created.on('error', (err) => {
    console.error('Stem worker error:', err)
    resetWorker(err instanceof Error ? err : new Error(String(err)))
  })
  created.on('exit', (code) => {
    if (code != 0 && worker == created) resetWorker(new Error(`分轨 Worker 异常退出（${code}）`))
  })
  worker = created
  return created
}

const runWorkerJob = async(input: {
  key: string
  pcmPath: string
  frames: number
  modelPath: string
  outDir: string
}) => {
  const instance = getWorker()
  const id = `${Date.now()}_${++workerSeq}`
  return await new Promise<{ frames: number, sampleRate: number, duration: number }>((resolve, reject) => {
    workerJob = { id, key: input.key, resolve, reject }
    const job: StemWorkerJob = {
      type: 'job',
      id,
      pcmPath: input.pcmPath,
      frames: input.frames,
      modelPath: input.modelPath,
      outDir: input.outDir,
    }
    instance.postMessage(job)
  })
}

let modelDownloadTask: Promise<string> | null = null

const isModelFileValid = (filePath: string) => {
  try {
    const stat = fs.statSync(filePath)
    return stat.isFile() && stat.size >= MIN_MODEL_SIZE
  } catch {
    return false
  }
}

const isModelValid = () => isModelFileValid(getModelPath())

// 随项目/安装包分发的模型文件（存在时无需联网下载）
const findBundledModel = (): string => {
  const resourcesPath = (process as any).resourcesPath as string | undefined
  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'models', MODEL_FILE) : '',
    path.join(app.getAppPath(), 'models', MODEL_FILE),
    path.join(__dirname, '..', 'models', MODEL_FILE),
    path.join(process.cwd(), 'models', MODEL_FILE),
  ].filter(Boolean)
  for (const filePath of candidates) {
    if (isModelFileValid(filePath)) return filePath
  }
  return ''
}

const downloadModel = async(key: string) => {
  ensureDir(getModelDir())
  const modelPath = getModelPath()
  const partPath = `${modelPath}.download`
  try {
    fs.rmSync(partPath, { force: true })
  } catch {}
  sendStemEvent({ key, status: 'downloading-model', progress: 0 })
  const response = await net.fetch(MODEL_URL)
  if (!response.ok || !response.body) {
    throw new Error(`分轨模型下载失败（HTTP ${response.status}）`)
  }
  const total = Number(response.headers.get('content-length')) || MODEL_SIZE
  const reader = response.body.getReader()
  const stream = fs.createWriteStream(partPath)
  let received = 0
  let lastSent = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const chunk = Buffer.from(value)
      received += chunk.length
      if (!stream.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          stream.once('drain', resolve)
          stream.once('error', reject)
        })
      }
      if (received - lastSent >= 512 * 1024) {
        lastSent = received
        const progress = total > 0 ? Math.min(0.99, received / total) : 0
        sendStemEvent({ key, status: 'downloading-model', progress })
      }
    }
  } catch (err) {
    stream.destroy()
    throw err
  }
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject)
    stream.end(() => { resolve() })
  })
  let size = 0
  try {
    size = fs.statSync(partPath).size
  } catch {}
  if (size < MIN_MODEL_SIZE) {
    try {
      fs.rmSync(partPath, { force: true })
    } catch {}
    throw new Error('分轨模型下载不完整，请稍后重试')
  }
  fs.renameSync(partPath, modelPath)
  sendStemEvent({ key, status: 'downloading-model', progress: 1 })
  return modelPath
}

const ensureModel = async(key: string) => {
  const bundled = findBundledModel()
  if (bundled) return bundled
  if (isModelValid()) return getModelPath()
  // 旧版模型放在 ktv/stems/models，检测到后迁移到 ktv/models
  try {
    const legacyPath = getLegacyModelPath()
    if (isModelFileValid(legacyPath)) {
      ensureDir(getModelDir())
      try {
        fs.renameSync(legacyPath, getModelPath())
      } catch {
        fs.copyFileSync(legacyPath, getModelPath())
      }
      if (isModelValid()) return getModelPath()
    }
  } catch {}
  if (!modelDownloadTask) {
    modelDownloadTask = downloadModel(key).finally(() => {
      modelDownloadTask = null
    })
  }
  return await modelDownloadTask
}

const getEntrySize = (meta: StemMeta) =>
  (meta.instrumentalSize ?? 0) + (meta.vocalSize ?? 0) + (meta.audioSize ?? 0)

const evictCache = async(keepKey: string) => {
  loadCacheIndex()
  const cacheDir = getCacheDir()
  const maxBytes = getCacheMaxBytes()
  const songsBytes = songsStore.getCacheBytes()
  const maxItemBytes = Math.max(0, maxBytes - songsBytes)
  const items: Array<{ key: string, dir: string, size: number, createdAt: number }> = []
  for (const [key, entry] of cacheIndex) {
    const dir = path.join(cacheDir, entry.dirName)
    try {
      const stat = fs.statSync(dir)
      items.push({ key, dir, size: getEntrySize(entry.meta), createdAt: entry.meta.createdAt || stat.mtimeMs })
    } catch {}
  }
  let total = items.reduce((sum, item) => sum + item.size, 0)
  if (total <= maxItemBytes) return
  items.sort((a, b) => a.createdAt - b.createdAt)
  for (const item of items) {
    if (total <= maxItemBytes) break
    if (item.key == keepKey) continue
    try {
      await fsp.rm(item.dir, { recursive: true, force: true })
      cacheIndex.delete(item.key)
      stemExistCache.delete(item.key)
      total -= item.size
    } catch {}
  }
}

// 扫描统一缓存（歌曲缓存索引 + 原曲音频 + 伴奏分轨）占用情况
export const getCacheInfo = async(): Promise<LX.Ktv.CacheInfo> => {
  loadCacheIndex()
  const cacheDir = getCacheDir()
  let itemBytes = 0
  let stemCount = 0
  let audioCount = 0
  for (const [key, entry] of cacheIndex) {
    const dir = path.join(cacheDir, entry.dirName)
    const meta = readCacheMeta(dir)
    if (!meta) {
      cacheIndex.delete(key)
      continue
    }
    entry.meta = meta
    if (hasValidAudio(dir, meta)) audioCount++
    if (hasValidStems(dir)) stemCount++
    itemBytes += getEntrySize(meta)
  }
  const songsBytes = songsStore.getCacheBytes()
  return {
    dir: cacheDir,
    usedBytes: itemBytes + songsBytes,
    maxBytes: getCacheMaxBytes(),
    songCount: songsStore.getCount(),
    stemCount,
    audioCount,
  }
}

// 打开缓存文件夹（不存在时先创建）
export const openCacheDir = async(): Promise<{ ok: boolean, message: string }> => {
  const dir = getCacheDir()
  try {
    ensureDir(dir)
  } catch {}
  const error = await shell.openPath(dir)
  if (error) return { ok: false, message: `打开缓存文件夹失败：${error}` }
  return { ok: true, message: '已打开缓存文件夹' }
}

// 调整缓存上限（GB），超过时立即按时间淘汰最旧缓存
export const setCacheMax = async(maxGb: number): Promise<{ ok: boolean, message: string, info: LX.Ktv.CacheInfo }> => {
  const num = Number(maxGb)
  if (!Number.isFinite(num) || num < MIN_CACHE_MAX_GB || num > MAX_CACHE_MAX_GB) {
    return {
      ok: false,
      message: `缓存上限需在 ${MIN_CACHE_MAX_GB}-${MAX_CACHE_MAX_GB} GB 之间`,
      info: await getCacheInfo(),
    }
  }
  const value = Math.round(num * 10) / 10
  global.lx.event_app.update_config({ 'ktv.cacheMaxSize': value })
  await evictCache('')
  return { ok: true, message: `缓存上限已设为 ${value} GB`, info: await getCacheInfo() }
}

// 清空所有伴奏分轨缓存目录与临时文件（歌曲缓存索引由调用方一并清理）
export const clearCache = async(): Promise<{
  ok: boolean
  message: string
  freedBytes: number
  info: LX.Ktv.CacheInfo
}> => {
  loadCacheIndex()
  const cacheDir = getCacheDir()
  let freedBytes = 0
  for (const [key, entry] of [...cacheIndex]) {
    freedBytes += getEntrySize(entry.meta)
    try {
      await fsp.rm(path.join(cacheDir, entry.dirName), { recursive: true, force: true })
    } catch {}
    cacheIndex.delete(key)
    stemExistCache.delete(key)
  }
  // 清理可能残留的旧目录与临时文件
  try {
    const entries = await fsp.readdir(cacheDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name == 'tmp') continue
      try {
        await fsp.rm(path.join(cacheDir, entry.name), { recursive: true, force: true })
      } catch {}
    }
  } catch {}
  try {
    await fsp.rm(getTmpDir(), { recursive: true, force: true })
  } catch {}
  const info = await getCacheInfo()
  return {
    ok: true,
    message: freedBytes > 0
      ? `已清空缓存（释放 ${(freedBytes / 1024 / 1024).toFixed(1)} MB）`
      : '缓存已经是空的',
    freedBytes,
    info,
  }
}

const executeJob = async(job: QueuedJob): Promise<LX.Ktv.StemReadyResult> => {
  const cachedMeta = readMeta(job.key)
  if (cachedMeta) {
    try {
      await fsp.rm(job.pcmPath, { force: true })
    } catch {}
    return buildReadyResult(job.key, cachedMeta)
  }
  const outTmpDir = path.join(getTmpDir(), `${job.key}.out`)
  await fsp.rm(outTmpDir, { recursive: true, force: true })
  try {
    const modelPath = await ensureModel(job.key)
    sendStemEvent({ key: job.key, status: 'processing', progress: 0, phase: 'starting' })
    const result = await runWorkerJob({
      key: job.key,
      pcmPath: job.pcmPath,
      frames: job.frames,
      modelPath,
      outDir: outTmpDir,
    })
    const instrumentalSize = fs.statSync(path.join(outTmpDir, STEM_FILES.instrumental)).size
    const vocalSize = fs.statSync(path.join(outTmpDir, STEM_FILES.vocal)).size
    await fsp.mkdir(getCacheDir(), { recursive: true })
    loadCacheIndex()
    const existingEntry = cacheIndex.get(job.key)
    const existingDir = existingEntry ? path.join(getCacheDir(), existingEntry.dirName) : ''
    const existingMeta = existingDir ? readCacheMeta(existingDir) : null
    const keepAudio = existingMeta && isSafeAudioFile(existingMeta.audioFile) && hasValidAudio(existingDir, existingMeta)
    const meta: StemMeta = {
      ...(existingMeta ?? {}),
      version: STEM_VERSION,
      key: job.key,
      musicId: job.musicId,
      source: job.source,
      name: job.musicInfo?.name ?? existingMeta?.name ?? '',
      singer: job.musicInfo?.singer ?? existingMeta?.singer ?? '',
      ...(keepAudio
        ? {
            audioFile: existingMeta?.audioFile,
            audioSize: existingMeta?.audioSize,
            audioType: existingMeta?.audioType,
            audioAt: existingMeta?.audioAt,
          }
        : { audioFile: undefined, audioSize: undefined, audioType: undefined, audioAt: undefined }),
      frames: result.frames,
      sampleRate: result.sampleRate,
      duration: result.duration,
      createdAt: Date.now(),
      instrumentalSize,
      vocalSize,
    }
    const dirName = pickAvailableDirName(buildCacheFolderBase(job.musicInfo), job.key)
    const finalDir = path.join(getCacheDir(), dirName)
    ensureDir(finalDir)
    try {
      await fsp.rm(path.join(finalDir, STEM_FILES.instrumental), { force: true })
      await fsp.rm(path.join(finalDir, STEM_FILES.vocal), { force: true })
      await fsp.rename(path.join(outTmpDir, STEM_FILES.instrumental), path.join(finalDir, STEM_FILES.instrumental))
      await fsp.rename(path.join(outTmpDir, STEM_FILES.vocal), path.join(finalDir, STEM_FILES.vocal))
    } catch {
      // 跨盘改名失败时退回复制
      await fsp.copyFile(path.join(outTmpDir, STEM_FILES.instrumental), path.join(finalDir, STEM_FILES.instrumental))
      await fsp.copyFile(path.join(outTmpDir, STEM_FILES.vocal), path.join(finalDir, STEM_FILES.vocal))
    }
    if (keepAudio && existingMeta?.audioFile && existingDir && existingDir != finalDir) {
      const oldAudio = path.join(existingDir, existingMeta.audioFile)
      const newAudio = path.join(finalDir, existingMeta.audioFile)
      if (fs.existsSync(oldAudio) && !fs.existsSync(newAudio)) {
        try {
          await fsp.rename(oldAudio, newAudio)
        } catch {
          try {
            await fsp.copyFile(oldAudio, newAudio)
          } catch {}
        }
      }
    }
    await fsp.writeFile(path.join(finalDir, 'meta.json'), JSON.stringify(meta))
    if (existingMeta && existingDir && existingDir != finalDir) {
      try {
        await fsp.rm(existingDir, { recursive: true, force: true })
      } catch {}
    }
    cacheIndex.set(job.key, { dirName, meta })
    stemExistCache.set(job.key, { value: true, at: Date.now() })
    sendStemEvent({ key: job.key, status: 'ready', progress: 1 })
    void evictCache(job.key)
    return buildReadyResult(job.key, meta)
  } finally {
    try {
      await fsp.rm(job.pcmPath, { force: true })
    } catch {}
    try {
      await fsp.rm(outTmpDir, { recursive: true, force: true })
    } catch {}
  }
}

const queuedJobs: QueuedJob[] = []
const activeJobs = new Map<string, Promise<LX.Ktv.StemReadyResult>>()
let isProcessingQueue = false

const processQueue = async() => {
  if (isProcessingQueue) return
  isProcessingQueue = true
  while (queuedJobs.length) {
    const job = queuedJobs.shift()
    if (!job) continue
    try {
      const result = await executeJob(job)
      job.resolve(result)
    } catch (err: any) {
      sendStemEvent({ key: job.key, status: 'error', progress: 0, message: err?.message ?? '分轨处理失败' })
      job.reject(err instanceof Error ? err : new Error(String(err)))
    } finally {
      activeJobs.delete(job.key)
    }
  }
  isProcessingQueue = false
}

// 启动/加入分轨任务；同一首歌复用同一个 Promise
export const run = async(input: RunJobInput): Promise<LX.Ktv.StemReadyResult> => {
  const { key } = input
  if (!KEY_PATTERN.test(key)) throw new Error('分轨任务标识无效')
  const existing = activeJobs.get(key)
  if (existing) return await existing
  const cachedMeta = readMeta(key)
  if (cachedMeta) {
    try {
      fs.rmSync(getTmpPcmPath(key), { force: true })
    } catch {}
    return buildReadyResult(key, cachedMeta)
  }
  if (!Number.isFinite(input.frames) || input.frames <= 0) throw new Error('音频时长无效')
  const expectedPcmPath = path.resolve(getTmpPcmPath(key))
  const pcmPath = path.resolve(input.pcmPath || '')
  if (pcmPath != expectedPcmPath) throw new Error('音频临时文件路径无效')
  let stat: fs.Stats
  try {
    stat = await fsp.stat(pcmPath)
  } catch {
    throw new Error('未找到待处理的音频数据')
  }
  if (stat.size < input.frames * 2 * 4) throw new Error('音频数据大小不匹配')
  const promise = new Promise<LX.Ktv.StemReadyResult>((resolve, reject) => {
    queuedJobs.push({
      key,
      musicId: input.musicInfo?.id ?? '',
      source: input.musicInfo?.source ?? '',
      musicInfo: input.musicInfo,
      pcmPath,
      frames: input.frames,
      resolve,
      reject,
    })
  })
  activeJobs.set(key, promise)
  void processQueue()
  return await promise
}

// 某首歌是否已有缓存好的伴奏分轨（短时缓存，避免会话状态频繁生成快照时反复读盘）
const STEM_EXIST_TTL = 2000
const stemExistCache = new Map<string, { value: boolean, at: number }>()
export const hasCachedStem = (musicInfo: LX.Music.MusicInfo | null | undefined): boolean => {
  if (!musicInfo?.id) return false
  let key = ''
  try {
    key = createStemKey(musicInfo)
  } catch {
    return false
  }
  const cached = stemExistCache.get(key)
  if (cached && Date.now() - cached.at < STEM_EXIST_TTL) return cached.value
  const value = !!readMeta(key)
  if (stemExistCache.size > 4000) stemExistCache.clear()
  stemExistCache.set(key, { value, at: Date.now() })
  return value
}

// 批量检测歌曲伴奏分轨是否已缓存（按 musicId 索引）
export const checkCachedStems = (musicInfos: LX.Music.MusicInfo[] | undefined | null): Record<string, boolean> => {
  const result: Record<string, boolean> = {}
  if (!Array.isArray(musicInfos)) return result
  for (const musicInfo of musicInfos) {
    if (!musicInfo?.id) continue
    result[musicInfo.id] = hasCachedStem(musicInfo)
  }
  return result
}

export const resolveStemFile = (key: string, fileName: string): { file: string, size: number } | null => {
  if (!KEY_PATTERN.test(key)) return null
  if (fileName != STEM_FILES.instrumental && fileName != STEM_FILES.vocal) return null
  loadCacheIndex()
  const entry = cacheIndex.get(key)
  if (!entry) return null
  const file = path.join(getCacheDir(), entry.dirName, fileName)
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return null
    return { file, size: stat.size }
  } catch {
    return null
  }
}

// 写入原曲音频缓存（按「歌名 - 歌手」文件夹存放，与伴奏分轨共用同一缓存目录与上限）
export const writeAudioCache = async(
  musicInfo: LX.Music.MusicInfo,
  buffer: ArrayBuffer | Buffer,
  mime: string,
): Promise<{ ok: boolean, message: string, key: string, size: number }> => {
  if (!musicInfo?.id || !musicInfo?.name) return { ok: false, message: '歌曲信息不完整', key: '', size: 0 }
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (!data.length) return { ok: false, message: '音频数据为空', key: '', size: 0 }
  const key = createStemKey(musicInfo)
  loadCacheIndex()
  const cacheDir = getCacheDir()
  ensureDir(cacheDir)
  const existingEntry = cacheIndex.get(key)
  const dirName = existingEntry?.dirName ?? pickAvailableDirName(buildCacheFolderBase(musicInfo), key)
  const dir = path.join(cacheDir, dirName)
  ensureDir(dir)
  const audioType = normalizeAudioType(mime)
  const audioFile = `audio.${getAudioExt(audioType)}`
  const existingMeta = readCacheMeta(dir)
  // 清理旧扩展名的音频文件，避免残留
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('audio.') && name != audioFile) {
        try {
          fs.rmSync(path.join(dir, name), { force: true })
        } catch {}
      }
    }
  } catch {}
  const tmpPath = path.join(dir, `${audioFile}.download`)
  await fsp.writeFile(tmpPath, data)
  await fsp.rename(tmpPath, path.join(dir, audioFile))
  const meta: StemMeta = {
    ...(existingMeta ?? {}),
    version: STEM_VERSION,
    key,
    musicId: musicInfo.id,
    source: musicInfo.source,
    name: musicInfo.name,
    singer: musicInfo.singer,
    audioFile,
    audioSize: data.length,
    audioType,
    audioAt: Date.now(),
    createdAt: Date.now(),
  }
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta))
  cacheIndex.set(key, { dirName, meta })
  stemExistCache.delete(key)
  void evictCache(key)
  return { ok: true, message: 'ok', key, size: data.length }
}

// 批量查询歌曲是否已缓存原曲音频 / 已分轨
export const getCacheStatus = (musicInfos: LX.Music.MusicInfo[] | undefined | null): Record<string, {
  key: string
  audio: boolean
  stem: boolean
}> => {
  const result: Record<string, { key: string, audio: boolean, stem: boolean }> = {}
  if (!Array.isArray(musicInfos)) return result
  loadCacheIndex()
  const cacheDir = getCacheDir()
  for (const info of musicInfos) {
    if (!info?.id) continue
    const key = createStemKey(info)
    const entry = cacheIndex.get(key)
    let audio = false
    let stem = false
    if (entry) {
      const dir = path.join(cacheDir, entry.dirName)
      const meta = readCacheMeta(dir)
      if (meta) {
        entry.meta = meta
        audio = hasValidAudio(dir, meta)
        stem = hasValidStems(dir)
      } else {
        cacheIndex.delete(key)
      }
    }
    result[info.id] = { key, audio, stem }
  }
  return result
}

// 读取已缓存原曲音频文件信息（供本地 HTTP 与浏览器发声复用）
export const resolveAudioFile = (key: string): { file: string, size: number, type: string } | null => {
  if (!KEY_PATTERN.test(key)) return null
  loadCacheIndex()
  const entry = cacheIndex.get(key)
  if (!entry) return null
  const dir = path.join(getCacheDir(), entry.dirName)
  const meta = readCacheMeta(dir)
  if (!meta || !isSafeAudioFile(meta.audioFile)) return null
  const file = path.join(dir, meta.audioFile)
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size <= 0) return null
    const ext = path.extname(file).slice(1).toLowerCase()
    return {
      file,
      size: stat.size,
      type: meta.audioType ?? AUDIO_MIME_BY_EXT[ext] ?? 'audio/mpeg',
    }
  } catch {
    return null
  }
}

export const resolveAudioFileByMusicInfo = (
  musicInfo: LX.Music.MusicInfo | null | undefined,
): { file: string, size: number, type: string } | null => {
  if (!musicInfo?.id) return null
  try {
    return resolveAudioFile(createStemKey(musicInfo))
  } catch {
    return null
  }
}

// 已缓存原曲的本地播放地址（无缓存或服务未启动时返回空字符串）
export const getCachedAudioUrl = (musicInfo: LX.Music.MusicInfo | null | undefined): string => {
  if (!musicInfo?.id || !serverPort) return ''
  const found = resolveAudioFileByMusicInfo(musicInfo)
  if (!found) return ''
  return `http://127.0.0.1:${serverPort}/ktv/cache-audio/${createStemKey(musicInfo)}`
}

// 取消当前正在运行的分轨任务（用于高优先级唱段打断空闲低优先级分轨）
export const cancelActive = () => {
  if (workerJob) resetWorker(new Error('分轨任务已取消'))
}

export const reset = () => {
  const pending = queuedJobs.splice(0)
  for (const job of pending) job.reject(new Error('分轨任务已取消'))
  for (const [key, promise] of activeJobs) {
    promise.catch(() => {})
    activeJobs.delete(key)
  }
  resetWorker()
  // 下次使用时重新扫描缓存目录，兼容用户在资源管理器中手动增删文件
  cacheIndex.clear()
  cacheIndexLoaded = false
  stemExistCache.clear()
  serverPort = ''
}
