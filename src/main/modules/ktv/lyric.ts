import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { request } from './bridge'
import * as stems from './stems'

// 逐字歌词缓存：内存 LRU + 本地磁盘持久化，与封面/音频同放在「歌名 - 歌手」文件夹内（歌词.json）
const MAX_CACHE = 10
const LYRIC_FILE = '歌词.json'
const WORD_EXP = /<(\d+),(\d+)>([^<]*)/g
const TIME_TAG_EXP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const cache = new Map<string, LX.Ktv.LyricPayload>()

const getLegacyLyricDir = () => {
  const dataPath = (global as any).lxDataPath
  if (!dataPath) return ''
  return path.join(dataPath, 'ktv', 'cache', 'lyrics')
}

const trimMemoryCache = () => {
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest == null) break
    cache.delete(oldest)
  }
}

const readDiskCache = (musicInfo: LX.Music.MusicInfo): LX.Ktv.LyricPayload | null => {
  const target = stems.getSongCacheTarget(musicInfo)
  if (!target) return null
  const filePath = path.join(target.dir, LYRIC_FILE)
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || !Array.isArray(parsed.lines) || !parsed.lines.length) return null
    return {
      queueId: null,
      musicInfoId: parsed.musicInfoId ?? musicInfo.id,
      hasWordByWord: parsed.hasWordByWord === true,
      lines: parsed.lines,
    }
  } catch {
    return null
  }
}

const writeDiskCache = async(musicInfo: LX.Music.MusicInfo, payload: LX.Ktv.LyricPayload) => {
  const target = await stems.ensureSongCacheTarget(musicInfo)
  if (!target) return
  try {
    await fsp.mkdir(target.dir, { recursive: true })
    const filePath = path.join(target.dir, LYRIC_FILE)
    const tmpPath = `${filePath}.tmp`
    await fsp.writeFile(tmpPath, JSON.stringify({
      version: 1,
      musicInfoId: payload.musicInfoId,
      hasWordByWord: payload.hasWordByWord,
      lines: payload.lines,
      savedAt: Date.now(),
    }))
    await fsp.rename(tmpPath, filePath)
    const size = fs.statSync(filePath).size
    await stems.patchSongCacheMeta(target.key, { lyricSize: size })
  } catch {}
}

const toMs = (minute: string, second: string, fraction?: string) => {
  const ms = fraction ? Number(fraction.padEnd(3, '0')) : 0
  return (Number(minute) || 0) * 60000 + (Number(second) || 0) * 1000 + (Number.isFinite(ms) ? ms : 0)
}

interface TimedLine {
  start: number
  content: string
  // 保留逐字标签的原始文本，用于解析每个字的起止时间
  raw: string
}

const parseTimedLines = (text: string): TimedLine[] => {
  const result: TimedLine[] = []
  if (!text) return result
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const raw = line.replace(TIME_TAG_EXP, '').trim()
    const content = raw.replace(/<\d+,\d+>/g, '').trim()
    if (!content) continue
    TIME_TAG_EXP.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = TIME_TAG_EXP.exec(line)) != null) {
      result.push({ start: toMs(match[1], match[2], match[3]), content, raw })
    }
  }
  result.sort((a, b) => a.start - b.start)
  return result
}

const parseWords = (content: string, lineStart: number): LX.Ktv.LyricWord[] => {
  const words: LX.Ktv.LyricWord[] = []
  WORD_EXP.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = WORD_EXP.exec(content)) != null) {
    const text = match[3]
    if (!text) continue
    const start = lineStart + Number(match[1])
    const duration = Number(match[2])
    words.push({ start, end: duration > 0 ? start + duration : 0, text })
  }
  return words
}

export const buildLyricPayload = (raw: LX.Ktv.RawLyricInfo | null | undefined, queueId: string | null, musicInfoId: string | null): LX.Ktv.LyricPayload => {
  const lxlyric = typeof raw?.lxlyric == 'string' && /<\d+,\d+>/.test(raw.lxlyric) ? raw.lxlyric : ''
  const hasLxlyric = !!lxlyric
  const source = hasLxlyric ? lxlyric : (raw?.lyric ?? '')
  const lines: LX.Ktv.LyricLine[] = parseTimedLines(source).map(({ start, content, raw }) => ({
    start,
    end: 0,
    text: content,
    words: hasLxlyric ? parseWords(raw, start) : [],
  })).filter(line => line.text)

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const nextStart = lines[index + 1]?.start
    const lastWord = line.words.length ? line.words[line.words.length - 1] : null
    let end = lastWord?.end ? lastWord.end : line.start + 4000
    // 歌词行尾不能超过下一行的开始时间，否则高亮会多停留
    if (nextStart != null && nextStart > line.start && end > nextStart) end = nextStart
    if (end <= line.start) end = nextStart != null && nextStart > line.start ? nextStart : line.start + 4000
    line.end = end
    for (let wordIndex = 0; wordIndex < line.words.length; wordIndex++) {
      const word = line.words[wordIndex]
      if (!word.end) word.end = line.words[wordIndex + 1]?.start ?? end
      if (word.end < word.start) word.end = line.start
    }
  }

  return {
    queueId,
    musicInfoId,
    hasWordByWord: hasLxlyric && lines.some(line => line.words.length > 0),
    lines,
  }
}

export const getLyric = async(musicInfo: LX.Music.MusicInfo, queueId: string | null): Promise<LX.Ktv.LyricPayload> => {
  const cacheKey = `${musicInfo.source}_${musicInfo.id}`
  const cached = cache.get(cacheKey)
  if (cached) {
    // 命中后移到队尾，保证淘汰的是最久没用到的歌词
    cache.delete(cacheKey)
    cache.set(cacheKey, cached)
    return { ...cached, queueId }
  }
  const diskCached = readDiskCache(musicInfo)
  if (diskCached) {
    cache.set(cacheKey, diskCached)
    trimMemoryCache()
    return { ...diskCached, queueId }
  }
  const raw = await request<LX.Ktv.RawLyricInfo>('lyric', { musicInfo }, 20000)
  const payload = buildLyricPayload(raw, queueId, musicInfo.id)
  if (payload.lines.length) {
    const stored = { ...payload, queueId: null }
    cache.set(cacheKey, stored)
    trimMemoryCache()
    void writeDiskCache(musicInfo, stored)
  }
  return payload
}

// 仅清空内存缓存；磁盘缓存跨重启保留
export const clearLyricCache = () => {
  cache.clear()
}

// 删除单首歌曲的歌词缓存
export const removeLyricDiskCache = async(musicInfo: LX.Music.MusicInfo | null | undefined): Promise<number> => {
  if (!musicInfo?.id || !musicInfo?.source) return 0
  cache.delete(`${musicInfo.source}_${musicInfo.id}`)
  const target = stems.getSongCacheTarget(musicInfo)
  if (!target) return 0
  const filePath = path.join(target.dir, LYRIC_FILE)
  let size = 0
  try {
    size = fs.statSync(filePath).size
    await fsp.rm(filePath, { force: true })
  } catch {
    size = 0
  }
  await stems.patchSongCacheMeta(target.key, { lyricSize: undefined })
  return size
}

// 清理旧版独立歌词目录（新版歌词在歌曲文件夹内，随清空缓存一并删除）
export const clearLyricDiskCache = async(): Promise<number> => {
  cache.clear()
  const dir = getLegacyLyricDir()
  if (!dir) return 0
  let freedBytes = 0
  try {
    for (const name of await fsp.readdir(dir)) {
      const filePath = path.join(dir, name)
      try {
        freedBytes += fs.statSync(filePath).size
        await fsp.rm(filePath, { force: true, recursive: true })
      } catch {}
    }
  } catch {}
  return freedBytes
}
