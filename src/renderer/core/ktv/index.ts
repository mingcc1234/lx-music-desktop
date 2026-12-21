import { watch } from '@common/utils/vueTools'
import { playKtvMusic, stop } from '@renderer/core/player'
import { setKtvVocalMode, resetKtvVocalMode, setPitchShifter, startMic, stopMic, setMicDeviceId, setMicVolume, setMicMuted, setKtvMusicVolume, setKtvReverb, playKtvEffect, getAnalyser, startKtvRecording, stopKtvRecording, setKtvOutputMuted, setKtvPitchListener, setKtvPitchEnabled, bindKtvStemTracks, setKtvHostAudioActive } from '@renderer/plugins/player'
import { appSetting } from '@renderer/store/setting'
import { getLyricInfo, getMusicUrl, getPicPath } from '@renderer/core/music'
import { ktv } from '@renderer/store/ktv'
import { playMusicInfo, isPlay } from '@renderer/store/player/state'
import { onKtvRequest, onKtvStem, sendKtvResponse, sendKtvEnded, sendKtvAction } from '@renderer/utils/ipc'
import { startScoring, pushPitchFrame, finishScoring, isScoringActive } from './scoring'
import { activateReadyKtvStems, checkStemReady, getCachedAudioUrl, handleKtvStemEvent, KTV_BACKGROUND_PRIORITY, ktvStems, prepareKtvStems, reportKtvStemProgress } from './stems'
import { searchMusic, getHotSongs, getBoardSongs, loadCachedSongs } from './catalog'

// 频谱下发档位数与频率（约 10Hz）
const SPECTRUM_BINS = 48
const SPECTRUM_INTERVAL = 100
interface RecordContext {
  recordId: string
  musicInfo: LX.Music.MusicInfo
  source: LX.Ktv.RecordingSource
  requestedBy: string
}
let recordContext: RecordContext | null = null
// 从大屏发声切回电脑时，主机重新接管播放需要跳到的进度（秒）
let pendingStartSeek = 0
// 上次同步给音频链的主机 KTV 播放状态，用于判断是否需要清理分轨
let syncedHostPlaying = false

const handleRequest = async(request: LX.Ktv.BridgeRequest) => {
  try {
    switch (request.method) {
      case 'ping':
        return { ok: true, data: true }
      case 'search':
        return { ok: true, data: await searchMusic(String(request.params?.keyword ?? '').trim()) }
      case 'hot':
        return { ok: true, data: await getHotSongs() }
      case 'board':
        return { ok: true, data: await getBoardSongs(String(request.params?.type ?? 'hot') as LX.Ktv.BoardType) }
      case 'play': {
        const progress = Number(request.params?.progress)
        pendingStartSeek = Number.isFinite(progress) && progress > 1 ? progress : 0
        playKtvMusic(request.params.musicInfo)
        return { ok: true, data: true }
      }
      // 曲库可用性预检：本地已缓存原曲或能取到播放地址即认为可播（复用 music_url 缓存）
      case 'precheck': {
        const musicInfo = request.params?.musicInfo
        if (!musicInfo?.id) return { ok: true, data: { available: false, message: '歌曲信息不完整' } }
        try {
          const cachedUrl = await getCachedAudioUrl(musicInfo)
          if (cachedUrl) return { ok: true, data: { available: true } }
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
      // 浏览器发声：主进程反向代理需要歌曲的原始播放地址（优先使用本地已缓存原曲）
      case 'getUrl': {
        const musicInfo = request.params?.musicInfo
        if (!musicInfo?.id) return { ok: false, message: '歌曲信息不完整' }
        const cachedUrl = await getCachedAudioUrl(musicInfo)
        if (cachedUrl) return { ok: true, data: cachedUrl }
        const url = await getMusicUrl({ musicInfo })
        return { ok: true, data: url }
      }
      // 解析歌曲封面地址：部分音源搜索结果不带封面，需要走音源接口获取
      case 'pic': {
        const musicInfo = request.params?.musicInfo
        if (!musicInfo?.id) return { ok: true, data: '' }
        const url = await getPicPath({ musicInfo }).catch(() => '')
        return { ok: true, data: url || '' }
      }
      // 气氛音效：在主机侧独立播放，不进入 KTV 混音图
      case 'effect':
        playKtvEffect(request.params?.kind)
        return { ok: true, data: true }
      // 仅大屏发声时录音：临时静音电脑输出，仅保留内部录音分支
      case 'outputMute':
        setKtvOutputMuted(!!request.params?.muted)
        return { ok: true, data: true }
      // 录音：人声轨 + 伴奏轨双路录制；手机麦克风来源只录伴奏轨，人声由手机本地上传
      case 'recordStart': {
        const musicInfo = request.params?.musicInfo
        const recordId = typeof request.params?.recordId === 'string' ? request.params.recordId : ''
        const source: LX.Ktv.RecordingSource = request.params?.source == 'phone' ? 'phone' : 'desktop'
        const startAt = Number(request.params?.startAt)
        const requestedBy = typeof request.params?.requestedBy == 'string' ? request.params.requestedBy : ''
        if (!musicInfo?.id || !recordId) return { ok: true, data: false }
        recordContext = { recordId, musicInfo, source, requestedBy }
        const ok = startKtvRecording({ source, startAt: Number.isFinite(startAt) ? startAt : 0 })
        if (!ok && recordContext?.recordId == recordId) recordContext = null
        return { ok: true, data: ok }
      }
      case 'recordStop': {
        // 先固定当前录音归属：下一首的 recordStart 可能在录音收尾期间到达并覆盖 recordContext
        const context = recordContext
        const result = await stopKtvRecording()
        if (result && context) {
          void sendKtvAction('recordingSave', {
            recordId: context.recordId,
            musicInfo: context.musicInfo,
            requestedBy: context.requestedBy,
            duration: result.duration,
            voiceBuffer: result.voiceBuffer,
            accompanimentBuffer: result.accompanimentBuffer,
          })
        }
        if (recordContext === context) recordContext = null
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

  // 媒体加载完成后跳到目标进度，避免切回电脑时从头开始
  window.app_event.on('playerLoadeddata', () => {
    if (pendingStartSeek <= 0) return
    const progress = pendingStartSeek
    pendingStartSeek = 0
    window.app_event.setProgress(progress)
  })

  window.app_event.on('playerEnded', () => {
    // 仅主机真正播放的 KTV 歌曲结束才结算/切歌，避免普通播放结束误触发 KTV 评分与切歌
    if (!ktv.hostPlaying || ktv.session?.nowPlaying?.musicInfo.id != playMusicInfo.musicInfo?.id) return
    // 歌曲结束：先上报娱乐评分（若开启），等主进程收到后再通知会话切歌，避免评分错记到下一首
    if (appSetting['ktv.scoring'] && isScoringActive()) {
      const result = finishScoring()
      if (result) {
        void sendKtvAction('score', result)
          .catch(() => {})
          .finally(() => { sendKtvEnded() })
        return
      }
    }
    sendKtvEnded()
  })

  onKtvStem(({ params }) => {
    handleKtvStemEvent(params)
  })

  const getNormalPitch = () => Number(appSetting['player.soundEffect.pitchShifter.playbackRate']) || 1
  const isKtvSinging = () => !!appSetting['ktv.enable'] && !!ktv.session?.nowPlaying
  const isKtvHostPlaying = () => isKtvSinging() && ktv.hostPlaying

  // 会话/播放归属变化时同步音频链：KTV 声态、升降调、伴奏音量与分轨只在主机播放 KTV 歌曲时生效，
  // 普通播放与 KTV 空闲时旁路，避免麦克风/变调/伴奏轨污染正常听歌
  const syncKtvAudioChain = () => {
    const session = ktv.session
    const singing = isKtvSinging()
    const hostPlaying = isKtvHostPlaying()
    setKtvHostAudioActive(hostPlaying)
    if (singing && session) {
      setMicVolume(session.micVolume ?? 1)
      setMicMuted(session.micMuted ?? false)
      setKtvReverb(session.reverb ?? 'off')
    } else {
      setKtvReverb('off')
    }
    if (hostPlaying && session) {
      setKtvVocalMode(session.vocalMode ?? 'original', session.guideLevel)
      setPitchShifter(2 ** ((session.pitch ?? 0) / 12))
      setKtvMusicVolume(session.musicVolume ?? 1)
      if (session.vocalMode && session.vocalMode != 'original') {
        // 分轨已缓存时立即热切换到双轨播放
        activateReadyKtvStems()
      }
    } else {
      resetKtvVocalMode()
      setPitchShifter(getNormalPitch())
      // 退出 KTV 播放归属时清理分轨，清空主 audio 的 stem URL，避免普通播放继续使用伴奏轨
      if (syncedHostPlaying || !session) bindKtvStemTracks(null)
    }
    syncedHostPlaying = hostPlaying
    reportKtvStemProgress()
  }
  watch([() => ktv.session, () => ktv.hostPlaying], syncKtvAudioChain)
  watch(() => appSetting['ktv.enable'], (enable) => {
    if (!enable) ktv.hostPlaying = false
    syncKtvAudioChain()
  })

  // 优先级：当前歌曲 0 > 下一首 1 > 其余已点按队列顺序 > 后台空闲任务
  watch(() => ktv.session?.nowPlaying?.queueId, (queueId) => {
    reportKtvStemProgress()
    if (!queueId || !appSetting['ktv.enable']) return
    const musicInfo = ktv.session?.nowPlaying?.musicInfo
    if (musicInfo) void prepareKtvStems(musicInfo, 0)
  })
  watch(() => {
    const queue = ktv.session?.queue
    return queue?.length ? queue.map(item => item.queueId).join(',') : ''
  }, (queueIds) => {
    reportKtvStemProgress()
    if (!queueIds || !appSetting['ktv.enable']) return
    void loadCachedSongs(false)
    const queue = ktv.session?.queue ?? []
    queue.forEach((item, index) => {
      if (item?.musicInfo) void prepareKtvStems(item.musicInfo, 1 + index)
    })
  })

  let localMicRunning = false
  // 当前演唱会话是否已建立过麦克风链（退出演唱时统一还原音量/混响）
  let micSessionActive = false

  const isDesktopMicOwner = () => (ktv.session?.playbackOwner ?? 'desktop') !== 'browser'

  // 现场演唱统一使用电脑麦克风；仅大屏发声时桌面端不参与混音，退出演唱时释放链路
  const syncKtvMic = () => {
    const singing = isKtvSinging() && isDesktopMicOwner()
    if (!singing) {
      if (localMicRunning || micSessionActive) {
        localMicRunning = false
        micSessionActive = false
        stopMic()
      }
      return
    }
    if (!localMicRunning) {
      localMicRunning = true
      micSessionActive = true
      void startMic(appSetting['ktv.micDeviceId'])
    }
  }

  watch([() => appSetting['ktv.enable'], () => ktv.session?.nowPlaying?.queueId, () => ktv.session?.playbackOwner], syncKtvMic)
  watch(() => appSetting['ktv.micDeviceId'], (deviceId) => {
    if (!isKtvSinging() || !isDesktopMicOwner()) return
    setMicDeviceId(deviceId)
  })
  syncKtvMic()

  // 频谱：约 10Hz 采样 analyser 下发给大屏
  startSpectrumLoop()

  // 音准检测（大屏实时音高条 + 简化评分）：仅 KTV 演唱期间上报/累计，普通播放与空闲时不工作
  let lastPitchSent = 0
  setKtvPitchListener((freq, rms) => {
    if (!isKtvSinging()) return
    if (isScoringActive()) pushPitchFrame(freq, rms)
    const now = Date.now()
    if (now - lastPitchSent >= 80) {
      lastPitchSent = now
      void sendKtvAction('pitch', { freq, rms }).catch(() => {})
    }
  })
  const syncScoring = () => {
    const singing = isKtvSinging()
    setKtvPitchEnabled(singing)
    const scoringEnabled = singing && appSetting['ktv.scoring'] === true
    if (!scoringEnabled) {
      finishScoring()
      return
    }
    // 演唱中途打开评分：从当前时刻开始累计
    if (ktv.session?.nowPlaying?.queueId && !isScoringActive()) startScoring()
  }
  watch(() => appSetting['ktv.scoring'], syncScoring)
  watch(() => appSetting['ktv.enable'], syncScoring)
  watch(() => ktv.session?.nowPlaying?.queueId, (queueId) => {
    const singing = !!queueId && !!appSetting['ktv.enable']
    setKtvPitchEnabled(singing)
    if (singing && appSetting['ktv.scoring']) startScoring()
    else finishScoring()
  })
  syncScoring()
  // 开启 K歌时如果已有待唱歌曲，按当前 → 下一首 → 其余已点顺序补一次缓存/分轨准备
  watch(() => appSetting['ktv.enable'], (enable) => {
    reportKtvStemProgress()
    if (!enable) return
    const musicInfo = ktv.session?.nowPlaying?.musicInfo
    if (musicInfo) void prepareKtvStems(musicInfo, 0)
    const queue = ktv.session?.queue ?? []
    queue.forEach((item, index) => {
      if (item?.musicInfo) void prepareKtvStems(item.musicInfo, 1 + index)
    })
  })

  // 空闲时自动为已缓存的歌生成伴奏分轨，方便下次点歌直接切伴奏
  watch([
    () => ktv.session,
    () => ktv.session?.nowPlaying?.queueId,
    () => ktv.session?.queue?.length,
    () => ktv.hostPlaying,
    () => appSetting['ktv.enable'],
    () => isPlay.value,
  ], () => {
    syncIdleStem()
  })
  syncIdleStem()
}

// 空闲分轨调度：KTV 开启且没有正在演唱/待唱歌曲、普通播放器也未在播放时，逐首处理已缓存歌曲
const IDLE_STEM_INITIAL_DELAY = 5000
const IDLE_STEM_INTERVAL = 15000
const IDLE_STEM_NEXT_DELAY = 2500
let idleStemTimer: number | null = null
let idleStemRunning = false
const idleStemFailed = new Set<string>()

const isKtvIdle = () => {
  if (!appSetting['ktv.enable']) return false
  const session = ktv.session
  if (!session) return false
  if (session.nowPlaying) return false
  if (session.queue?.length) return false
  if (ktv.hostPlaying) return false
  if (isPlay.value) return false
  return true
}

const scheduleIdleStem = (delay = IDLE_STEM_INTERVAL) => {
  if (idleStemTimer != null) return
  idleStemTimer = window.setTimeout(() => {
    idleStemTimer = null
    void runIdleStemTask()
  }, delay)
}

const runIdleStemTask = async() => {
  if (idleStemRunning || !isKtvIdle()) return
  idleStemRunning = true
  let processed = false
  let hasWork = false
  try {
    // 每轮低开销检查缓存列表是否有新增（如新点的歌、手机同步过来的收藏）
    const list = await loadCachedSongs(false)
    if (list.length) {
      await checkStemReady(list)
      const favoriteIndex = new Map<string, number>()
      for (let i = 0; i < ktv.favoriteIds.length; i++) favoriteIndex.set(ktv.favoriteIds[i], i)
      const candidates = list.filter(item => {
        if (!item?.id || idleStemFailed.has(item.id)) return false
        return ktvStems.audioReadyBySongId[item.id] !== true || ktvStems.readyBySongId[item.id] !== true
      })
      // 非收藏（点过的历史歌曲）在前，收藏列表排在最后，收藏内部保持收藏顺序
      candidates.sort((a, b) => {
        const aFav = favoriteIndex.has(a.id)
        const bFav = favoriteIndex.has(b.id)
        if (aFav !== bFav) return aFav ? 1 : -1
        if (aFav) return (favoriteIndex.get(a.id) ?? 0) - (favoriteIndex.get(b.id) ?? 0)
        return 0
      })
      const next = candidates[0]
      if (next) {
        hasWork = true
        const info = await prepareKtvStems(next, KTV_BACKGROUND_PRIORITY)
        if (!isKtvIdle() && !info) {
          // 被当前歌曲/队列高优先级任务打断，不计入失败，稍后空闲再继续
          processed = false
        } else if (!info || ktvStems.audioReadyBySongId[next.id] !== true) {
          idleStemFailed.add(next.id)
          processed = false
        } else {
          processed = true
        }
      }
    }
  } catch (err) {
    console.warn('Idle cache/stem prepare failed:', err)
  } finally {
    // eslint-disable-next-line require-atomic-updates
    idleStemRunning = false
  }
  if (!isKtvIdle()) return
  scheduleIdleStem(processed || hasWork ? IDLE_STEM_NEXT_DELAY : IDLE_STEM_INTERVAL)
}

const syncIdleStem = () => {
  if (isKtvIdle()) scheduleIdleStem(IDLE_STEM_INITIAL_DELAY)
}

// 频谱循环：仅桌面端有音频图，浏览器/大屏通过 WS 接收
let spectrumTimer: number | null = null
const startSpectrumLoop = () => {
  if (spectrumTimer != null) return
  spectrumTimer = window.setInterval(() => {
    if (!appSetting['ktv.enable']) return
    const session = ktv.session
    const analyserNode = getAnalyser()
    if (!session || !ktv.hostPlaying || !analyserNode || session.state.status != 'playing') return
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
