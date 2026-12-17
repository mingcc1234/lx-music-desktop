import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { app } from 'electron'
import { randomBytes } from 'node:crypto'

// 录音总容量上限（LRU 淘汰最旧的），默认 500MB
const MAX_TOTAL_BYTES = 500 * 1024 * 1024
const INDEX_FILE = 'index.json'

interface RecordingMeta {
  id: string
  name: string
  singer: string
  source: string
  file: string
  size: number
  duration: number
  createdAt: number
  musicInfo: LX.Music.MusicInfo
}

let indexCache: RecordingMeta[] | null = null

const getDir = () => path.join((global as any).lxDataPath ?? '', 'ktv', 'recordings')

const ensureDir = () => {
  const dir = getDir()
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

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
  }
  if (changed) writeIndex(list)
}

export const list = async(): Promise<LX.Ktv.RecordingItem[]> => {
  const dir = getDir()
  const result: LX.Ktv.RecordingItem[] = []
  for (const meta of readIndex()) {
    const filePath = path.join(dir, meta.file)
    let size = meta.size
    try {
      size = (await fsp.stat(filePath)).size
    } catch {
      // 文件缺失，跳过
      continue
    }
    result.push({
      id: meta.id,
      musicInfo: meta.musicInfo,
      size,
      duration: meta.duration,
      createdAt: meta.createdAt,
      url: `/ktv/recording/${encodeURIComponent(meta.id)}`,
    })
  }
  return result.sort((a, b) => b.createdAt - a.createdAt)
}

export const add = async(
  info: { musicInfo: LX.Music.MusicInfo, duration?: number },
  buffer: Buffer,
): Promise<LX.Ktv.RecordingItem | null> => {
  if (!buffer?.length) return null
  const dir = ensureDir()
  const id = `r_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
  const file = `${id}.webm`
  try {
    await fsp.writeFile(path.join(dir, file), buffer)
  } catch (err) {
    console.error('Write KTV recording failed:', err)
    return null
  }
  const meta: RecordingMeta = {
    id,
    name: info.musicInfo?.name ?? '未命名',
    singer: info.musicInfo?.singer ?? '',
    source: info.musicInfo?.source ?? '',
    file,
    size: buffer.length,
    duration: Number(info.duration) || 0,
    createdAt: Date.now(),
    musicInfo: info.musicInfo,
  }
  const list = readIndex()
  list.push(meta)
  writeIndex(list)
  await enforceLimit()
  return {
    id,
    musicInfo: meta.musicInfo,
    size: meta.size,
    duration: meta.duration,
    createdAt: meta.createdAt,
    url: `/ktv/recording/${encodeURIComponent(id)}`,
  }
}

export const remove = async(id: string): Promise<{ ok: boolean, message: string }> => {
  const list = readIndex()
  const found = list.find(item => item.id == id)
  if (!found) return { ok: false, message: '录音不存在' }
  try {
    await fsp.unlink(path.join(getDir(), found.file))
  } catch {}
  writeIndex(list.filter(item => item.id != id))
  return { ok: true, message: '已删除' }
}

export const getFilePath = (id: string): { file: string, meta: RecordingMeta } | null => {
  const found = readIndex().find(item => item.id == id)
  if (!found) return null
  const file = path.join(getDir(), found.file)
  if (!fs.existsSync(file)) return null
  return { file, meta: found }
}

const sanitize = (text: string) => String(text ?? '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 60)

// 导出到系统下载目录
export const exportOne = async(id: string): Promise<{ ok: boolean, message: string, path?: string }> => {
  const found = getFilePath(id)
  if (!found) return { ok: false, message: '录音不存在' }
  const base = sanitize(`${found.meta.name}-${found.meta.singer}`) || 'ktv-recording'
  let target = path.join(app.getPath('downloads'), `${base}.webm`)
  let i = 1
  while (fs.existsSync(target)) {
    target = path.join(app.getPath('downloads'), `${base}-${i}.webm`)
    i++
  }
  try {
    await fsp.copyFile(found.file, target)
  } catch (err: any) {
    return { ok: false, message: err?.message ?? '导出失败' }
  }
  return { ok: true, message: `已导出到下载目录：${path.basename(target)}`, path: target }
}

export const reset = () => {
  indexCache = null
}
