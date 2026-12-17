import { randomBytes } from 'node:crypto'
import os from 'node:os'
import { sendTaskbarButtonClick } from '@main/modules/winMain'
import { request } from './bridge'
import { getSessionId, getNickname } from './auth'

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
// 发声方（模式 A 桌面 / 模式 B 浏览器）
let playbackOwner: LX.Ktv.PlaybackOwner = 'desktop'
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
// 是否正在录音
let recording = false
// 最近一次演唱评分
let lastScore: LX.Ktv.ScoreResult | null = null

// 气氛音效：主机侧独立播放，1 秒内只允许一次
export const playEffect = (kind: LX.Ktv.EffectKind): { ok: boolean, message: string } => {
  if (kind != 'applause' && kind != 'cheer' && kind != 'boo') return { ok: false, message: '音效类型无效' }
  const now = Date.now()
  if (now - lastEffectAt < EFFECT_COOLDOWN) return { ok: false, message: '音效响应中，稍等一下' }
  lastEffectAt = now
  void request('effect', { kind }).catch(() => {})
  return { ok: true, message: 'ok' }
}

export const setPlaybackOwner = (owner: LX.Ktv.PlaybackOwner, clientId?: string): { ok: boolean, message: string } => {
  if (owner != 'desktop' && owner != 'browser' && owner != 'both') return { ok: false, message: '发声模式无效' }
  const nextClientId = typeof clientId == 'string' ? clientId.trim().slice(0, 64) : ''
  if (owner == playbackOwner) {
    // 浏览器/同时发声：允许切换实际出声的浏览器客户端（大屏 / 手机）
    if (owner != 'desktop' && nextClientId && nextClientId != browserClientId) {
      browserClientId = nextClientId
      stateRevision++
      scheduleUpdate()
    }
    return { ok: true, message: 'ok' }
  }
  const prevOwner = playbackOwner
  playbackOwner = owner
  if (owner == 'desktop') {
    browserClientId = ''
    playUrl = ''
  } else {
    if (nextClientId) browserClientId = nextClientId
    playUrl = getPlayUrl()
  }
  if (owner == 'browser') {
    // 模式 B：接手主机当前的播放进度，主机停止发声，交给浏览器 <audio>
    const host = global.lx.player_status
    browserState = {
      status: host.status == 'playing' ? 'playing' : host.status == 'paused' ? 'paused' : 'stoped',
      progress: host.progress || 0,
      duration: host.duration || parseInterval(nowPlaying?.musicInfo.interval),
    }
    void request('stop').catch(() => {})
  } else {
    // 桌面/同时发声：状态与进度以主机播放器为准，浏览器 <audio> 只做跟随
    const progress = browserState.progress
    const needResume = prevOwner == 'browser'
    browserState = { status: 'stoped', progress: 0, duration: 0 }
    if (needResume && nowPlaying) {
      // 从浏览器发声切回来：主机按浏览器当前进度续播，避免从头开始
      void request('play', { musicInfo: nowPlaying.musicInfo, queueId: nowPlaying.queueId }).then(() => {
        if (progress > 1) setTimeout(() => { sendControl('seek', progress) }, 500)
      }).catch(() => {})
    }
  }
  stateRevision++
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

const getPlayUrl = () => (nowPlaying ? `/ktv/audio/${encodeURIComponent(nowPlaying.queueId)}` : '')

// 取歌曲封面：不同音源字段位置不同（在线歌曲在 meta.picUrl）
const getCoverUrl = (musicInfo: LX.Music.MusicInfo) => {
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

export const getRecordingState = () => recording
export const setRecordingState = (value: boolean) => {
  recording = value
  scheduleUpdate()
}

// 录音开关：仅主机发声（桌面 / 同时）时可录
export const setRecording = (start: boolean): { ok: boolean, message: string } => {
  if (start && playbackOwner == 'browser') return { ok: false, message: '浏览器发声模式下不支持录音' }
  if (start == recording) return { ok: true, message: 'ok' }
  recording = start
  scheduleUpdate()
  if (start) {
    if (nowPlaying) void request('recordStart', { musicInfo: nowPlaying.musicInfo }).catch(() => {})
  } else {
    void request('recordStop').catch(() => {})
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
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

export const clearScore = () => {
  lastScore = null
  scheduleUpdate()
  return { ok: true, message: 'ok' }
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


export const setHandlers = (handlers: {
  update: (snapshot: LX.Ktv.SessionSnapshot) => void
  notice: (text: string) => void
}) => {
  updateHandler = handlers.update
  noticeHandler = handlers.notice
}

const createQueueId = () => `q_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`

const getState = (): LX.Ktv.PlaybackState => {
  const status = global.lx.player_status
  if (playbackOwner == 'browser') {
    // 模式 B：状态与进度来自大屏浏览器上报；媒体信息取当前演唱歌曲
    return {
      status: browserState.status,
      progress: browserState.progress,
      duration: browserState.duration,
      revision: stateRevision,
      media: nowPlaying
        ? {
            name: nowPlaying.musicInfo.name,
            singer: nowPlaying.musicInfo.singer,
            picUrl: getCoverUrl(nowPlaying.musicInfo),
            queueId: nowPlaying.queueId,
          }
        : null,
      volume: status.volume,
      mute: status.mute,
    }
  }
  return {
    status: status.status,
    progress: status.progress,
    duration: status.duration,
    revision: stateRevision,
    media: status.name
      ? {
          name: status.name,
          singer: status.singer,
          picUrl: status.picUrl,
          queueId: nowPlaying?.queueId ?? null,
        }
      : null,
    volume: status.volume,
    mute: status.mute,
  }
}

export const getSnapshot = (): LX.Ktv.SessionSnapshot => ({
  sessionId: getSessionId(),
  hostName: os.hostname(),
  queue: queue.map(item => ({ ...item })),
  nowPlaying: nowPlaying ? { ...nowPlaying } : null,
  history: history.map(item => ({ ...item })),
  guests: [...guests],
  state: getState(),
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
  playUrl: playbackOwner == 'desktop' ? '' : getPlayUrl(),
  recording,
  lastScore,
})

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
    scheduleUpdate()
    return { ok: true, duplicated: true, message: '这首歌已经在队列里了', queueId: same.queueId }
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
  const index = queue.findIndex(item => isRequestedBy(item, nickname))
  if (index >= 0) {
    queue.splice(index, 1)
  }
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
  scheduleUpdate()
  return { ok: true, message: '已删除' }
}

export const moveToTop = (queueId: string): { ok: boolean, message: string } => {
  const index = queue.findIndex(item => item.queueId == queueId)
  if (index < 0) return { ok: false, message: '队列里没有这首歌' }
  const [item] = queue.splice(index, 1)
  queue.unshift(item)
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
}

// 清空队列但保留正在演唱的歌曲，2 秒内重复点击只提示一次
export const clearQueue = (): { ok: boolean, message: string, removed?: number } => {
  const now = Date.now()
  if (now - lastClearAt < CLEAR_COOLDOWN) return { ok: false, message: '刚清空过，稍等一下' }
  lastClearAt = now
  const removed = queue.length
  queue = []
  if (removed) emitNotice(`队列已清空（${removed} 首）`)
  scheduleUpdate()
  return { ok: true, message: removed ? `已清空队列（${removed} 首）` : '队列里还没有歌', removed }
}

export const dispatchNext = async(): Promise<boolean> => {
  if (dispatchState.busy) return false
  let next = queue.shift()
  // 跳过预检不可用的歌曲，避免出现「开唱即失败」的空白等待
  while (next?.unavailable) {
    emitNotice(`《${next.musicInfo.name}》暂时无法播放，已跳过`)
    next = queue.shift()
  }
  if (!next) {
    if (nowPlaying) {
      nowPlaying = null
      playUrl = ''
      lastScore = null
      browserState = { status: 'stoped', progress: 0, duration: 0 }
      stateRevision++
      scheduleUpdate()
      void request('stop').catch(() => {})
    }
    return false
  }
  dispatchState.busy = true
  nowPlaying = next
  lastScore = null
  playUrl = getPlayUrl()
  if (playbackOwner == 'browser') {
    // 模式 B：不驱动主机播放器，广播新地址让大屏浏览器自行加载播放
    browserState = { status: 'playing', progress: 0, duration: parseInterval(next.musicInfo.interval) }
    stateRevision++
    scheduleUpdate()
    dispatchState.busy = false
    return true
  }
  scheduleUpdate()
  try {
    await request('play', { musicInfo: next.musicInfo, queueId: next.queueId })
    if (recording) void request('recordStart', { musicInfo: next.musicInfo }).catch(() => {})
    return true
  } catch (err: any) {
    queue.unshift(next)
    nowPlaying = null
    scheduleUpdate()
    emitNotice(err?.message ?? '播放失败，请保持主窗口打开')
    return false
  } finally {
    dispatchState.busy = false
  }
}

export const handleEnded = () => {
  if (recording) void request('recordStop').catch(() => {})
  if (!nowPlaying) return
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
      if (!nowPlaying && queue.length) {
        void dispatchNext()
        break
      }
      if (isBrowser) {
        browserState.status = 'playing'
        stateRevision++
        scheduleUpdate()
        break
      }
      sendControl('play')
      break
    case 'pause':
      if (isBrowser) {
        browserState.status = 'paused'
        stateRevision++
        scheduleUpdate()
        break
      }
      sendControl('pause')
      break
    case 'next': {
      const now = Date.now()
      if (now - lastNextAt < NEXT_COOLDOWN) return { ok: false, message: '操作太快啦，稍等一下' }
      lastNextAt = now
      if (dispatchState.busy) return { ok: false, message: '正在切歌，请稍候' }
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
      scheduleUpdate()
      break
    }
    // 歌词偏移（秒，-2~2，步长 0.5），正数表示歌词提前
    case 'lyricOffset': {
      const offset = Number(value)
      if (!Number.isFinite(offset)) return { ok: false, message: '偏移无效' }
      lyric.offset = Math.min(2, Math.max(-2, Math.round(offset / LYRIC_OFFSET_STEP) * LYRIC_OFFSET_STEP))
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
      scheduleUpdate()
      break
    }
    // 导唱模式下原唱残留占比，就近归到 0 / 0.15 / 0.3 / 0.5
    case 'guide': {
      const level = Number(value)
      if (!Number.isFinite(level)) return { ok: false, message: '导唱音量无效' }
      guideLevel = GUIDE_LEVELS.reduce((prev, cur) => (Math.abs(cur - level) < Math.abs(prev - level) ? cur : prev), GUIDE_LEVELS[0])
      scheduleUpdate()
      break
    }
    // 升降调（半音，-6~+6）
    case 'pitch': {
      const semitones = Number(value)
      if (!Number.isFinite(semitones)) return { ok: false, message: '升降调无效' }
      pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(semitones)))
      scheduleUpdate()
      break
    }
    // 麦克风音量（0~1），K歌独立于全局音量
    case 'micVolume': {
      const volume = Number(value)
      if (!Number.isFinite(volume)) return { ok: false, message: '麦克风音量无效' }
      micVolume = Math.min(1, Math.max(0, volume))
      scheduleUpdate()
      break
    }
    // 麦克风静音；value 为 true/false，或传 'toggle' 取反
    case 'micMute': {
      micMuted = value === 'toggle' ? !micMuted : value === true || value === 'true'
      scheduleUpdate()
      break
    }
    // 伴奏音量（0~1），独立于全局 player.volume
    case 'musicVolume': {
      const volume = Number(value)
      if (!Number.isFinite(volume)) return { ok: false, message: '伴奏音量无效' }
      musicVolume = Math.min(1, Math.max(0, volume))
      scheduleUpdate()
      break
    }
    // 麦克风混响预设：off / bright / warm / hall
    case 'reverb': {
      const presets: LX.Ktv.ReverbPreset[] = ['off', 'bright', 'warm', 'hall']
      if (!presets.includes(value as LX.Ktv.ReverbPreset)) return { ok: false, message: '混响预设无效' }
      reverb = value as LX.Ktv.ReverbPreset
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
      const result = setPlaybackOwner(value as LX.Ktv.PlaybackOwner)
      if (!result.ok) return result
      break
    }
    // 录音开关：仅桌面发声模式可用，一首一文件
    case 'recording': {
      const result = setRecording(!!value)
      if (!result.ok) return result
      break
    }
    default:
      return { ok: false, message: `暂不支持的操作：${action}` }
  }
  return { ok: true, message: 'ok' }
}

export const handlePlayerStatus = (patch: Partial<LX.Player.Status>) => {
  const keys = ['status', 'progress', 'duration', 'name', 'singer', 'picUrl', 'volume', 'mute']
  if (!keys.some(key => key in patch)) return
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
  stateRevision++
  scheduleUpdate()
  return { ok: true, message: 'ok' }
}

export const resetSession = () => {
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
  playbackOwner = 'desktop'
  browserClientId = ''
  playUrl = ''
  browserState = { status: 'stoped', progress: 0, duration: 0 }
  recording = false
  lastScore = null
  lastEffectAt = 0
  if (notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
}
