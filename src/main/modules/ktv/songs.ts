import PY_DICT from '@common/utils/pinyin/pinyin.json'

// 「家人搜过/点过的歌」内存索引：用于手机端首字母 + 字数点歌，重启即清空（家庭场景可接受）
const MAX_SONGS = 2000

const dict = PY_DICT as Record<string, string[]>

interface StoredSong {
  musicInfo: LX.Music.MusicInfo
  initial: string
  charCount: number
  at: number
}

const songs = new Map<string, StoredSong>()

// 取歌名的拼音首字母：拉丁字母直接大写；数字开头归到 #；跳过符号，命中首个汉字或字母
const getInitial = (value: string): string => {
  for (const char of value) {
    if (/\s/.test(char)) continue
    if (/[0-9]/.test(char)) return '#'
    if (/[a-zA-Z]/.test(char)) return char.toUpperCase()
    const pinyin = dict[char]
    if (pinyin?.[0]) return pinyin[0].charAt(0).toUpperCase()
  }
  return '#'
}

const getCharCount = (name: string) => name.replace(/\s+/g, '').length

export const addSong = (musicInfo: LX.Music.MusicInfo | undefined | null) => {
  if (!musicInfo?.id || !musicInfo.name) return
  const existing = songs.get(musicInfo.id)
  if (existing) {
    existing.musicInfo = musicInfo
    existing.at = Date.now()
    return
  }
  songs.set(musicInfo.id, {
    musicInfo,
    initial: getInitial(musicInfo.name),
    charCount: getCharCount(musicInfo.name),
    at: Date.now(),
  })
  // 超出上限时按插入顺序淘汰最早的条目，避免无限增长
  while (songs.size > MAX_SONGS) {
    const firstKey = songs.keys().next().value
    if (firstKey == null) break
    songs.delete(firstKey)
  }
}

export const addSongs = (list: LX.Music.MusicInfo[] | undefined | null) => {
  if (!Array.isArray(list)) return
  for (const item of list) addSong(item)
}

export const query = (options: { initial?: string, charCount?: number } = {}): LX.Ktv.SongIndexResult => {
  const initial = (options.initial ?? '').trim().toUpperCase()
  const charCount = Number(options.charCount) || 0
  const counts: Record<string, number> = {}
  const items: LX.Ktv.IndexedSong[] = []
  for (const entry of songs.values()) {
    counts[entry.initial] = (counts[entry.initial] ?? 0) + 1
    if (initial && entry.initial != initial) continue
    if (charCount > 0) {
      if (charCount >= 5 ? entry.charCount < 5 : entry.charCount != charCount) continue
    }
    items.push({ musicInfo: entry.musicInfo, initial: entry.initial, charCount: entry.charCount })
  }
  items.sort((a, b) => a.initial.localeCompare(b.initial) || (a.musicInfo.name ?? '').localeCompare(b.musicInfo.name ?? ''))
  return { items, total: items.length, counts }
}
