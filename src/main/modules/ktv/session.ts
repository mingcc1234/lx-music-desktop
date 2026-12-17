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

let queue: LX.Ktv.QueueItem[] = []
let nowPlaying: LX.Ktv.QueueItem | null = null
let history: LX.Ktv.HistoryItem[] = []
let guests = new Set<string>()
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

export interface QueueAddResult {
  ok: boolean
  duplicated: boolean
  message: string
  queueId?: string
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

  const item: LX.Ktv.QueueItem = {
    queueId: createQueueId(),
    musicInfo,
    requestedBy: nickname,
    createdAt: Date.now(),
  }
  if (top) queue.unshift(item)
  else queue.push(item)
  scheduleUpdate()

  if (!nowPlaying) void dispatchNext()
  return { ok: true, duplicated: false, message: '已加入队列', queueId: item.queueId }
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
  const next = queue.shift()
  if (!next) {
    if (nowPlaying) {
      nowPlaying = null
      scheduleUpdate()
      void request('stop').catch(() => {})
    }
    return false
  }
  dispatchState.busy = true
  nowPlaying = next
  scheduleUpdate()
  try {
    await request('play', { musicInfo: next.musicInfo, queueId: next.queueId })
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
  if (!nowPlaying) return
  archiveNowPlaying('ended')
  void dispatchNext()
}

const sendControl = (action: LX.Player.StatusButtonActions, value?: unknown) => {
  sendTaskbarButtonClick(action, value)
}

export const control = (action: string, value?: unknown): { ok: boolean, message: string } => {
  switch (action) {
    case 'play':
      if (!nowPlaying && queue.length) {
        void dispatchNext()
        break
      }
      sendControl('play')
      break
    case 'pause':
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
      sendControl('seek', 0)
      sendControl('play')
      break
    }
    case 'seek': {
      const progress = Number(value)
      if (!Number.isFinite(progress) || progress < 0) return { ok: false, message: '进度无效' }
      const duration = global.lx.player_status.duration
      if (duration && progress > duration) return { ok: false, message: '进度超出范围' }
      sendControl('seek', progress)
      break
    }
    case 'volume': {
      const volume = Number(value)
      if (!Number.isFinite(volume) || volume < 0 || volume > 1) return { ok: false, message: '音量无效' }
      sendControl('volume', volume)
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
  if (notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
}
