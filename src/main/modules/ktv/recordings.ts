import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { randomBytes } from 'node:crypto'

// 录音总容量上限（LRU 淘汰最旧的），默认 500MB
export const MAX_TOTAL_BYTES = 500 * 1024 * 1024
const INDEX_FILE = 'index.json'

export type RecordingPart = 'voice' | 'accompaniment'

interface RecordingMeta {
  id: string
  name: string
  singer: string
  // 点歌人昵称（用作录音文件名前缀）
  requestedBy?: string
  source: string
  // 人声轨文件名（录音主文件）
  file: string
  // 伴奏轨文件名（同步录制，存在时可在回放时叠加伴奏）
  accompanimentFile?: string
  size: number
  duration: number
  createdAt: number
  musicInfo: LX.Music.MusicInfo
}

let indexCache: RecordingMeta[] | null = null

export const createId = () => `r_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`

const getDir = () => path.join((global as any).lxDataPath ?? '', 'ktv', 'recordings')

const ensureDir = () => {
  const dir = getDir()
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

// 所有录音文件（人声轨、伴奏轨、索引）统一存放在这个文件夹
export const getDirPath = () => ensureDir()

const getIndexPath = () => path.join(ensureDir(), INDEX_FILE)

const readIndex = (): RecordingMeta[] => {
  if (indexCache) return indexCache
  try {
    const parsed = JSON.parse(fs.readFileSync(getIndexPath(), 'utf8'))
    indexCache = Array.isArray(parsed) ? parsed : []
  } catch {
    indexCache = []
  }
  return indexCache
}

const writeIndex = (list: RecordingMeta[]) => {
  indexCache = list
  try {
    fs.writeFileSync(getIndexPath(), JSON.stringify(list))
  } catch (err) {
    console.error('Write KTV recording index failed:', err)
  }
}

const getFileSize = async(filePath: string): Promise<number> => {
  try {
    return (await fsp.stat(filePath)).size
  } catch {
    return 0
  }
}

const calcMetaSize = async(meta: RecordingMeta): Promise<number> => {
  const dir = getDir()
  let size = await getFileSize(path.join(dir, meta.file))
  if (meta.accompanimentFile) size += await getFileSize(path.join(dir, meta.accompanimentFile))
  return size
}

// 超出容量上限时按时间从旧到新淘汰，至少保留一条
const enforceLimit = async() => {
  const dir = getDir()
  const list = readIndex().sort((a, b) => a.createdAt - b.createdAt)
  let total = list.reduce((sum, item) => sum + item.size, 0)
  let changed = false
  while (total > MAX_TOTAL_BYTES && list.length > 1) {
    const oldest = list.shift()
    if (!oldest) break
    total -= oldest.size
    changed = true
    try {
      await fsp.unlink(path.join(dir, oldest.file))
    } catch {}
    if (oldest.accompanimentFile) {
      try {
        await fsp.unlink(path.join(dir, oldest.accompanimentFile))
      } catch {}
    }
  }
  if (changed) writeIndex(list)
}

const sanitize = (text: unknown) => String(text ?? '')
  .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
  .replace(/\s+/g, ' ')
  .replace(/^[\s.]+|[\s.]+$/g, '')
  .slice(0, 40)

// 录音文件名：昵称-歌曲名-歌手
const buildFileBaseName = (meta: { requestedBy?: string, name?: string, singer?: string }) => {
  const parts = [meta.requestedBy, meta.name, meta.singer].map(sanitize).filter(Boolean)
  return parts.join('-') || 'ktv-recording'
}

// 同名文件存在时追加序号，避免互相覆盖
const makeUniqueFileName = (base: string, ext: string, list?: RecordingMeta[]) => {
  const dir = getDir()
  const used = new Set<string>()
  for (const item of list ?? readIndex()) {
    if (item.file) used.add(item.file)
    if (item.accompanimentFile) used.add(item.accompanimentFile)
  }
  let fileName = `${base}${ext}`
  let index = 2
  while (used.has(fileName) || fs.existsSync(path.join(dir, fileName))) {
    fileName = `${base} (${index})${ext}`
    index++
  }
  return fileName
}

// 录音开始时先登记元信息，保证手机人声上传与电脑伴奏保存到达顺序任意都能归并到同一首
export const begin = (id: string, musicInfo: LX.Music.MusicInfo, requestedBy?: string): void => {
  if (!id || !musicInfo) return
  ensureDir()
  const list = readIndex()
  const existed = list.find(item => item.id == id)
  const nickname = String(requestedBy ?? '').trim()
  if (existed) {
    existed.musicInfo = musicInfo
    existed.name = musicInfo.name ?? '未命名'
    existed.singer = musicInfo.singer ?? ''
    existed.source = musicInfo.source ?? ''
    if (nickname) existed.requestedBy = nickname
  } else {
    const name = musicInfo.name ?? '未命名'
    const singer = musicInfo.singer ?? ''
    list.push({
      id,
      name,
      singer,
      requestedBy: nickname,
      source: musicInfo.source ?? '',
      file: makeUniqueFileName(buildFileBaseName({ requestedBy: nickname, name, singer }), '.webm', list),
      size: 0,
      duration: 0,
      createdAt: Date.now(),
      musicInfo,
    })
  }
  writeIndex(list)
}

export const hasMeta = (id: string): boolean => readIndex().some(item => item.id == id)

// 保存某一轨录音：human 人声轨（手机上传或电脑录制）/ accompaniment 电脑同步录制的伴奏轨
export const savePart = async(
  id: string,
  part: RecordingPart,
  buffer: Buffer,
  duration?: number,
): Promise<boolean> => {
  if (!id || !buffer?.length) return false
  const list = readIndex()
  const meta = list.find(item => item.id == id)
  if (!meta) return false
  const dir = ensureDir()
  let fileName = part == 'voice' ? meta.file : meta.accompanimentFile
  if (!fileName) {
    fileName = part == 'voice'
      ? `${id}.webm`
      : makeUniqueFileName(`${buildFileBaseName(meta)}-伴奏`, '.webm', list)
  }
  try {
    await fsp.writeFile(path.join(dir, fileName), buffer)
  } catch (err) {
    console.error('Write KTV recording failed:', err)
    return false
  }
  if (part == 'accompaniment') meta.accompanimentFile = fileName
  const numDuration = Number(duration)
  if (Number.isFinite(numDuration) && numDuration > 0) meta.duration = numDuration
  meta.size = await calcMetaSize(meta)
  writeIndex(list)
  await enforceLimit()
  return true
}

export const list = async(): Promise<LX.Ktv.RecordingItem[]> => {
  const dir = getDir()
  const result: LX.Ktv.RecordingItem[] = []
  for (const meta of readIndex()) {
    const filePath = path.join(dir, meta.file)
    let size = 0
    try {
      size = (await fsp.stat(filePath)).size
    } catch {
      // 人声轨尚未到达（手机录音上传中）或文件缺失，不展示
      continue
    }
    let accompaniment = false
    const accompanimentFile = meta.accompanimentFile
    if (accompanimentFile) {
      const exists = await fsp.stat(path.join(dir, accompanimentFile)).then(stat => stat.size > 0).catch(() => false)
      if (exists) {
        accompaniment = true
        size += await getFileSize(path.join(dir, accompanimentFile))
      }
    }
    const item: LX.Ktv.RecordingItem = {
      id: meta.id,
      musicInfo: meta.musicInfo,
      size,
      duration: meta.duration,
      createdAt: meta.createdAt,
      url: `/ktv/recording/${encodeURIComponent(meta.id)}`,
    }
    if (accompaniment) item.accompanimentUrl = `/ktv/recording/${encodeURIComponent(meta.id)}/accompaniment`
    result.push(item)
  }
  return result.sort((a, b) => b.createdAt - a.createdAt)
}

// 录音文件夹信息（供桌面端录音管理模块展示）
export const getInfo = async(): Promise<{ dir: string, usedBytes: number, maxBytes: number, count: number }> => {
  const items = await list()
  return {
    dir: ensureDir(),
    usedBytes: items.reduce((sum, item) => sum + (Number(item.size) || 0), 0),
    maxBytes: MAX_TOTAL_BYTES,
    count: items.length,
  }
}

export const remove = async(id: string): Promise<{ ok: boolean, message: string }> => {
  const list = readIndex()
  const found = list.find(item => item.id == id)
  if (!found) return { ok: false, message: '录音不存在' }
  const dir = getDir()
  try {
    await fsp.unlink(path.join(dir, found.file))
  } catch {}
  if (found.accompanimentFile) {
    try {
      await fsp.unlink(path.join(dir, found.accompanimentFile))
    } catch {}
  }
  writeIndex(list.filter(item => item.id != id))
  return { ok: true, message: '已删除' }
}

export const getFilePath = (id: string, part: RecordingPart = 'voice'): { file: string, meta: RecordingMeta } | null => {
  const found = readIndex().find(item => item.id == id)
  if (!found) return null
  const fileName = part == 'accompaniment' ? found.accompanimentFile : found.file
  if (!fileName) return null
  const file = path.join(getDir(), fileName)
  if (!fs.existsSync(file)) return null
  return { file, meta: found }
}

// 下载到手机/浏览器时使用的文件名（与录音文件名一致：昵称-歌曲名-歌手）
export const getDownloadFileName = (id: string, part: RecordingPart = 'voice'): string => {
  const meta = readIndex().find(item => item.id == id)
  const base = meta ? buildFileBaseName(meta) : 'ktv-recording'
  return `${base}${part == 'accompaniment' ? '-伴奏' : ''}.webm`
}

export const reset = () => {
  indexCache = null
}
