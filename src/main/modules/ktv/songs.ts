import path from 'node:path'
import fs from 'node:fs'
import PY_DICT from '@common/utils/pinyin/pinyin.json'

// 「点过 / 收藏的歌」本地缓存索引：只有点过歌和收藏的歌才会进入缓存并参与空闲缓存/分轨
const MAX_SONGS = 2000
const INDEX_FILE = 'songs.json'
const FAVORITES_FILE = 'favorites.json'
const MAX_FAVORITES = 500
const INDEX_VERSION = 2

const dict = PY_DICT as Record<string, string[]>

interface StoredSong {
  musicInfo: LX.Music.MusicInfo
  initial: string
  charCount: number
  at: number
  // 是否被点歌过（点过）；false 表示仅因收藏而缓存
  ordered: boolean
  // 是否已有本地缓存文件夹（原曲/伴奏/封面/歌词）；文件夹被手动删除后会从列表移除
  cached?: boolean
}

const songs = new Map<string, StoredSong>()
let loaded = false
let favoritesLoaded = false
let favorites: LX.Music.MusicInfo[] = []
// 版本号：歌曲缓存或收藏变化时递增，渲染端低开销轮询是否需要重新拉取列表
let revision = 0
let saveTimer: NodeJS.Timeout | null = null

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

const getDataFilePath = (fileName: string) => {
  const dataPath = (global as any).lxDataPath
  if (!dataPath) return ''
  return path.join(dataPath, 'ktv', fileName)
}
const getIndexPath = () => {
  const dataPath = (global as any).lxDataPath
  if (!dataPath) return ''
  return path.join(dataPath, 'ktv', 'cache', INDEX_FILE)
}
const getLegacyIndexPath = () => getDataFilePath(INDEX_FILE)
const getFavoritesPath = () => getDataFilePath(FAVORITES_FILE)

const readFavoriteIds = (): Set<string> => {
  const ids = new Set<string>()
  try {
    const parsed = JSON.parse(fs.readFileSync(getFavoritesPath(), 'utf8'))
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item?.id) ids.add(item.id)
      }
    }
  } catch {}
  return ids
}

// 旧版歌曲索引混入了搜索/热门结果，迁移时只保留最近队列/已唱历史里的点过歌曲
const readRecentOrderedIds = (): Set<string> => {
  const ids = new Set<string>()
  try {
    const parsed = JSON.parse(fs.readFileSync(getDataFilePath('session.json'), 'utf8'))
    const addItem = (item: any) => {
      const id = item?.musicInfo?.id
      if (typeof id == 'string' && id) ids.add(id)
    }
    addItem(parsed?.nowPlaying)
    if (Array.isArray(parsed?.queue)) parsed.queue.forEach(addItem)
    if (Array.isArray(parsed?.history)) parsed.history.forEach(addItem)
  } catch {}
  return ids
}

const ensureLoaded = () => {
  if (loaded) return
  loaded = true
  const filePath = getIndexPath()
  if (!filePath) return
  try {
    // 旧版歌曲缓存索引在 ktv/songs.json，首次加载时迁移到统一缓存目录 ktv/cache/songs.json
    if (!fs.existsSync(filePath)) {
      const legacyPath = getLegacyIndexPath()
      if (legacyPath && fs.existsSync(legacyPath)) {
        try {
          fs.mkdirSync(path.dirname(filePath), { recursive: true })
          fs.renameSync(legacyPath, filePath)
        } catch {}
      }
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const entries: StoredSong[] = []
    let needResave = false
    if (Array.isArray(parsed)) {
      // 旧格式：包含搜索/热门结果，需要过滤成仅点过 + 收藏
      const orderedIds = readRecentOrderedIds()
      const allowedIds = new Set(orderedIds)
      for (const id of readFavoriteIds()) allowedIds.add(id)
      for (const raw of parsed) {
        const musicInfo = raw?.musicInfo
        if (!musicInfo?.id || !musicInfo.name || !allowedIds.has(musicInfo.id)) continue
        const name = String(musicInfo.name)
        entries.push({
          musicInfo,
          initial: typeof raw.initial == 'string' && raw.initial ? raw.initial : getInitial(name),
          charCount: Number(raw.charCount) > 0 ? Number(raw.charCount) : getCharCount(name),
          at: Number(raw.at) || 0,
          ordered: orderedIds.has(musicInfo.id),
          cached: raw.cached === true,
        })
      }
      needResave = true
    } else if (parsed && Array.isArray(parsed.entries)) {
      for (const raw of parsed.entries) {
        const musicInfo = raw?.musicInfo
        if (!musicInfo?.id || !musicInfo.name) continue
        const name = String(musicInfo.name)
        entries.push({
          musicInfo,
          initial: typeof raw.initial == 'string' && raw.initial ? raw.initial : getInitial(name),
          charCount: Number(raw.charCount) > 0 ? Number(raw.charCount) : getCharCount(name),
          at: Number(raw.at) || 0,
          ordered: raw.ordered === true,
          cached: raw.cached === true,
        })
      }
    }
    // 按时间从旧到新插入，保证 Map 的插入顺序就是淘汰顺序
    entries.sort((a, b) => a.at - b.at)
    for (const entry of entries) songs.set(entry.musicInfo.id, entry)
    while (songs.size > MAX_SONGS) {
      const firstKey = songs.keys().next().value
      if (firstKey == null) break
      songs.delete(firstKey)
    }
    if (needResave) scheduleSave()
  } catch {
    // 文件不存在或损坏时从空索引开始
  }
}

const upsertSong = (musicInfo: LX.Music.MusicInfo | undefined | null, ordered: boolean): boolean => {
  if (!musicInfo?.id || !musicInfo.name) return false
  ensureLoaded()
  const existing = songs.get(musicInfo.id)
  if (existing) {
    let changed = JSON.stringify(existing.musicInfo) != JSON.stringify(musicInfo)
    existing.musicInfo = musicInfo
    existing.at = Date.now()
    if (ordered && !existing.ordered) {
      existing.ordered = true
      changed = true
    }
    return changed
  }
  songs.set(musicInfo.id, {
    musicInfo,
    initial: getInitial(musicInfo.name),
    charCount: getCharCount(musicInfo.name),
    at: Date.now(),
    ordered,
    cached: false,
  })
  // 超出上限时按插入顺序淘汰最早的条目，避免无限增长
  while (songs.size > MAX_SONGS) {
    const firstKey = songs.keys().next().value
    if (firstKey == null) break
    songs.delete(firstKey)
  }
  return true
}

const pruneUnusedSongs = (favoriteIds: Set<string>): boolean => {
  let changed = false
  for (const [id, entry] of [...songs]) {
    if (entry.ordered || favoriteIds.has(id)) continue
    songs.delete(id)
    changed = true
  }
  return changed
}

// 收藏的歌也纳入本地缓存索引：重启后保留，并参与空闲时的缓存与分轨
const ensureFavoritesLoaded = () => {
  if (favoritesLoaded) return
  favoritesLoaded = true
  const filePath = getFavoritesPath()
  const list: LX.Music.MusicInfo[] = []
  if (filePath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item?.id || !item?.name) continue
          list.push(item)
          if (upsertSong(item, false)) revision++
          if (list.length >= MAX_FAVORITES) break
        }
      }
    } catch {
      // 文件不存在或损坏时从空收藏开始
    }
  }
  favorites = list
  const favoriteIds = new Set(list.map(item => item.id))
  if (pruneUnusedSongs(favoriteIds)) revision++
}

const writeJson = (filePath: string, data: unknown, label: string) => {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(data))
  } catch (err) {
    console.error(`Write KTV ${label} failed:`, err)
  }
}

export const flush = () => {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const filePath = getIndexPath()
  if (filePath && loaded) {
    writeJson(filePath, { version: INDEX_VERSION, entries: [...songs.values()] }, 'songs index')
  }
  const favoritesPath = getFavoritesPath()
  if (favoritesPath && favoritesLoaded) writeJson(favoritesPath, favorites, 'favorites')
}

const scheduleSave = () => {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    flush()
  }, 400)
}

export const getRevision = () => revision

// 点歌时调用：把歌曲加入缓存索引并标记为「点过」
export const addSong = (musicInfo: LX.Music.MusicInfo | undefined | null) => {
  if (!musicInfo?.id || !musicInfo.name) return
  const changed = upsertSong(musicInfo, true)
  if (changed) revision++
  scheduleSave()
}

// 标记歌曲已有本地缓存文件夹
export const markCachedById = (id: string) => {
  if (!id) return
  ensureLoaded()
  ensureFavoritesLoaded()
  const entry = songs.get(id)
  if (!entry || entry.cached) return
  entry.cached = true
  revision++
  scheduleSave()
}

// 清除缓存标记（例如缓存超限自动淘汰），歌曲仍保留在缓存列表中等待重新缓存
export const unmarkCachedById = (id: string) => {
  if (!id) return
  ensureLoaded()
  ensureFavoritesLoaded()
  const entry = songs.get(id)
  if (!entry || !entry.cached) return
  entry.cached = false
  revision++
  scheduleSave()
}

// 是否有可用的缓存文件（用户手动删空文件夹时视为已删除）
const hasCacheContentFile = (names: string[]) => names.some(name =>
  /^(?:原曲|audio|封面)\./i.test(name) ||
  name == '伴奏.wav' ||
  name == '人声.wav' ||
  name == 'instrumental.wav' ||
  name == 'vocals.wav' ||
  name == '歌词.json',
)

// 扫描当前磁盘上实际存在的缓存歌曲文件夹
const getExistingCacheMusicIds = (): Set<string> => {
  const ids = new Set<string>()
  const dataPath = (global as any).lxDataPath
  if (!dataPath) return ids
  const cacheDir = path.join(dataPath, 'ktv', 'cache')
  try {
    for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name == 'tmp' || entry.name == 'covers' || entry.name == 'lyrics') continue
      try {
        const dir = path.join(cacheDir, entry.name)
        if (!hasCacheContentFile(fs.readdirSync(dir))) continue
        let metaPath = path.join(dir, '歌曲信息.json')
        if (!fs.existsSync(metaPath)) metaPath = path.join(dir, 'meta.json')
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
        if (typeof meta?.musicId == 'string' && meta.musicId) ids.add(meta.musicId)
      } catch {}
    }
  } catch {}
  return ids
}

// 用户在资源管理器里删除了缓存文件夹后，界面列表同步移除对应歌曲
const pruneMissingCachedSongs = () => {
  let hasCached = false
  for (const entry of songs.values()) {
    if (entry.cached) {
      hasCached = true
      break
    }
  }
  if (!hasCached) return
  const existingIds = getExistingCacheMusicIds()
  let changed = false
  for (const [id, entry] of [...songs]) {
    if (!entry.cached || existingIds.has(id)) continue
    songs.delete(id)
    const favoriteIndex = favorites.findIndex(item => item.id == id)
    if (favoriteIndex >= 0) favorites.splice(favoriteIndex, 1)
    changed = true
  }
  if (!changed) return
  revision++
  scheduleSave()
}

export const query = (options: { initial?: string, charCount?: number } = {}): LX.Ktv.SongIndexResult => {
  ensureLoaded()
  ensureFavoritesLoaded()
  pruneMissingCachedSongs()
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

// 已缓存歌曲列表（点过和收藏的歌，最近点过的排前面）
export const getAll = (): LX.Music.MusicInfo[] => {
  ensureLoaded()
  ensureFavoritesLoaded()
  pruneMissingCachedSongs()
  return [...songs.values()].sort((a, b) => b.at - a.at).map(entry => entry.musicInfo)
}

// 手机端同步收藏列表到主机：收藏歌曲写入缓存索引并持久化，取消收藏且没点过的歌移出缓存列表
export const setFavorites = (list: LX.Music.MusicInfo[] | undefined | null): { ok: boolean, total: number } => {
  if (!Array.isArray(list)) return { ok: false, total: favorites.length }
  ensureFavoritesLoaded()
  const seen = new Set<string>()
  const next: LX.Music.MusicInfo[] = []
  for (const item of list) {
    if (!item?.id || !item?.name || seen.has(item.id)) continue
    seen.add(item.id)
    next.push(item)
    if (upsertSong(item, false)) revision++
    if (next.length >= MAX_FAVORITES) break
  }
  favorites = next
  pruneUnusedSongs(seen)
  revision++
  scheduleSave()
  return { ok: true, total: favorites.length }
}

export const getFavorites = (): LX.Music.MusicInfo[] => {
  ensureFavoritesLoaded()
  return [...favorites]
}

export const findSongById = (id: string): LX.Music.MusicInfo | null => {
  if (!id) return null
  ensureLoaded()
  ensureFavoritesLoaded()
  return songs.get(id)?.musicInfo ?? favorites.find(item => item.id == id) ?? null
}

export const getCount = (): number => {
  ensureLoaded()
  ensureFavoritesLoaded()
  pruneMissingCachedSongs()
  return songs.size
}

// 歌曲缓存文件占用（songs.json）
export const getCacheBytes = (): number => {
  try {
    return fs.statSync(getIndexPath()).size
  } catch {
    return 0
  }
}

// 从缓存列表移除单首歌曲（同时移除其收藏记录，避免重启或收藏同步后重新出现）
export const removeSong = (id: string): boolean => {
  if (!id) return false
  ensureLoaded()
  ensureFavoritesLoaded()
  let changed = false
  if (songs.delete(id)) changed = true
  const favoriteIndex = favorites.findIndex(item => item.id == id)
  if (favoriteIndex >= 0) {
    favorites.splice(favoriteIndex, 1)
    changed = true
  }
  if (!changed) return false
  revision++
  scheduleSave()
  return true
}

// 清空歌曲缓存列表，收藏保留并继续留在缓存列表中
export const clearCache = () => {
  ensureLoaded()
  ensureFavoritesLoaded()
  const keep = [...favorites]
  songs.clear()
  for (const item of keep) upsertSong(item, false)
  revision++
  scheduleSave()
}
