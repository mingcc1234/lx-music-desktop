import path from 'node:path'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import { sendTaskbarButtonClick } from '@main/modules/winMain'
import { request } from './bridge'
import { getSessionId, getNickname } from './auth'
import * as stemsStore from './stems'
import * as covers from './covers'
import * as recordings from './recordings'

const NOTIFY_THROTTLE = 250
const NEXT_COOLDOWN = 2000
const CLEAR_COOLDOWN = 2000
const REPLAY_COOLDOWN = 1000
const MAX_HISTORY = 20
// 歌词字号档位数量与偏移步长（秒）
const LYRIC_FONT_LEVELS = 3
const LYRIC_OFFSET_STEP = 0.5
// 导唱时原唱残留占比可选档位
const GUIDE_LEVELS = [0, 0.15, 0.3, 0.5]
// 升降调范围（半音）
const PITCH_MIN = -6
const PITCH_MAX = 6

let queue: LX.Ktv.QueueItem[] = []
let nowPlaying: LX.Ktv.QueueItem | null = null
let history: LX.Ktv.HistoryItem[] = []
let guests = new Set<string>()
let lyric: LX.Ktv.LyricSettings = { font: 1, offset: 0 }
let vocalMode: LX.Ktv.VocalMode = 'original'
let guideLevel = 0.3
// 升降调（半音），0 为原调
let pitch = 0
// 麦克风音量/静音与伴奏音量（K歌独立于全局设置，退出时还原）
let micVolume = 1
let micMuted = false
let musicVolume = 1
// 麦克风混响预设
let reverb: LX.Ktv.ReverbPreset = 'off'
// 气氛音效限频
const EFFECT_COOLDOWN = 1000
let lastEffectAt = 0
// 发声方（模式 A 桌面 / 模式 B 大屏浏览器 / 同时），从配置恢复以便重启后保持
const getSavedPlaybackOwner = (): LX.Ktv.PlaybackOwner => {
  const value = global.lx.appSetting?.['ktv.playbackOwner']
  return value == 'browser' || value == 'both' ? value : 'desktop'
}
// 模块加载时 global.lx 尚未初始化，需在模块注册时再读取配置
let playbackOwner: LX.Ktv.PlaybackOwner = 'desktop'
export const initPlaybackOwner = () => {
  playbackOwner = getSavedPlaybackOwner()
}
// 浏览器发声模式下实际出声的浏览器客户端（大屏 / 手机）；为空时由大屏页默认出声
let browserClientId = ''
// 浏览器端当前播放地址（模式 B）
let playUrl = ''
// 模式 B：由大屏浏览器 <audio> 播放并上报的进度/状态
let browserState: { status: 'playing' | 'paused' | 'stoped', progress: number, duration: number } = {
  status: 'stoped',
  progress: 0,
  duration: 0,
}
// 进度采样时间，用于实时进度时钟在两次上报之间按播放速度外推
let browserProgressAt = Date.now()
let hostSyncAt = Date.now()

// 两次进度采样之间按 1 倍速外推；超过上限说明采样已中断，避免无限外推
const extrapolateProgress = (baseProgress: number, playing: boolean, sampledAt: number, now = Date.now()) => {
  let progress = Number(baseProgress) || 0
  if (playing) progress += Math.min(Math.max(0, now - (sampledAt || now)) / 1000, 5)
  return progress < 0 ? 0 : progress
}
const getHostLiveProgress = (now = Date.now()) => {
  const host = global.lx.player_status
  return extrapolateProgress(host.progress, host.status == 'playing' && !!host.isKtv, hostSyncAt, now)
}
const getBrowserLiveProgress = (now = Date.now()) => {
  return extrapolateProgress(browserState.progress, browserState.status == 'playing', browserProgressAt, now)
}
// 桌面端主机当前已加载的歌曲 id：暂停后保留音频资源，切回电脑时可直接续播
let hostLoadedMusicId = ''
// 主机是否处于「已暂停但保留资源」的挂起状态
let hostSuspended = false
// 已切到仅大屏发声，但大屏尚未真正开声：主机暂时继续发声，等大屏开声后再暂停，避免切换过程静音
let hostPendingStop = false
// 当前歌曲与已点队列的伴奏分轨处理进度（按 musicId 索引）
let stems: Record<string, LX.Ktv.StemProgress> = {}
// 最近一次演唱评分
let lastScore: LX.Ktv.ScoreResult | null = null
// 开唱后仍未进入播放状态的提醒与失败提示去重
let playWatchTimer: NodeJS.Timeout | null = null
let playWatchQueueId = ''
let lastPlayErrorKey = ''

const STATE_FILE = 'session.json'
const clampNumber = (value: unknown, min: number, max: number, fallback: number) => {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}
const getStatePath = () => {
  const dataPath = (global as any).lxDataPath
  if (!dataPath) return ''
  return path.join(dataPath, 'ktv', STATE_FILE)
}
let persistTimer: NodeJS.Timeout | null = null

// 持久化当前已点队列、历史与所有 KTV 配置项，下次启动保持一致
const buildPersistedState = () => ({
  version: 1,
  queue,
  nowPlaying,
  history,
  guests: [...guests],
  lyric: { ...lyric },
  vocalMode,
  guideLevel,
  pitch,
  micVolume,
  micMuted,
  musicVolume,
  reverb,
  lastScore,
})
const persistState = () => {
  const filePath = getStatePath()
  if (!filePath) return
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(buildPersistedState()))
  } catch (err) {
    console.error('Write KTV session state failed:', err)
  }
}
const schedulePersist = () => {
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    persistState()
  }, 300)
}
export const flushPersist = () => {
  if (!persistTimer) return
  clearTimeout(persistTimer)
  persistTimer = null
  persistState()
}
const sanitizeQueueItem = (raw: any): LX.Ktv.QueueItem | null => {
  if (!raw || typeof raw != 'object' || !raw.musicInfo?.id || !raw.musicInfo?.name) return null
  return {
    queueId: typeof raw.queueId == 'string' && raw.queueId
      ? raw.queueId
      : `q_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
    musicInfo: raw.musicInfo,
    requestedBy: typeof raw.requestedBy == 'string' && raw.requestedBy ? raw.requestedBy : '电脑端',
    createdAt: Number(raw.createdAt) || Date.now(),
  }
}

// 气氛音效：跟随发声渠道播放（电脑发声时主机播放，大屏发声时大屏浏览器播放），1 秒内只允许一次
export const playEffect = (kind: LX.Ktv.EffectKind): { ok: boolean, message: string } => {
  if (kind != 'applause' && kind != 'cheer' && kind != 'boo') return { ok: false, message: '音效类型无效' }
  const now = Date.now()
  if (now - lastEffectAt < EFFECT_COOLDOWN) return { ok: false, message: '音效响应中，稍等一下' }
  lastEffectAt = now
  if (playbackOwner != 'browser') {
    void request('effect', { kind }).catch(() => {})
  }
  if (playbackOwner != 'desktop') {
    effectHandler?.(kind, browserClientId)
  }
  return { ok: true, message: 'ok' }
}

export const setPlaybackOwner = (
  owner: LX.Ktv.PlaybackOwner,
  clientId?: string,
  persist = true,
): { ok: boolean, message: string } => {
  if (owner != 'desktop' && owner != 'browser' && owner != 'both') return { ok: false, message: '发声模式无效' }
  const rawClientId = typeof clientId == 'string' ? clientId.trim().slice(0, 64) : ''
  // 仅电视大屏允许作为浏览器发声端，手机端不参与发声
  const nextClientId = rawClientId.startsWith('screen_') ? rawClientId : ''
  if (owner == playbackOwner) {
    // 浏览器/同时发声：仅允许切换大屏客户端
    if (owner != 'desktop' && nextClientId != browserClientId) {
      browserClientId = nextClientId
      stateRevision++
      scheduleUpdate()
    }
    return { ok: true, message: 'ok' }
  }
  const prevOwner = playbackOwner
  const prevBrowserStatus = browserState.status
  playbackOwner = owner
  // 保存发声渠道，下次启动仍沿用（录音临时切换不写入配置）
  if (persist) global.lx.event_app.update_config({ 'ktv.playbackOwner': owner })
  if (owner == 'desktop') {
    browserClientId = ''
    playUrl = ''
  } else {
    // 切到「同时」时不限制大屏客户端；切到「仅大屏」时沿用/指定实际出声端
    browserClientId = nextClientId
    playUrl = getPlayUrl()
  }
  if (owner == 'browser') {
    clearPlayWatch()
    // 电脑 / 同时 → 仅大屏：接手主机当前进度；主机先继续发声，等大屏真正上报开声后再暂停，
    // 避免大屏未加载完或被浏览器拦截自动播放时出现无声空档
    const host = global.lx.player_status
    browserState = {
      status: host.status == 'playing' ? 'playing' : host.status == 'paused' ? 'paused' : 'stoped',
      progress: getHostLiveProgress(),
      duration: host.duration || parseInterval(nowPlaying?.musicInfo.interval),
    }
    browserProgressAt = Date.now()
    const hostPlaying = host.status == 'playing'
    const hostHasCurrent = !!host.isKtv && !!nowPlaying && (
      hostLoadedMusicId == nowPlaying.musicInfo.id ||
      (!hostLoadedMusicId && hostPlaying)
    )
    if (hostHasCurrent && nowPlaying) {
      if (!hostLoadedMusicId) hostLoadedMusicId = nowPlaying.musicInfo.id
      if (hostPlaying) hostPendingStop = true
      else hostSuspended = true
    } else if (hostLoadedMusicId) {
      // 主机里加载的是别的歌：暂停掉，避免残留在后台
      sendControl('pause')
      hostSuspended = true
    }
  } else {
    // 桌面/同时发声：状态与进度以主机播放器为准，浏览器 <audio> 只做跟随
    const progress = getBrowserLiveProgress()
    if (prevOwner == 'browser') resumeHost(progress, prevBrowserStatus)
    browserState = { status: 'stoped', progress: 0, duration: 0 }
    browserProgressAt = Date.now()
  }
  stateRevision++
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

// 主机重新接手发声：优先从已加载的音频直接续播，必要时才重新取地址播放
const resumeHost = (progress: number, browserStatus: LX.Ktv.PlaybackState['status']) => {
  const musicInfo = nowPlaying?.musicInfo
  if (!musicInfo) {
    hostPendingStop = false
    hostSuspended = false
    return
  }
  const wantPlay = browserStatus == 'playing'
  if (hostPendingStop) {
    // 主机一直还在播放：取消挂起的暂停，必要时校正进度/播放状态
    hostPendingStop = false
    hostSuspended = false
    const host = global.lx.player_status
    if (progress > 1 && (!host.duration || Math.abs((host.progress || 0) - progress) > 2)) sendControl('seek', progress)
    if (wantPlay && host.status != 'playing') sendControl('play')
    else if (!wantPlay && browserStatus == 'paused' && host.status == 'playing') sendControl('pause')
    return
  }
  const hostStatus = global.lx.player_status.status
  if (hostSuspended && hostLoadedMusicId == musicInfo.id && (hostStatus == 'playing' || hostStatus == 'paused')) {
    // 主机端音频资源仍在缓存中：跳回进度后按原播放状态继续，几乎无感
    if (progress > 1) sendControl('seek', progress)
    if (wantPlay) sendControl('play')
    hostSuspended = false
    return
  }
  hostPendingStop = false
  hostSuspended = false
  void request('play', { musicInfo, queueId: nowPlaying?.queueId, progress }).then(() => {
    hostLoadedMusicId = musicInfo.id
    if (browserStatus == 'paused') sendControl('pause')
  }).catch(() => {})
}

const getPlayUrl = () => {
  if (!nowPlaying) return ''
  const queueId = encodeURIComponent(nowPlaying.queueId)
  // 浏览器发声时，伴唱/导唱播放已缓存的伴奏分轨；未缓存或原唱时回退原曲
  if (vocalMode != 'original' && stemsStore.hasCachedStem(nowPlaying.musicInfo)) {
    return `/ktv/accompaniment/${queueId}`
  }
  return `/ktv/audio/${queueId}`
}

// 浏览器导唱：伴奏轨之外再叠加人声轨，按 guideLevel 控制人声占比
const getVocalUrl = () => {
  if (!nowPlaying || vocalMode != 'guide') return ''
  if (!stemsStore.hasCachedStem(nowPlaying.musicInfo)) return ''
  return `/ktv/vocal/${encodeURIComponent(nowPlaying.queueId)}`
}

// 取歌曲封面：不同音源字段位置不同（在线歌曲在 meta.picUrl）
const getCoverUrl = (musicInfo?: LX.Music.MusicInfo | null) => {
  if (!musicInfo) return ''
  const info = musicInfo as unknown as { picUrl?: string, meta?: { picUrl?: string } }
  return [info.picUrl, info.meta?.picUrl].find(url => !!url) ?? ''
}

// 把「03:55」格式的时长解析成秒
const parseInterval = (interval?: string | null) => {
  if (!interval) return 0
  const parts = String(interval).split(':').map(Number)
  if (parts.some(Number.isNaN)) return 0
  return parts.reduce((total, part) => total * 60 + part, 0)
}

// 浏览器是否参与发声（浏览器发声 / 同时发声）
export const isBrowserOwner = () => playbackOwner != 'desktop'

export const getPlaybackOwner = (): LX.Ktv.PlaybackOwner => playbackOwner

// 录音：手机本地录制与电脑同步录制共用统一时间点，减少两轨起始偏差
const RECORD_START_DELAY = 600

let recording = false
let recordingId = ''
let recordingSource: LX.Ktv.RecordingSource = 'desktop'
let recordingClientId = ''
let recordingStartAt = 0
let recordingMusicInfo: LX.Music.MusicInfo | null = null
// 仅大屏发声时录音：临时让主机静音播放同一首歌用于录制，结束后恢复仅大屏
let recordingTempHost = false
let recordingRestoreClientId = ''
let recordingOutputMuted = false

export const getRecordingState = () => recording

const unmuteRecordingOutput = () => {
  if (!recordingOutputMuted) return
  recordingOutputMuted = false
  void request('outputMute', { muted: false }).catch(() => {})
}

// 仅大屏发声时进入临时主机录制：静音电脑输出 -> 临时切到「电脑 + 大屏」续播 -> 等主机开播后再开始录
const startBrowserModeRecording = async() => {
  recordingTempHost = true
  recordingRestoreClientId = browserClientId
  try {
    await request('outputMute', { muted: true })
  } catch {}
  recordingOutputMuted = true
  if (!recording || playbackOwner != 'browser') {
    await finishBrowserRecordingMode()
    return
  }
  setPlaybackOwner('both', undefined, false)
  const deadline = Date.now() + 3000
  for (;;) {
    if (!recording || Date.now() >= deadline) break
    const host = global.lx.player_status
    if (host.isKtv && host.status == 'playing') break
    await new Promise(resolve => setTimeout(resolve, 80))
  }
  if (!recording) {
    await finishBrowserRecordingMode()
    return
  }
  startRecordingTrack()
}

// 结束临时主机录制：切回仅大屏、暂停主机并恢复电脑输出音量
const finishBrowserRecordingMode = async() => {
  if (!recordingTempHost) return
  const clientId = recordingRestoreClientId
  recordingTempHost = false
  recordingRestoreClientId = ''
  setPlaybackOwner('browser', clientId || undefined, false)
  if (global.lx.player_status.status == 'playing') {
    hostPendingStop = false
    hostSuspended = !!nowPlaying && hostLoadedMusicId == nowPlaying.musicInfo.id
    sendControl('pause')
  }
  const deadline = Date.now() + 600
  for (;;) {
    if (!recordingOutputMuted || Date.now() >= deadline) break
    if (global.lx.player_status.status != 'playing') break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  unmuteRecordingOutput()
}

const clearRecordingState = () => {
  recording = false
  recordingId = ''
  recordingSource = 'desktop'
  recordingClientId = ''
  recordingStartAt = 0
  recordingMusicInfo = null
}

// 当前有正在演唱的歌曲时，为本次录音生成统一标识与开始时间并通知渲染端录制伴奏轨/人声轨；
// 未点歌时先处于待录状态，开唱后自动开始录制
const startRecordingTrack = () => {
  if (!recording || recordingId) return
  const musicInfo = nowPlaying?.musicInfo
  if (!musicInfo) return
  const id = recordings.createId()
  const startAt = Date.now() + RECORD_START_DELAY
  const source = recordingSource
  recordingId = id
  recordingStartAt = startAt
  recordingMusicInfo = musicInfo
  const requestedBy = nowPlaying?.requestedBy ?? ''
  recordings.begin(id, musicInfo, requestedBy)
  scheduleUpdate()
  const fail = () => {
    if (recordingId != id) return
    clearRecordingState()
    scheduleUpdate()
    emitNotice('录音启动失败，请检查麦克风与播放状态')
    if (recordingTempHost) void finishBrowserRecordingMode()
  }
  void request<boolean>('recordStart', { musicInfo, recordId: id, source, startAt, requestedBy }).then((ok) => {
    if (!ok) fail()
  }).catch(fail)
}

// 录音开关：桌面/同时发声由主机录音；仅大屏发声时临时静音主机播放用于录制；source 可选手机麦克风或电脑麦克风
export const setRecording = (
  start: boolean,
  options?: { source?: string, clientId?: string },
): { ok: boolean, message: string } => {
  if (start == recording) return { ok: true, message: 'ok' }
  if (start) {
    const source: LX.Ktv.RecordingSource = options?.source == 'phone' ? 'phone' : 'desktop'
    const clientId = typeof options?.clientId == 'string' ? options.clientId.trim().slice(0, 64) : ''
    if (source == 'phone' && !clientId) return { ok: false, message: '手机录音标识无效' }
    recording = true
    recordingId = ''
    recordingSource = source
    recordingClientId = source == 'phone' ? clientId : ''
    recordingStartAt = 0
    recordingMusicInfo = null
    scheduleUpdate()
    if (playbackOwner == 'browser') void startBrowserModeRecording()
    else startRecordingTrack()
  } else {
    const hadTrack = !!recordingId
    clearRecordingState()
    scheduleUpdate()
    if (hadTrack) void request('recordStop').catch(() => {})
    if (recordingTempHost) void finishBrowserRecordingMode()
  }
  return { ok: true, message: 'ok' }
}

// 演唱评分：由渲染进程在歌曲结束后上报，主进程补全歌曲信息
export const applyScore = (input: { score: number, pitchScore: number, rhythmScore: number, hitRate: number }): { ok: boolean, message: string } => {
  if (!nowPlaying) return { ok: false, message: '当前没有正在演唱的歌曲' }
  lastScore = {
    queueId: nowPlaying.queueId,
    musicInfo: nowPlaying.musicInfo,
    score: Math.max(0, Math.min(100, Math.round(Number(input.score) || 0))),
    pitchScore: Math.max(0, Math.min(100, Math.round(Number(input.pitchScore) || 0))),
    rhythmScore: Math.max(0, Math.min(100, Math.round(Number(input.rhythmScore) || 0))),
    hitRate: Math.max(0, Math.min(1, Number(input.hitRate) || 0)),
    at: Date.now(),
  }
  schedulePersist()
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

export const clearScore = () => {
  lastScore = null
  schedulePersist()
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

const getCurrentStem = (): LX.Ktv.StemProgress | null => {
  if (!nowPlaying) return null
  return stems[nowPlaying.musicInfo.id] ?? null
}

// 清理已不在当前演唱/队列中的歌曲分轨进度
const pruneStems = () => {
  const allowed = new Set<string>()
  if (nowPlaying) allowed.add(nowPlaying.musicInfo.id)
  for (const item of queue) allowed.add(item.musicInfo.id)
  let changed = false
  for (const id of Object.keys(stems)) {
    if (!allowed.has(id)) {
      Reflect.deleteProperty(stems, id)
      changed = true
    }
  }
  return changed
}

let lastStemReadyJson = ''

// 当前歌曲与已点队列的伴奏分轨进度：由桌面渲染端上报，同步给大屏与手机端
export const setStemProgress = (
  value: Record<string, LX.Ktv.StemProgress> | null,
  ready?: Record<string, boolean> | null,
): { ok: boolean, message: string } => {
  const allowed = new Set<string>()
  if (nowPlaying) allowed.add(nowPlaying.musicInfo.id)
  for (const item of queue) allowed.add(item.musicInfo.id)
  for (const item of history) allowed.add(item.musicInfo.id)
  const next: Record<string, LX.Ktv.StemProgress> = {}
  if (value && typeof value == 'object') {
    for (const [musicId, raw] of Object.entries(value)) {
      if (!allowed.has(musicId) || !raw) continue
      if (raw.status == 'idle' || raw.status == 'ready') continue
      const entry: LX.Ktv.StemProgress = {
        musicId,
        status: raw.status,
        progress: Math.min(1, Math.max(0, Number(raw.progress) || 0)),
      }
      if (raw.message) entry.message = String(raw.message).slice(0, 200)
      next[musicId] = entry
    }
  }
  const readyMap: Record<string, boolean> = {}
  if (ready && typeof ready == 'object') {
    for (const [musicId, flag] of Object.entries(ready)) {
      if (allowed.has(musicId) && flag) readyMap[musicId] = true
    }
  }
  const readyJson = JSON.stringify(readyMap)
  const readyChanged = readyJson != lastStemReadyJson
  const prevKeys = Object.keys(stems)
  const nextKeys = Object.keys(next)
  const same = prevKeys.length == nextKeys.length && nextKeys.every((id) => {
    const prev = stems[id]
    const cur = next[id]
    return !!prev &&
      prev.status == cur.status &&
      Math.abs(prev.progress - cur.progress) < 0.002 &&
      prev.message == cur.message
  })
  if (same && !readyChanged) return { ok: true, message: 'ok' }
  lastStemReadyJson = readyJson
  stems = next
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

// 当前演唱 / 已点队列 / 已唱历史里已有伴奏缓存的歌曲
const getStemReadyMap = (): Record<string, boolean> => {
  const ready: Record<string, boolean> = {}
  const add = (musicInfo?: LX.Music.MusicInfo | null) => {
    if (!musicInfo?.id || ready[musicInfo.id]) return
    if (stemsStore.hasCachedStem(musicInfo)) ready[musicInfo.id] = true
  }
  if (nowPlaying) add(nowPlaying.musicInfo)
  for (const item of queue) add(item.musicInfo)
  for (const item of history) add(item.musicInfo)
  return ready
}

// 缓存当前歌曲的封面地址：部分点歌结果 musicInfo 里没有封面，只有桌面渲染端解析后的 picUrl
let nowPlayingCover = { queueId: '', url: '' }
// 正在解析封面的歌曲，避免重复请求
const resolvingCoverQueueIds = new Set<string>()

// 当前歌曲缺少封面时，通过渲染端向音源解析封面并回写到 musicInfo，供大屏与手机端展示
// 同时把封面下载到本地磁盘缓存，后续直接由 KTV 服务提供
const resolveNowPlayingCover = (queueId: string, musicInfo: LX.Music.MusicInfo) => {
  if (!queueId || !musicInfo?.id) return
  const cacheCover = (musicInfo: LX.Music.MusicInfo, remoteUrl: string) => {
    void covers.ensureCover(musicInfo, remoteUrl).then((url) => {
      if (!url || !nowPlaying || nowPlaying.queueId != queueId) return
      scheduleUpdate()
    }).catch(() => {})
  }
  const remoteUrl = getCoverUrl(musicInfo)
  if (remoteUrl) {
    cacheCover(musicInfo, remoteUrl)
    return
  }
  if (resolvingCoverQueueIds.has(queueId)) return
  resolvingCoverQueueIds.add(queueId)
  void request<string>('pic', { musicInfo }, 15000).then((url) => {
    resolvingCoverQueueIds.delete(queueId)
    if (!url || !nowPlaying || nowPlaying.queueId != queueId) return
    const info = nowPlaying.musicInfo as unknown as { meta?: Record<string, any> }
    if (!info.meta) info.meta = {}
    info.meta.picUrl = url
    nowPlayingCover = { queueId, url }
    schedulePersist()
    scheduleUpdate()
    cacheCover(nowPlaying.musicInfo, url)
  }).catch(() => {
    resolvingCoverQueueIds.delete(queueId)
  })
}

// 模式 B 下需要主机播放器让出当前歌曲的原始地址，供反向代理使用
export const getNowPlayingMusicInfo = () => nowPlaying?.musicInfo ?? null
export const getPlayUrlValue = () => playUrl
export const refreshPlayUrl = () => {
  playUrl = getPlayUrl()
  scheduleUpdate()
  return playUrl
}

const dispatchState = { busy: false }
let lastNextAt = 0
let lastClearAt = 0
let lastReplayAt = 0
// 主机播放状态每次变化都会递增，用于区分旧回包与本次操作是否已生效
let stateRevision = 0
let notifyTimer: NodeJS.Timeout | null = null
let pendingNotifies = false

let updateHandler: ((snapshot: LX.Ktv.SessionSnapshot) => void) | null = null
let noticeHandler: ((text: string) => void) | null = null
let effectHandler: ((kind: LX.Ktv.EffectKind, clientId: string) => void) | null = null


export const setHandlers = (handlers: {
  update: (snapshot: LX.Ktv.SessionSnapshot) => void
  notice: (text: string) => void
  effect?: (kind: LX.Ktv.EffectKind, clientId: string) => void
}) => {
  updateHandler = handlers.update
  noticeHandler = handlers.notice
  effectHandler = handlers.effect ?? null
}

const createQueueId = () => `q_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`

const getState = (): LX.Ktv.PlaybackState => {
  const status = global.lx.player_status
  if (playbackOwner == 'browser') {
    // 模式 B：状态与进度来自大屏浏览器上报；媒体信息取当前演唱歌曲
    return {
      status: browserState.status,
      statusText: '',
      progress: browserState.progress,
      duration: browserState.duration,
      revision: stateRevision,
      media: nowPlaying
        ? {
            name: nowPlaying.musicInfo.name,
            singer: nowPlaying.musicInfo.singer,
            picUrl: getCoverUrl(nowPlaying.musicInfo) ||
              (nowPlayingCover.queueId == nowPlaying.queueId ? nowPlayingCover.url : ''),
            queueId: nowPlaying.queueId,
          }
        : null,
      volume: status.volume,
      mute: status.mute,
    }
  }
  // 主机播放器当前不是 KTV 歌曲（普通播放/空闲）：不把普通歌曲的媒体信息与进度混进 KTV 状态
  if (!status.isKtv) {
    return {
      status: 'paused',
      statusText: '',
      progress: 0,
      duration: parseInterval(nowPlaying?.musicInfo.interval),
      revision: stateRevision,
      media: nowPlaying
        ? {
            name: nowPlaying.musicInfo.name,
            singer: nowPlaying.musicInfo.singer,
            picUrl: getCoverUrl(nowPlaying.musicInfo) ||
              (nowPlayingCover.queueId == nowPlaying.queueId ? nowPlayingCover.url : ''),
            queueId: nowPlaying.queueId,
          }
        : null,
      volume: status.volume,
      mute: status.mute,
    }
  }
  const desktopPicUrl = status.picUrl || getCoverUrl(nowPlaying?.musicInfo)
  // 仅当主机播放状态确实对应当前演唱歌曲时才缓存其封面，避免把上一首/普通歌曲的封面串给新歌
  if (nowPlaying && desktopPicUrl && status.name == nowPlaying.musicInfo.name) {
    nowPlayingCover = { queueId: nowPlaying.queueId, url: desktopPicUrl }
  }
  return {
    status: status.status,
    statusText: String(status.statusText || ''),
    progress: status.progress,
    duration: status.duration,
    revision: stateRevision,
    // 没有正在演唱歌曲时不再带出上一次播放的残留媒体信息
    media: nowPlaying && status.name
      ? {
          name: status.name,
          singer: status.singer,
          picUrl: status.picUrl,
          queueId: nowPlaying.queueId,
        }
      : null,
    volume: status.volume,
    mute: status.mute,
  }
}

// 电脑端实时播放进度时钟：以电脑播放器（或大屏上报）的最近一次采样为基准外推到当前时刻
export const getPlaybackSync = (): LX.Ktv.PlaybackSync => {
  const now = Date.now()
  let status: LX.Ktv.PlaybackSync['status'] = 'stoped'
  let baseProgress = 0
  let duration = parseInterval(nowPlaying?.musicInfo.interval)
  let sampledAt = now
  if (!nowPlaying) {
    status = 'stoped'
    baseProgress = 0
  } else if (playbackOwner == 'browser') {
    status = browserState.status == 'playing' ? 'playing' : browserState.status == 'paused' ? 'paused' : 'stoped'
    baseProgress = Number(browserState.progress) || 0
    duration = Number(browserState.duration) || duration
    sampledAt = browserProgressAt || now
  } else {
    const host = global.lx.player_status
    if (host.isKtv) {
      status = host.status == 'playing' ? 'playing' : host.status == 'paused' ? 'paused' : 'stoped'
      baseProgress = Number(host.progress) || 0
      duration = Number(host.duration) || duration
      sampledAt = hostSyncAt || now
    } else {
      status = 'paused'
      baseProgress = 0
      sampledAt = now
    }
  }
  let progress = baseProgress
  if (status == 'playing') {
    // 两次进度采样之间按 1 倍速外推；超过上限说明采样已中断，避免无限外推
    progress += Math.min(Math.max(0, now - sampledAt) / 1000, 5)
  }
  if (progress < 0) progress = 0
  if (duration > 0 && progress > duration) progress = duration
  return {
    queueId: nowPlaying?.queueId ?? '',
    status,
    progress,
    duration,
    at: now,
    playbackOwner,
    browserClientId: playbackOwner == 'desktop' ? '' : browserClientId,
    revision: stateRevision,
  }
}

export const getSnapshot = (): LX.Ktv.SessionSnapshot => {
  const currentStem = getCurrentStem()
  return {
    sessionId: getSessionId(),
    hostName: os.hostname(),
    queue: queue.map(item => ({ ...item })),
    nowPlaying: nowPlaying ? { ...nowPlaying } : null,
    history: history.map(item => ({ ...item })),
    guests: [...guests],
    state: getState(),
    sync: getPlaybackSync(),
    lyric: { ...lyric },
    countdown: global.lx.appSetting['ktv.countdown'] ?? true,
    vocalMode,
    guideLevel,
    pitch,
    micVolume,
    micMuted,
    musicVolume,
    reverb,
    playbackOwner,
    browserClientId: playbackOwner == 'desktop' ? '' : browserClientId,
    // 始终下发当前歌曲的播放地址：电脑/大屏按发声渠道使用，手机也可按各自开关单独跟随播放
    playUrl: getPlayUrl(),
    playVocalUrl: getVocalUrl(),
    coverUrl: covers.getCachedCoverUrl(nowPlaying?.musicInfo),
    recording,
    recordingInfo: recording && recordingId && recordingMusicInfo
      ? {
          id: recordingId,
          source: recordingSource,
          clientId: recordingClientId,
          startAt: recordingStartAt,
          musicInfo: recordingMusicInfo,
        }
      : null,
    stem: currentStem ? { ...currentStem } : null,
    stems: Object.fromEntries(Object.entries(stems).map(([id, item]) => [id, { ...item }])),
    stemReady: getStemReadyMap(),
    lastScore,
    maxPerMember: getMemberLimit(),
  }
}

export const hasNowPlaying = () => !!nowPlaying

// 按 queueId 找歌：优先当前演唱，其次队列；不传 queueId 时返回当前演唱
export const findQueueItem = (queueId?: string | null): LX.Ktv.QueueItem | null => {
  if (!queueId) return nowPlaying
  if (nowPlaying?.queueId == queueId) return nowPlaying
  return queue.find(item => item.queueId == queueId) ?? null
}

const emitUpdate = () => {
  if (!updateHandler) return
  updateHandler(getSnapshot())
}

const scheduleUpdate = () => {
  if (notifyTimer) {
    pendingNotifies = true
    return
  }
  emitUpdate()
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    if (!pendingNotifies) return
    pendingNotifies = false
    scheduleUpdate()
  }, NOTIFY_THROTTLE)
}

const emitNotice = (text: string) => {
  noticeHandler?.(text)
}

export const addGuest = (nickname: string) => {
  if (!nickname) return
  if (guests.has(nickname)) return
  guests.add(nickname)
  schedulePersist()
  scheduleUpdate()
}

const mergeRequestedBy = (oldValue: string, nickname: string) => {
  const names = oldValue ? oldValue.split('、') : []
  if (names.includes(nickname)) return oldValue
  names.push(nickname)
  return names.join('、')
}

const findSameMusic = (musicInfo: LX.Music.MusicInfo) => {
  if (nowPlaying?.musicInfo.id == musicInfo.id) return nowPlaying
  return queue.find(item => item.musicInfo.id == musicInfo.id) ?? null
}

// 每人最多可点歌数，0 表示不限制（默认关闭）
const getMemberLimit = () => {
  const value = Number(global.lx.appSetting['ktv.maxPerMember'])
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

const isRequestedBy = (item: LX.Ktv.QueueItem, nickname: string) => item.requestedBy.split('、').includes(nickname)

// 统计某个昵称在「正在演唱 + 队列」里占用的歌曲数
const countMemberSongs = (nickname: string) => {
  let count = 0
  if (nowPlaying && isRequestedBy(nowPlaying, nickname)) count++
  for (const item of queue) {
    if (isRequestedBy(item, nickname)) count++
  }
  return count
}

export interface QueueAddResult {
  ok: boolean
  duplicated: boolean
  message: string
  queueId?: string
  code?: 'limit'
  limit?: number
}

// 入队后异步预取播放地址，失败则标记为不可用；开唱前会自动跳过
const precheckItem = async(item: LX.Ktv.QueueItem) => {
  let available = true
  try {
    const result = await request<{ available: boolean }>('precheck', { musicInfo: item.musicInfo }, 12000)
    available = result?.available ?? true
  } catch {
    // 渲染进程未就绪等异常不判定为不可用，避免误伤
    return
  }
  if (!available) {
    item.unavailable = true
    scheduleUpdate()
  }
}

export const addToQueue = (musicInfo: LX.Music.MusicInfo, nickname: string, top = false): QueueAddResult => {
  if (!musicInfo?.id || !musicInfo.name) {
    return { ok: false, duplicated: false, message: '歌曲信息不完整' }
  }
  const same = findSameMusic(musicInfo)
  if (same) {
    same.requestedBy = mergeRequestedBy(same.requestedBy, nickname)
    schedulePersist()
    scheduleUpdate()
    return {
      ok: true,
      duplicated: true,
      message: same.queueId == nowPlaying?.queueId ? '这首歌正在演唱中' : '这首歌已经在队列里了',
      queueId: same.queueId,
    }
  }

  const limit = getMemberLimit()
  if (limit > 0 && countMemberSongs(nickname) >= limit) {
    return {
      ok: false,
      duplicated: false,
      code: 'limit',
      limit,
      message: `每人最多点 ${limit} 首，先唱完或删掉自己的歌吧`,
    }
  }

  const item: LX.Ktv.QueueItem = {
    queueId: createQueueId(),
    musicInfo,
    requestedBy: nickname,
    createdAt: Date.now(),
  }
  if (top) queue.unshift(item)
  else queue.push(item)
  schedulePersist()
  scheduleUpdate()
  void precheckItem(item)

  if (!nowPlaying) void dispatchNext()
  return { ok: true, duplicated: false, message: '已加入队列', queueId: item.queueId }
}

// 超限时：先删掉自己最早点的一首，再插入新歌（保持「每人最多 N 首」）
export const replaceOldestAndAdd = (musicInfo: LX.Music.MusicInfo, nickname: string, top = false): QueueAddResult => {
  if (!musicInfo?.id || !musicInfo.name) {
    return { ok: false, duplicated: false, message: '歌曲信息不完整' }
  }
  // 重复点同一首歌时不应该先删掉自己的歌
  const same = findSameMusic(musicInfo)
  if (same) {
    same.requestedBy = mergeRequestedBy(same.requestedBy, nickname)
    schedulePersist()
    scheduleUpdate()
    return {
      ok: true,
      duplicated: true,
      message: same.queueId == nowPlaying?.queueId ? '这首歌正在演唱中' : '这首歌已经在队列里了',
      queueId: same.queueId,
    }
  }
  const index = queue.findIndex(item => isRequestedBy(item, nickname))
  if (index < 0) {
    // 自己点过的歌都在「正在演唱」里，无法替换当前歌曲
    return { ok: false, duplicated: false, message: '你点的歌正在演唱，请等唱完或先切歌' }
  }
  queue.splice(index, 1)
  pruneStems()
  schedulePersist()
  return addToQueue(musicInfo, nickname, top)
}

export const removeFromQueue = (queueId: string, token?: string): { ok: boolean, message: string } => {
  const index = queue.findIndex(item => item.queueId == queueId)
  if (index < 0) {
    if (nowPlaying?.queueId == queueId) return { ok: false, message: '正在演唱的歌曲不能删除，请先切歌' }
    return { ok: false, message: '队列里没有这首歌' }
  }
  if (token != null) {
    const nickname = getNickname(token)
    const item = queue[index]
    if (!nickname || !item.requestedBy.split('、').includes(nickname)) {
      return { ok: false, message: '只能删除自己点的歌' }
    }
  }
  queue.splice(index, 1)
  pruneStems()
  schedulePersist()
  scheduleUpdate()
  return { ok: true, message: '已删除' }
}

// 删除单条已唱历史
export const removeHistory = (historyId: string): { ok: boolean, message: string } => {
  const index = history.findIndex(item => item.historyId == historyId)
  if (index < 0) return { ok: false, message: '历史记录不存在' }
  history.splice(index, 1)
  schedulePersist()
  scheduleUpdate()
  return { ok: true, message: '已删除历史' }
}

// 清空全部已唱历史
export const clearHistory = (): { ok: boolean, message: string } => {
  if (!history.length) return { ok: true, message: '历史记录已经是空的' }
  const count = history.length
  history = []
  schedulePersist()
  scheduleUpdate()
  return { ok: true, message: `已清空 ${count} 条历史` }
}

export const moveToTop = (queueId: string): { ok: boolean, message: string } => {
  const index = queue.findIndex(item => item.queueId == queueId)
  if (index < 0) return { ok: false, message: '队列里没有这首歌' }
  const [item] = queue.splice(index, 1)
  queue.unshift(item)
  schedulePersist()
  scheduleUpdate()
  return { ok: true, message: '已置顶' }
}

// 已唱历史只保留最近 20 首，同一首歌重复演唱时把最新记录提到最前
const archiveNowPlaying = (reason: LX.Ktv.HistoryReason) => {
  if (!nowPlaying) return
  const item: LX.Ktv.HistoryItem = {
    historyId: `h_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
    musicInfo: nowPlaying.musicInfo,
    requestedBy: nowPlaying.requestedBy,
    sungAt: Date.now(),
    reason,
  }
  history = [item, ...history.filter(entry => entry.musicInfo.id != item.musicInfo.id)].slice(0, MAX_HISTORY)
  schedulePersist()
}

// 打乱待唱队列顺序（正在演唱的歌曲不受影响）
export const shuffleQueue = (): { ok: boolean, message: string } => {
  if (queue.length < 2) return { ok: false, message: '队列里至少要有 2 首歌才能打乱' }
  const before = queue.map(item => item.queueId).join(',')
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const temp = queue[i]
    queue[i] = queue[j]
    queue[j] = temp
  }
  // 恰好随机结果与原顺序一致时，轮转一首确保界面有变化
  if (queue.map(item => item.queueId).join(',') == before) {
    const first = queue.shift()
    if (first) queue.push(first)
  }
  schedulePersist()
  scheduleUpdate()
  return { ok: true, message: `已打乱 ${queue.length} 首待唱歌曲` }
}

// 清空队列但保留正在演唱的歌曲，2 秒内重复点击只提示一次
export const clearQueue = (): { ok: boolean, message: string, removed?: number } => {
  const now = Date.now()
  if (now - lastClearAt < CLEAR_COOLDOWN) return { ok: false, message: '刚清空过，稍等一下' }
  lastClearAt = now
  const removed = queue.length
  queue = []
  pruneStems()
  schedulePersist()
  if (removed) emitNotice(`队列已清空（${removed} 首）`)
  scheduleUpdate()
  return { ok: true, message: removed ? `已清空队列（${removed} 首）` : '队列里还没有歌', removed }
}

const clearPlayWatch = () => {
  if (playWatchTimer) {
    clearTimeout(playWatchTimer)
    playWatchTimer = null
  }
  playWatchQueueId = ''
}

// 开唱后主机迟迟未开始播放时提醒：可能是播放地址获取或音频缓存较慢
const schedulePlayWatch = (item: LX.Ktv.QueueItem) => {
  clearPlayWatch()
  playWatchQueueId = item.queueId
  playWatchTimer = setTimeout(() => {
    playWatchTimer = null
    if (!nowPlaying || nowPlaying.queueId != playWatchQueueId) return
    if (playbackOwner == 'browser') return
    const host = global.lx.player_status
    if (!host.isKtv) return
    if (host.status == 'playing' || host.status == 'error') return
    const hint = String(host.statusText || '').trim()
    if (host.status == 'paused' && !hint) return
    emitNotice(`《${nowPlaying.musicInfo.name}》${hint || '正在加载/缓存歌曲，请稍候…'}`)
  }, 6000)
  playWatchTimer.unref?.()
}

export const dispatchNext = async(): Promise<boolean> => {
  if (dispatchState.busy) return false
  clearPlayWatch()
  let next = queue.shift()
  // 跳过预检不可用的歌曲，避免出现「开唱即失败」的空白等待
  while (next?.unavailable) {
    emitNotice(`《${next.musicInfo.name}》暂时无法播放，已跳过`)
    next = queue.shift()
  }
  if (!next) {
    if (nowPlaying) {
      if (recording) setRecording(false)
      nowPlaying = null
      playUrl = ''
      lastScore = null
      nowPlayingCover = { queueId: '', url: '' }
      stems = {}
      hostLoadedMusicId = ''
      hostSuspended = false
      hostPendingStop = false
      browserState = { status: 'stoped', progress: 0, duration: 0 }
      browserProgressAt = Date.now()
      stateRevision++
      schedulePersist()
      scheduleUpdate()
      void request('stop').catch(() => {})
    }
    return false
  }
  dispatchState.busy = true
  nowPlaying = next
  lastScore = null
  nowPlayingCover = { queueId: next.queueId, url: getCoverUrl(next.musicInfo) }
  resolveNowPlayingCover(next.queueId, next.musicInfo)
  pruneStems()
  schedulePersist()
  playUrl = getPlayUrl()
  if (playbackOwner == 'browser') {
    clearPlayWatch()
    // 若主机还在为上一首发声（切渠道后的交接期），先彻底停掉，避免新旧歌串音
    if (hostPendingStop) {
      hostPendingStop = false
      if (hostLoadedMusicId) void request('stop').catch(() => {})
      hostLoadedMusicId = ''
      hostSuspended = false
    }
    // 模式 B：不驱动主机播放器，广播新地址让大屏浏览器自行加载播放
    browserState = { status: 'playing', progress: 0, duration: parseInterval(next.musicInfo.interval) }
    browserProgressAt = Date.now()
    stateRevision++
    scheduleUpdate()
    dispatchState.busy = false
    return true
  }
  scheduleUpdate()
  try {
    await request('play', { musicInfo: next.musicInfo, queueId: next.queueId })
    hostLoadedMusicId = next.musicInfo.id
    hostSuspended = false
    hostPendingStop = false
    if (recording) startRecordingTrack()
    schedulePlayWatch(next)
    return true
  } catch (err: any) {
    clearPlayWatch()
    queue.unshift(next)
    if (recording) setRecording(false)
    nowPlaying = null
    playUrl = ''
    lastScore = null
    nowPlayingCover = { queueId: '', url: '' }
    stems = {}
    hostLoadedMusicId = ''
    hostSuspended = false
    hostPendingStop = false
    browserState = { status: 'stoped', progress: 0, duration: 0 }
    browserProgressAt = Date.now()
    stateRevision++
    schedulePersist()
    scheduleUpdate()
    emitNotice(err?.message ?? '播放失败，请保持主窗口打开')
    return false
  } finally {
    dispatchState.busy = false
  }
}

export const handleEnded = () => {
  // 桌面发声时只有主机确实在播放 KTV 歌曲才允许推进队列，避免普通播放结束误触发切歌
  if (playbackOwner != 'browser' && !global.lx.player_status.isKtv) return
  if (recording) setRecording(false)
  if (!nowPlaying) return
  clearPlayWatch()
  archiveNowPlaying('ended')
  void dispatchNext()
}

const sendControl = (action: LX.Player.StatusButtonActions, value?: unknown) => {
  sendTaskbarButtonClick(action, value)
}

export const control = (action: string, value?: unknown): { ok: boolean, message: string } => {
  const isBrowser = playbackOwner == 'browser'
  switch (action) {
    case 'play':
      if (!nowPlaying) {
        if (queue.length) {
          void dispatchNext()
          break
        }
        // 没有正在演唱/待唱歌曲时不向电脑播放器发送 play，避免把播放器上一次的普通歌曲放出来
        return { ok: false, message: '还没有点歌' }
      }
      if (isBrowser) {
        browserState.status = 'playing'
        browserProgressAt = Date.now()
        if (hostPendingStop) sendControl('play')
        stateRevision++
        scheduleUpdate()
        break
      }
      if (!global.lx.player_status.isKtv && hostLoadedMusicId != nowPlaying.musicInfo.id) {
        // 主机当前不是这首 KTV 歌曲：重新加载当前点歌，避免误播放电脑播放器里的旧歌曲
        const musicInfo = nowPlaying.musicInfo
        const queueId = nowPlaying.queueId
        hostPendingStop = false
        hostSuspended = false
        void request('play', { musicInfo, queueId, progress: 0 }).then(() => {
          if (nowPlaying?.queueId == queueId) {
            hostLoadedMusicId = musicInfo.id
            schedulePlayWatch(nowPlaying)
          }
        }).catch(() => {})
        break
      }
      sendControl('play')
      break
    case 'pause':
      if (isBrowser) {
        browserState.progress = getBrowserLiveProgress()
        browserState.status = 'paused'
        browserProgressAt = Date.now()
        if (hostPendingStop) sendControl('pause')
        stateRevision++
        scheduleUpdate()
        break
      }
      sendControl('pause')
      break
    case 'next': {
      if (dispatchState.busy) return { ok: false, message: '正在切歌，请稍候' }
      const now = Date.now()
      if (now - lastNextAt < NEXT_COOLDOWN) return { ok: false, message: '操作太快啦，稍等一下' }
      lastNextAt = now
      if (recording) setRecording(false)
      archiveNowPlaying('skipped')
      void dispatchNext()
      break
    }
    // 重唱：把当前歌曲进度归零并继续播放，不计入已唱历史
    case 'replay': {
      if (!nowPlaying) return { ok: false, message: '当前没有正在演唱的歌曲' }
      const now = Date.now()
      if (now - lastReplayAt < REPLAY_COOLDOWN) return { ok: true, message: 'ok' }
      lastReplayAt = now
      if (isBrowser) {
        browserState.progress = 0
        browserState.status = 'playing'
        browserProgressAt = Date.now()
        if (hostPendingStop) {
          sendControl('seek', 0)
          sendControl('play')
        }
        stateRevision++
        scheduleUpdate()
        break
      }
      sendControl('seek', 0)
      sendControl('play')
      break
    }
    case 'seek': {
      const progress = Number(value)
      if (!Number.isFinite(progress) || progress < 0) return { ok: false, message: '进度无效' }
      const duration = isBrowser ? browserState.duration : global.lx.player_status.duration
      if (duration && progress > duration) return { ok: false, message: '进度超出范围' }
      if (isBrowser) {
        browserState.progress = progress
        browserProgressAt = Date.now()
        if (hostPendingStop) sendControl('seek', progress)
        stateRevision++
        scheduleUpdate()
        break
      }
      sendControl('seek', progress)
      break
    }
    case 'volume': {
      const volume = Number(value)
      if (!Number.isFinite(volume) || volume < 0 || volume > 1) return { ok: false, message: '音量无效' }
      sendControl('volume', volume)
      break
    }
    // 歌词字号档位（0~2），手机与大屏共用，改动立即广播
    case 'lyricFont': {
      const level = Math.floor(Number(value))
      if (!Number.isFinite(level)) return { ok: false, message: '字号无效' }
      lyric.font = Math.min(LYRIC_FONT_LEVELS - 1, Math.max(0, level))
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 歌词偏移（秒，-2~2，步长 0.5），正数表示歌词提前
    case 'lyricOffset': {
      const offset = Number(value)
      if (!Number.isFinite(offset)) return { ok: false, message: '偏移无效' }
      lyric.offset = Math.min(2, Math.max(-2, Math.round(offset / LYRIC_OFFSET_STEP) * LYRIC_OFFSET_STEP))
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 演唱声态：original 原唱 / cut 伴唱 / guide 导唱；accompaniment（L2 纯伴奏）就绪前等同伴唱
    case 'vocalMode': {
      const mode = String(value)
      if (mode != 'original' && mode != 'cut' && mode != 'guide' && mode != 'accompaniment') {
        return { ok: false, message: '声态无效' }
      }
      vocalMode = mode == 'accompaniment' ? 'cut' : mode
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 导唱模式下原唱残留占比，就近归到 0 / 0.15 / 0.3 / 0.5
    case 'guide': {
      const level = Number(value)
      if (!Number.isFinite(level)) return { ok: false, message: '导唱音量无效' }
      guideLevel = GUIDE_LEVELS.reduce((prev, cur) => (Math.abs(cur - level) < Math.abs(prev - level) ? cur : prev), GUIDE_LEVELS[0])
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 升降调（半音，-6~+6）
    case 'pitch': {
      const semitones = Number(value)
      if (!Number.isFinite(semitones)) return { ok: false, message: '升降调无效' }
      pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(semitones)))
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 麦克风音量（0~1），K歌独立于全局音量
    case 'micVolume': {
      const volume = Number(value)
      if (!Number.isFinite(volume)) return { ok: false, message: '麦克风音量无效' }
      micVolume = Math.min(1, Math.max(0, volume))
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 麦克风静音；value 为 true/false，或传 'toggle' 取反
    case 'micMute': {
      micMuted = value === 'toggle' ? !micMuted : value === true || value === 'true'
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 伴奏音量（0~1），独立于全局 player.volume
    case 'musicVolume': {
      const volume = Number(value)
      if (!Number.isFinite(volume)) return { ok: false, message: '伴奏音量无效' }
      musicVolume = Math.min(1, Math.max(0, volume))
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 麦克风混响预设：off / bright / warm / hall
    case 'reverb': {
      const presets: LX.Ktv.ReverbPreset[] = ['off', 'bright', 'warm', 'hall']
      if (!presets.includes(value as LX.Ktv.ReverbPreset)) return { ok: false, message: '混响预设无效' }
      reverb = value as LX.Ktv.ReverbPreset
      schedulePersist()
      scheduleUpdate()
      break
    }
    // 气氛音效（掌声 / 喝彩 / 嘘声）
    case 'effect': {
      const result = playEffect(value as LX.Ktv.EffectKind)
      if (!result.ok) return result
      break
    }
    // 发声方切换：desktop 桌面播放器 / browser 浏览器 <audio>
    case 'playbackOwner': {
      // 用户手动切换发声渠道：取消录音期间的临时主机接管与静音
      recordingTempHost = false
      recordingRestoreClientId = ''
      unmuteRecordingOutput()
      const result = setPlaybackOwner(value as LX.Ktv.PlaybackOwner)
      if (!result.ok) return result
      break
    }
    // 录音开关：仅桌面发声模式可用，一首一文件；value 可为 boolean 或 { start, source, clientId }
    case 'recording': {
      let start = false
      let options: { source?: string, clientId?: string } | undefined
      if (value && typeof value == 'object') {
        const data = value as { start?: unknown, source?: unknown, clientId?: unknown }
        start = data.start === true || data.start === 'true'
        options = {
          source: typeof data.source == 'string' ? data.source : undefined,
          clientId: typeof data.clientId == 'string' ? data.clientId : undefined,
        }
      } else {
        start = value === true || value === 'true'
      }
      const result = setRecording(start, options)
      if (!result.ok) return result
      break
    }
    default:
      return { ok: false, message: `暂不支持的操作：${action}` }
  }
  return { ok: true, message: 'ok' }
}

export const handlePlayerStatus = (patch: Partial<LX.Player.Status>) => {
  const keys = ['status', 'statusText', 'progress', 'duration', 'name', 'singer', 'picUrl', 'volume', 'mute']
  if (!keys.some(key => key in patch)) return
  // 普通播放（非 KTV 归属）的状态不推动 KTV 会话状态与广播
  if (!global.lx.player_status.isKtv) return
  if (patch.status == 'playing') {
    clearPlayWatch()
    lastPlayErrorKey = ''
  } else if (patch.status == 'error' && nowPlaying) {
    clearPlayWatch()
    const key = nowPlaying.queueId
    if (lastPlayErrorKey != key) {
      lastPlayErrorKey = key
      const text = String(patch.statusText ?? global.lx.player_status.statusText ?? '').trim()
      emitNotice(`《${nowPlaying.musicInfo.name}》播放失败${text ? '：' + text : '，请尝试切歌或重新点歌'}`)
    }
  }
  if (playbackOwner == 'browser' && hostPendingStop) {
    // 交接期主机仍在发声：以大屏状态为准，但进度跟主机实时同步
    const host = global.lx.player_status
    browserState = {
      status: host.status == 'playing' ? 'playing' : host.status == 'paused' ? 'paused' : 'stoped',
      progress: getHostLiveProgress(),
      duration: host.duration || browserState.duration,
    }
    browserProgressAt = Date.now()
  }
  // 进度/状态/时长/归属变化时记录采样时刻，供实时进度时钟外推
  if (keys.some(key => key != 'volume' && key != 'mute' && key in patch)) hostSyncAt = Date.now()
  // 版本号用于手机端区分「旧状态回包」和「本次操作已生效」
  stateRevision++
  scheduleUpdate()
}

// 模式 B：大屏浏览器上报播放进度/暂停状态；播完时自动切下一首
export const reportBrowserProgress = (input: {
  progress?: unknown
  duration?: unknown
  status?: unknown
  ended?: unknown
  clientId?: unknown
}): { ok: boolean, message: string } => {
  if (playbackOwner != 'browser') return { ok: false, message: '当前不是浏览器发声模式' }
  const clientId = typeof input?.clientId == 'string' ? input.clientId : ''
  // 指定了实际出声端时，只接受该客户端上报的进度，避免多端同时播放互相覆盖
  if (browserClientId && clientId != browserClientId) return { ok: false, message: '当前不是你的浏览器在发声' }
  if (input?.ended === true) {
    handleEnded()
    return { ok: true, message: 'ok' }
  }
  const progress = Number(input?.progress)
  if (Number.isFinite(progress) && progress >= 0) browserState.progress = progress
  const duration = Number(input?.duration)
  if (Number.isFinite(duration) && duration > 0) browserState.duration = duration
  if (input?.status == 'playing' || input?.status == 'paused' || input?.status == 'stoped') {
    browserState.status = input.status as 'playing' | 'paused' | 'stoped'
  }
  browserProgressAt = Date.now()
  // 大屏真正开声后，完成与主机的声音交接：暂停主机但保留其音频资源，方便随时切回
  if (hostPendingStop && browserState.status == 'playing') {
    hostPendingStop = false
    if (hostLoadedMusicId && nowPlaying && hostLoadedMusicId == nowPlaying.musicInfo.id) {
      sendControl('pause')
      hostSuspended = true
    } else {
      if (hostLoadedMusicId) void request('stop').catch(() => {})
      hostLoadedMusicId = ''
      hostSuspended = false
    }
  }
  stateRevision++
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

export const resetSession = () => {
  if (recording) void request('recordStop').catch(() => {})
  if (recordingTempHost && global.lx.player_status.status == 'playing') sendControl('pause')
  recordingTempHost = false
  recordingRestoreClientId = ''
  unmuteRecordingOutput()
  queue = []
  nowPlaying = null
  history = []
  guests = new Set()
  dispatchState.busy = false
  lastNextAt = 0
  lastClearAt = 0
  lastReplayAt = 0
  stateRevision = 0
  lyric = { font: 1, offset: 0 }
  vocalMode = 'original'
  guideLevel = 0.3
  pitch = 0
  micVolume = 1
  micMuted = false
  musicVolume = 1
  reverb = 'off'
  playbackOwner = getSavedPlaybackOwner()
  browserClientId = ''
  playUrl = ''
  browserState = { status: 'stoped', progress: 0, duration: 0 }
  browserProgressAt = Date.now()
  hostSyncAt = Date.now()
  nowPlayingCover = { queueId: '', url: '' }
  hostLoadedMusicId = ''
  hostSuspended = false
  hostPendingStop = false
  clearPlayWatch()
  lastPlayErrorKey = ''
  clearRecordingState()
  stems = {}
  lastStemReadyJson = ''
  lastScore = null
  lastEffectAt = 0
  resolvingCoverQueueIds.clear()
  if (notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
}

// 启动服务时恢复上次保存的队列、历史与配置项；上次正在演唱的歌曲放回队列首位，避免自动开唱
export const restoreSession = () => {
  flushPersist()
  resetSession()
  const filePath = getStatePath()
  if (!filePath) return
  let saved: any
  try {
    saved = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return
  }
  if (!saved || typeof saved != 'object') return

  if (Array.isArray(saved.queue)) {
    const list: LX.Ktv.QueueItem[] = []
    for (const raw of saved.queue) {
      const item = sanitizeQueueItem(raw)
      if (!item) continue
      if (list.some(entry => entry.queueId == item.queueId || entry.musicInfo.id == item.musicInfo.id)) continue
      list.push(item)
    }
    queue = list
  }
  const lastPlaying = sanitizeQueueItem(saved.nowPlaying)
  if (lastPlaying && !queue.some(entry => entry.musicInfo.id == lastPlaying.musicInfo.id)) {
    queue.unshift(lastPlaying)
  }
  if (Array.isArray(saved.history)) {
    const list: LX.Ktv.HistoryItem[] = []
    for (const raw of saved.history) {
      if (!raw || typeof raw != 'object' || !raw.musicInfo?.id || !raw.musicInfo?.name) continue
      list.push({
        historyId: typeof raw.historyId == 'string' && raw.historyId
          ? raw.historyId
          : `h_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
        musicInfo: raw.musicInfo,
        requestedBy: typeof raw.requestedBy == 'string' ? raw.requestedBy : '家人',
        sungAt: Number(raw.sungAt) || Date.now(),
        reason: raw.reason == 'skipped' ? 'skipped' : 'ended',
      })
      if (list.length >= MAX_HISTORY) break
    }
    history = list
  }
  if (Array.isArray(saved.guests)) {
    guests = new Set<string>(saved.guests.filter((name: any) => typeof name == 'string' && name))
  }
  if (saved.lyric && typeof saved.lyric == 'object') {
    lyric = {
      font: Math.round(clampNumber(saved.lyric.font, 0, LYRIC_FONT_LEVELS - 1, 1)),
      offset: Math.min(2, Math.max(-2, Math.round((Number(saved.lyric.offset) || 0) / LYRIC_OFFSET_STEP) * LYRIC_OFFSET_STEP)),
    }
  }
  if (saved.vocalMode == 'original' || saved.vocalMode == 'cut' || saved.vocalMode == 'guide') {
    vocalMode = saved.vocalMode
  }
  if (Number.isFinite(Number(saved.guideLevel))) {
    const level = Number(saved.guideLevel)
    guideLevel = GUIDE_LEVELS.reduce((prev, cur) => (Math.abs(cur - level) < Math.abs(prev - level) ? cur : prev), GUIDE_LEVELS[0])
  }
  pitch = Math.round(clampNumber(saved.pitch, PITCH_MIN, PITCH_MAX, 0))
  micVolume = clampNumber(saved.micVolume, 0, 1, 1)
  if (typeof saved.micMuted == 'boolean') micMuted = saved.micMuted
  musicVolume = clampNumber(saved.musicVolume, 0, 1, 1)
  if (saved.reverb == 'off' || saved.reverb == 'bright' || saved.reverb == 'warm' || saved.reverb == 'hall') {
    reverb = saved.reverb
  }
  if (saved.lastScore && typeof saved.lastScore == 'object' && saved.lastScore.musicInfo?.id) {
    lastScore = saved.lastScore
  }
}
