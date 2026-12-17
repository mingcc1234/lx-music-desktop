import { markRaw } from '@common/utils/vueTools'
import { toNewMusicInfo } from '@common/utils/tools'
import { deduplicationList } from '@renderer/utils'
import music from '@renderer/utils/musicSdk'
import { ktv } from '@renderer/store/ktv'
import { sendKtvAction } from '@renderer/utils/ipc'

const SEARCH_LIMIT = 10
const MAX_RESULT = 40
const HOT_PER_SOURCE = 15
// 每个音源挑「热歌」榜的优先级：精确热歌榜 > 含「热歌」> 综合榜 > 榜单首项
const HOT_BOARD_KEYWORDS = ['热歌榜', '热歌', 'TOP500', '飙升榜']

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

// 热门榜：聚合各音源「热歌」榜首页，作为开唱时的兜底曲源
export const getHotSongs = async(): Promise<LX.Music.MusicInfo[]> => {
  const sdk = music as any
  const list: LX.Music.MusicInfo[] = []
  const tasks = sdk.sources.map(async({ id }: { id: string }) => {
    try {
      const leaderboard = sdk[id]?.leaderboard
      if (typeof leaderboard?.getBoards != 'function' || typeof leaderboard?.getList != 'function') return
      const boards = await leaderboard.getBoards()
      const boardList: any[] = boards?.list ?? []
      if (!boardList.length) return
      let board = boardList.find(item => HOT_BOARD_KEYWORDS.some(keyword => item.name === keyword))
      if (!board) board = boardList.find(item => HOT_BOARD_KEYWORDS.some(keyword => item.name?.includes(keyword)))
      board ??= boardList[0]
      const result = await leaderboard.getList(board.bangid, 1)
      for (const item of (result?.list ?? []).slice(0, HOT_PER_SOURCE)) list.push(markRaw(toNewMusicInfo(item)))
    } catch {
      // 单个音源失败不影响整体
    }
  })
  await Promise.all(tasks)
  return deduplicationList(list).slice(0, MAX_RESULT)
}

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
