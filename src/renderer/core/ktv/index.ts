import { markRaw } from '@common/utils/vueTools'
import { toNewMusicInfo } from '@common/utils/tools'
import { deduplicationList } from '@renderer/utils'
import music from '@renderer/utils/musicSdk'
import { playKtvMusic, stop } from '@renderer/core/player'
import { getLyricInfo } from '@renderer/core/music'
import { onKtvRequest, sendKtvResponse, sendKtvEnded } from '@renderer/utils/ipc'

const SEARCH_LIMIT = 10
const MAX_RESULT = 40

const searchMusic = async(keyword: string): Promise<LX.Music.MusicInfo[]> => {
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

const handleRequest = async(request: LX.Ktv.BridgeRequest) => {
  try {
    switch (request.method) {
      case 'ping':
        return { ok: true, data: true }
      case 'search':
        return { ok: true, data: await searchMusic(String(request.params?.keyword ?? '').trim()) }
      case 'play':
        playKtvMusic(request.params.musicInfo)
        return { ok: true, data: true }
      case 'lyric': {
        const musicInfo = request.params?.musicInfo
        if (!musicInfo?.id) return { ok: false, message: '歌曲信息不完整' }
        const lyricInfo = await getLyricInfo({ musicInfo })
        return {
          ok: true,
          data: {
            lyric: lyricInfo?.lyric ?? '',
            lxlyric: lyricInfo?.lxlyric ?? '',
            tlyric: lyricInfo?.tlyric ?? '',
          },
        }
      }
      case 'stop':
        stop()
        return { ok: true, data: true }
      default:
        return { ok: false, message: `未知的请求：${String(request.method)}` }
    }
  } catch (err: any) {
    return { ok: false, message: err?.message ?? '渲染进程处理失败' }
  }
}

let isInitialized = false
export default () => {
  if (isInitialized) return
  isInitialized = true

  onKtvRequest(({ params }) => {
    void handleRequest(params).then((result) => {
      void sendKtvResponse({
        id: params.id,
        ok: result.ok,
        data: result.data,
        message: result.message,
      })
    })
  })

  window.app_event.on('playerEnded', () => {
    sendKtvEnded()
  })
}
