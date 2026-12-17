import { request } from './bridge'

// 逐字歌词缓存：同一首歌在队列里重复出现时不再走渲染进程取一次
const MAX_CACHE = 10
const WORD_EXP = /<(\d+),(\d+)>([^<]*)/g
const TIME_TAG_EXP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const cache = new Map<string, LX.Ktv.LyricPayload>()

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
  const raw = await request<LX.Ktv.RawLyricInfo>('lyric', { musicInfo }, 20000)
  const payload = buildLyricPayload(raw, queueId, musicInfo.id)
  if (payload.lines.length) {
    cache.set(cacheKey, payload)
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest != null) cache.delete(oldest)
    }
  }
  return payload
}

export const clearLyricCache = () => {
  cache.clear()
}
