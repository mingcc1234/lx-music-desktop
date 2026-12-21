import { markRaw } from '@common/utils/vueTools'
import { toNewMusicInfo } from '@common/utils/tools'
import { deduplicationList } from '@renderer/utils'
import music from '@renderer/utils/musicSdk'
import { ktv } from '@renderer/store/ktv'
import { sendKtvAction } from '@renderer/utils/ipc'

const SEARCH_LIMIT = 10
const MAX_RESULT = 40
const HOT_PER_SOURCE = 15
// 各榜单在每个音源里挑榜的关键词优先级：先精确匹配，再按顺序包含匹配
const BOARD_RULES: Record<LX.Ktv.BoardType, { keywords: string[], fallbackFirst?: boolean }> = {
  hot: { keywords: ['热歌榜', 'TOP500', '热歌', '飙升榜'], fallbackFirst: true },
  ktv: { keywords: ['KTV唛榜', 'K歌金曲榜', 'KTV点唱榜', 'KTV榜', 'KTV', 'K歌', '点唱'] },
  new: { keywords: ['新歌榜', '新歌'] },
  rising: { keywords: ['飙升榜', '飙升'] },
  douyin: { keywords: ['抖音热歌榜', '抖快榜', '抖音榜', '网络热歌榜', '抖音', '抖快', '网络热歌'] },
}

const pickBoard = (boardList: any[], rule: { keywords: string[], fallbackFirst?: boolean }) => {
  for (const keyword of rule.keywords) {
    const board = boardList.find(item => item.name === keyword)
    if (board) return board
  }
  for (const keyword of rule.keywords) {
    const board = boardList.find(item => item.name?.includes(keyword))
    if (board) return board
  }
  return rule.fallbackFirst ? boardList[0] : null
}

export const searchMusic = async(keyword: string): Promise<LX.Music.MusicInfo[]> => {
  const sdk = music as any
  const tasks = sdk.sources.map(({ id }: { id: string }) => {
    const search = sdk[id]?.musicSearch?.search
    if (typeof search != 'function') return Promise.resolve(null)
    return sdk[id].musicSearch.search(keyword, 1, SEARCH_LIMIT).catch(() => null)
  })
  const results = await Promise.all(tasks)
  const list: LX.Music.MusicInfo[] = []
  for (const result of results) {
    if (!result?.list) continue
    for (const item of result.list) list.push(markRaw(toNewMusicInfo(item)))
  }
  return deduplicationList(list).slice(0, MAX_RESULT)
}

// 榜单点歌：按榜单类型聚合各音源对应榜单首页
export const getBoardSongs = async(type: LX.Ktv.BoardType): Promise<LX.Music.MusicInfo[]> => {
  const rule = BOARD_RULES[type]
  if (!rule) return []
  const sdk = music as any
  const list: LX.Music.MusicInfo[] = []
  const tasks = sdk.sources.map(async({ id }: { id: string }) => {
    try {
      const leaderboard = sdk[id]?.leaderboard
      if (typeof leaderboard?.getBoards != 'function' || typeof leaderboard?.getList != 'function') return
      const boards = await leaderboard.getBoards()
      const boardList: any[] = boards?.list ?? []
      if (!boardList.length) return
      const board = pickBoard(boardList, rule)
      if (!board) return
      const result = await leaderboard.getList(board.bangid, 1)
      for (const item of (result?.list ?? []).slice(0, HOT_PER_SOURCE)) list.push(markRaw(toNewMusicInfo(item)))
    } catch {
      // 单个音源失败不影响整体
    }
  })
  await Promise.all(tasks)
  return deduplicationList(list).slice(0, MAX_RESULT)
}

// 热门榜：聚合各音源「热歌」榜首页，作为开唱时的兜底曲源
export const getHotSongs = async(): Promise<LX.Music.MusicInfo[]> => getBoardSongs('hot')

let cachedSongsRevision = -1

// 读取主进程持久化的已缓存歌曲列表；force=false 时先比对版本号，未变化直接复用
export const loadCachedSongs = async(force = true): Promise<LX.Music.MusicInfo[]> => {
  try {
    if (!force) {
      const revision = await sendKtvAction<number>('songsRevision')
      if (revision === cachedSongsRevision) return ktv.cachedSongs
    }
    const result = await sendKtvAction<{ revision: number, list: LX.Music.MusicInfo[], favoriteIds?: string[] }>('songs')
    // eslint-disable-next-line require-atomic-updates
    cachedSongsRevision = Number(result?.revision) || 0
    ktv.cachedSongs = Array.isArray(result?.list) ? result.list : []
    ktv.favoriteIds = Array.isArray(result?.favoriteIds) ? result.favoriteIds : []
  } catch {
    if (force) ktv.cachedSongs = []
  }
  return ktv.cachedSongs
}
