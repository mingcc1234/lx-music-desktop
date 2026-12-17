import { markRaw, watch } from '@common/utils/vueTools'
import { toNewMusicInfo } from '@common/utils/tools'
import { deduplicationList } from '@renderer/utils'
import music from '@renderer/utils/musicSdk'
import { playKtvMusic, stop } from '@renderer/core/player'
import { setKtvVocalMode, resetKtvVocalMode, setPitchShifter, startMic, stopMic, setMicDeviceId, setMicVolume, setMicMuted, setKtvMusicVolume, setKtvReverb, playKtvEffect, getAnalyser, startKtvRecording, stopKtvRecording, setKtvPitchListener, setKtvPitchEnabled } from '@renderer/plugins/player'
import { appSetting } from '@renderer/store/setting'
import { getLyricInfo, getMusicUrl } from '@renderer/core/music'
import { ktv } from '@renderer/store/ktv'
import { onKtvRequest, sendKtvResponse, sendKtvEnded, sendKtvAction } from '@renderer/utils/ipc'
import { startScoring, pushPitchFrame, finishScoring, isScoringActive } from './scoring'

const SEARCH_LIMIT = 10
const MAX_RESULT = 40
const HOT_PER_SOURCE = 15
// 频谱下发档位数与频率（约 10Hz）
const SPECTRUM_BINS = 48
const SPECTRUM_INTERVAL = 100
let recordMusicInfo: LX.Music.MusicInfo | null = null
// 每个音源挑「热歌」榜的优先级：精确热歌榜 > 含「热歌」> 综合榜 > 榜单首项
const HOT_BOARD_KEYWORDS = ['热歌榜', '热歌', 'TOP500', '飙升榜']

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

// 热门榜：聚合各音源「热歌」榜首页，作为开唱时的兜底曲源
const getHotSongs = async(): Promise<LX.Music.MusicInfo[]> => {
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

const handleRequest = async(request: LX.Ktv.BridgeRequest) => {
  try {
    switch (request.method) {
      case 'ping':
        return { ok: true, data: true }
      case 'search':
        return { ok: true, data: await searchMusic(String(request.params?.keyword ?? '').trim()) }
      case 'hot':
        return { ok: true, data: await getHotSongs() }
      case 'play':
        playKtvMusic(request.params.musicInfo)
        return { ok: true, data: true }
      // 曲库可用性预检：能取到播放地址即认为可播（复用 music_url 缓存）
      case 'precheck': {
        const musicInfo = request.params?.musicInfo
        if (!musicInfo?.id) return { ok: true, data: { available: false, message: '歌曲信息不完整' } }
        try {
          const url = await getMusicUrl({ musicInfo })
          return { ok: true, data: { available: !!url } }
        } catch (err: any) {
          return { ok: true, data: { available: false, message: err?.message ?? '无法获取播放地址' } }
        }
      }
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
        resetKtvVocalMode()
        setPitchShifter(Number(appSetting['player.soundEffect.pitchShifter.playbackRate']) || 1)
        return { ok: true, data: true }
      // 浏览器发声：主进程反向代理需要歌曲的原始播放地址
      case 'getUrl': {
        const musicInfo = request.params?.musicInfo
        if (!musicInfo?.id) return { ok: false, message: '歌曲信息不完整' }
        const url = await getMusicUrl({ musicInfo })
        return { ok: true, data: url }
      }
      // 气氛音效：在主机侧独立播放，不进入 KTV 混音图
      case 'effect':
        playKtvEffect(request.params?.kind)
        return { ok: true, data: true }
      // 录音：接管最终混音输出，一首一文件
      case 'recordStart':
        recordMusicInfo = request.params?.musicInfo ?? null
        return { ok: true, data: startKtvRecording() }
      case 'recordStop': {
        const result = await stopKtvRecording()
        if (result && recordMusicInfo) {
          void sendKtvAction('recordingSave', {
            musicInfo: recordMusicInfo,
            duration: result.duration,
            buffer: result.buffer,
          })
        }
        recordMusicInfo = null
        return { ok: true, data: true }
      }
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
    // 歌曲结束：先上报娱乐评分（若开启），再通知会话切歌
    if (appSetting['ktv.scoring'] && isScoringActive()) {
      const result = finishScoring()
      if (result) void sendKtvAction('score', result)
    }
    sendKtvEnded()
  })

  // 会话快照变化时同步演唱声态（原唱/伴唱/导唱）、升降调、麦克风/伴奏音量到音频链
  watch(() => ktv.session, (session) => {
    if (session) {
      setKtvVocalMode(session.vocalMode ?? 'original', session.guideLevel)
      setPitchShifter(2 ** ((session.pitch ?? 0) / 12))
      setMicVolume(session.micVolume ?? 1)
      setMicMuted(session.micMuted ?? false)
      setKtvMusicVolume(session.musicVolume ?? 1)
      setKtvReverb(session.reverb ?? 'off')
    } else {
      resetKtvVocalMode()
      setKtvReverb('off')
      setPitchShifter(Number(appSetting['player.soundEffect.pitchShifter.playbackRate']) || 1)
    }
  })

  // K歌开启时打开麦克风，关闭时释放设备并还原音量
  const syncMic = () => {
    if (appSetting['ktv.enable']) void startMic(appSetting['ktv.micDeviceId'])
    else stopMic()
  }
  watch(() => appSetting['ktv.enable'], syncMic)
  watch(() => appSetting['ktv.micDeviceId'], (deviceId) => {
    if (!appSetting['ktv.enable']) return
    setMicDeviceId(deviceId)
  })
  syncMic()

  // 频谱：约 10Hz 采样 analyser 下发给大屏
  startSpectrumLoop()

  // 音准检测（简化评分 + 大屏音准条）：仅在开启评分且 K歌开启时挂载麦克风支路
  let lastPitchSent = 0
  setKtvPitchListener((freq, rms) => {
    if (isScoringActive()) pushPitchFrame(freq, rms)
    const now = Date.now()
    if (now - lastPitchSent >= 80) {
      lastPitchSent = now
      void sendKtvAction('pitch', { freq, rms }).catch(() => {})
    }
  })
  const syncScoring = () => {
    const enabled = !!appSetting['ktv.enable'] && appSetting['ktv.scoring'] === true
    setKtvPitchEnabled(enabled)
    if (!enabled) finishScoring()
  }
  watch(() => appSetting['ktv.scoring'], syncScoring)
  watch(() => appSetting['ktv.enable'], syncScoring)
  syncScoring()

  // 新歌开始演唱时（重新）开始评分累计
  watch(() => ktv.session?.nowPlaying?.queueId, (queueId) => {
    if (queueId && appSetting['ktv.scoring']) startScoring()
  })
}

// 频谱循环：仅桌面端有音频图，浏览器/大屏通过 WS 接收
let spectrumTimer: number | null = null
const startSpectrumLoop = () => {
  if (spectrumTimer != null) return
  spectrumTimer = window.setInterval(() => {
    if (!appSetting['ktv.enable']) return
    const session = ktv.session
    const analyserNode = getAnalyser()
    if (!session || !analyserNode || session.state.status != 'playing') return
    const data = new Uint8Array(analyserNode.frequencyBinCount)
    analyserNode.getByteFrequencyData(data)
    const out: number[] = new Array(SPECTRUM_BINS)
    const total = data.length
    for (let i = 0; i < SPECTRUM_BINS; i++) {
      const from = Math.floor(Math.pow(total, i / SPECTRUM_BINS))
      const to = Math.max(from + 1, Math.floor(Math.pow(total, (i + 1) / SPECTRUM_BINS)))
      let sum = 0
      let count = 0
      for (let j = from; j < to && j < total; j++) {
        sum += data[j]
        count++
      }
      out[i] = count ? Math.round(sum / count) : 0
    }
    void sendKtvAction('spectrum', { data: out }).catch(() => {})
  }, SPECTRUM_INTERVAL)
}
