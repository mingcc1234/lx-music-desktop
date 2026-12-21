import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { reactive, toRaw } from '@common/utils/vueTools'
import { getMusicUrl } from '@renderer/core/music'
import { ktv } from '@renderer/store/ktv'
import { playMusicInfo } from '@renderer/store/player/state'
import { sendKtvAction } from '@renderer/utils/ipc'
import { activateKtvStemPlayback } from '@renderer/plugins/player'

export interface KtvStemInfo {
  key: string
  urls: LX.Ktv.StemUrls
  duration: number
  frames: number
  sampleRate: number
}

type StemStage = LX.Ktv.StemStage

interface StemState {
  status: StemStage
  progress: number
  message?: string
}

export const ktvStems = reactive<{
  bySongId: Record<string, StemState>
  // 已有缓存伴奏分轨的歌曲（按 musicId 索引，true 表示已就绪）
  readyBySongId: Record<string, boolean>
  // 已有缓存原曲音频的歌曲（按 musicId 索引）
  audioReadyBySongId: Record<string, boolean>
}>({
  bySongId: {},
  readyBySongId: {},
  audioReadyBySongId: {},
})

// 空闲自动缓存/分轨的当前任务进度
export const ktvIdleStem = reactive<{
  active: boolean
  currentId: string
  currentName: string
  currentSinger: string
  status: LX.Ktv.StemStage | ''
  percent: number
  message: string
}>({
  active: false,
  currentId: '',
  currentName: '',
  currentSinger: '',
  status: '',
  percent: 0,
  message: '',
})

// 后台空闲缓存/分轨任务优先级：当前歌曲 0 > 下一首 1 > 其余已点按顺序 > 后台任务
export const KTV_BACKGROUND_PRIORITY = 1000
const CANCEL_ERROR = '__ktv_task_canceled__'

const cacheBySongId = new Map<string, KtvStemInfo>()
const keyToSongId = new Map<string, string>()
const pendingTasks = new Map<string, PendingTask>()
const checkingIds = new Set<string>()

let lastReportedStemJson = ''

// 把当前歌曲与已点队列的分轨状态同步给主进程，由主进程广播给大屏与手机端
export const reportKtvStemProgress = () => {
  const session = ktv.session
  const payload: Record<string, LX.Ktv.StemProgress> = {}
  const ready: Record<string, boolean> = {}
  const push = (musicInfo: LX.Music.MusicInfo | null | undefined) => {
    if (!musicInfo?.id) return
    if (ktvStems.readyBySongId[musicInfo.id]) ready[musicInfo.id] = true
    const state = ktvStems.bySongId[musicInfo.id]
    if (!state || state.status == 'idle' || state.status == 'ready') return
    const item: LX.Ktv.StemProgress = {
      musicId: musicInfo.id,
      status: state.status,
      progress: state.progress,
    }
    if (state.message) item.message = state.message
    payload[musicInfo.id] = item
  }
  if (session) {
    push(session.nowPlaying?.musicInfo)
    for (const item of session.queue ?? []) push(item.musicInfo)
    for (const item of session.history ?? []) push(item.musicInfo)
  }
  const json = JSON.stringify({ stems: payload, ready })
  if (json == lastReportedStemJson) return
  lastReportedStemJson = json
  void sendKtvAction<{ ok: boolean, message: string }, {
    stems: Record<string, LX.Ktv.StemProgress>
    ready: Record<string, boolean>
  }>('stemProgress', { stems: payload, ready }).catch(() => {})
}

const setSongStatus = (songId: string, patch: Partial<StemState>) => {
  const current = ktvStems.bySongId[songId] ?? { status: 'idle' as StemStage, progress: 0 }
  const next = { ...current, ...patch }
  ktvStems.bySongId[songId] = next
  if (patch.status == 'ready') ktvStems.readyBySongId[songId] = true
  if (ktvIdleStem.currentId == songId) {
    ktvIdleStem.status = next.status
    ktvIdleStem.percent = next.progress
    ktvIdleStem.message = next.message ?? ''
  }
  reportKtvStemProgress()
}

// 批量检测歌曲是否已缓存原曲音频 / 已有缓存伴奏（结果写入本地状态，未检测过的才请求主进程）
export const checkCacheStatus = async(
  musicInfos: Array<LX.Music.MusicInfo | null | undefined> | null | undefined,
) => {
  const list: LX.Music.MusicInfo[] = []
  const seen = new Set<string>()
  for (const info of musicInfos ?? []) {
    if (!info?.id || seen.has(info.id)) continue
    if (ktvStems.readyBySongId[info.id] !== undefined && ktvStems.audioReadyBySongId[info.id] !== undefined) continue
    if (checkingIds.has(info.id)) continue
    seen.add(info.id)
    list.push(info)
  }
  if (!list.length) return
  for (const id of seen) checkingIds.add(id)
  try {
    const result = await sendKtvAction<Record<string, LX.Ktv.CacheStatus>, { musicInfos: LX.Music.MusicInfo[] }>('cacheCheck', {
      musicInfos: list.map(toPlainMusicInfo),
    })
    let stemChanged = false
    for (const info of list) {
      const status = result?.[info.id]
      const stem = !!status?.stem
      const audio = !!status?.audio
      if (stem) {
        if (ktvStems.readyBySongId[info.id] !== true) stemChanged = true
        ktvStems.readyBySongId[info.id] = true
      } else if (ktvStems.readyBySongId[info.id] === undefined) {
        ktvStems.readyBySongId[info.id] = false
      }
      if (audio) {
        ktvStems.audioReadyBySongId[info.id] = true
      } else if (ktvStems.audioReadyBySongId[info.id] === undefined) {
        ktvStems.audioReadyBySongId[info.id] = false
      }
    }
    if (stemChanged) reportKtvStemProgress()
  } catch {} finally {
    for (const id of seen) checkingIds.delete(id)
  }
}

export const checkStemReady = checkCacheStatus

const toPlainMusicInfo = (musicInfo: LX.Music.MusicInfo): LX.Music.MusicInfo => JSON.parse(JSON.stringify(toRaw(musicInfo)))

// 异步写入 PCM，避免大文件同步落盘阻塞渲染进程事件循环
const writePcmFile = async(filePath: string, buffer: AudioBuffer) => {
  const frames = buffer.length
  const left = buffer.getChannelData(0)
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left
  const leftView = Buffer.from(left.buffer, left.byteOffset, frames * 4)
  const rightView = Buffer.from(right.buffer, right.byteOffset, frames * 4)
  const handle = await fsp.open(filePath, 'w')
  try {
    let offset = 0
    while (offset < leftView.length) {
      const { bytesWritten } = await handle.write(leftView, offset, leftView.length - offset)
      if (!bytesWritten) throw new Error('写入音频数据失败')
      offset += bytesWritten
    }
    offset = 0
    while (offset < rightView.length) {
      const { bytesWritten } = await handle.write(rightView, offset, rightView.length - offset)
      if (!bytesWritten) throw new Error('写入音频数据失败')
      offset += bytesWritten
    }
  } finally {
    await handle.close()
  }
}

const toStemInfo = (ready: LX.Ktv.StemReadyResult): KtvStemInfo => ({
  key: ready.key,
  urls: ready.urls,
  duration: ready.duration,
  frames: ready.frames,
  sampleRate: ready.sampleRate,
})

// 主进程分轨进度事件：按 key 映射回歌曲
export const handleKtvStemEvent = (event: LX.Ktv.StemEvent) => {
  if (!event?.key) return
  const songId = keyToSongId.get(event.key)
  if (!songId) return
  if (event.status == 'downloading-model') {
    setSongStatus(songId, { status: 'downloading-model', progress: Math.min(1, Math.max(0, event.progress)), message: '' })
  } else if (event.status == 'processing') {
    setSongStatus(songId, { status: 'processing', progress: Math.min(1, Math.max(0, event.progress)), message: '' })
  } else if (event.status == 'ready') {
    setSongStatus(songId, { status: 'ready', progress: 1, message: '' })
  } else if (event.status == 'error') {
    setSongStatus(songId, { status: 'error', progress: 0, message: event.message ?? '分轨处理失败' })
  }
}

const readResponseAudio = async(
  response: Response,
  onProgress?: (progress: number) => void,
): Promise<{ buffer: ArrayBuffer, mime: string }> => {
  const mime = response.headers.get('content-type') ?? 'audio/mpeg'
  if (!response.body) {
    const buffer = await response.arrayBuffer()
    onProgress?.(1)
    return { buffer, mime }
  }
  const total = Number(response.headers.get('content-length')) || 0
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    chunks.push(value)
    received += value.length
    if (onProgress) onProgress(total > 0 ? Math.min(0.99, received / total) : 0)
  }
  const merged = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  onProgress?.(1)
  return { buffer: merged.buffer, mime }
}

// 下载歌曲原始音频；缓存的播放地址可能过期或失效（HTTP 403/410/404 等），失败时刷新地址并切换备用音源重试
const fetchOnlineAudio = async(
  musicInfo: LX.Music.MusicInfo,
  onProgress?: (progress: number) => void,
): Promise<{ buffer: ArrayBuffer, mime: string }> => {
  const request = async(isRefresh: boolean) => {
    const url = await getMusicUrl({ musicInfo, isRefresh, allowToggleSource: true })
    if (!url) throw new Error('无法获取音频播放地址')
    const response = await fetch(url)
    if (!response.ok) throw new Error(`音频下载失败（HTTP ${response.status}）`)
    return await readResponseAudio(response, onProgress)
  }
  try {
    return await request(false)
  } catch (err: any) {
    if (err?.message === CANCEL_ERROR) throw err
    console.warn('KTV audio fetch failed, retry with refreshed url:', err?.message ?? err)
    return await request(true)
  }
}

// 读取已缓存原曲音频的本地播放地址（未缓存或服务未启动时返回空字符串）
export const getCachedAudioUrl = async(musicInfo: LX.Music.MusicInfo | null | undefined): Promise<string> => {
  if (!musicInfo?.id) return ''
  return await sendKtvAction<string, { musicInfo: LX.Music.MusicInfo }>('cachedAudioUrl', {
    musicInfo: toPlainMusicInfo(musicInfo),
  }).catch(() => '')
}

// 分轨解码用的音频：优先读取本地已缓存原曲音频，未缓存时再走在线源
const fetchStemAudio = async(musicInfo: LX.Music.MusicInfo): Promise<ArrayBuffer> => {
  const cachedUrl = await getCachedAudioUrl(musicInfo)
  if (cachedUrl) {
    try {
      const response = await fetch(cachedUrl)
      if (response.ok) return await response.arrayBuffer()
    } catch {}
  }
  return (await fetchOnlineAudio(musicInfo)).buffer
}

// 把原曲音频缓存到统一缓存目录（按歌名-歌手文件夹），供离线播放与分轨复用
export const cacheKtvSongAudio = async(
  musicInfo: LX.Music.MusicInfo,
  shouldCancel?: () => boolean,
): Promise<boolean> => {
  const songId = musicInfo.id
  const canceled = () => shouldCancel?.() === true
  setSongStatus(songId, { status: 'caching', progress: 0, message: '' })
  try {
    const plainInfo = toPlainMusicInfo(musicInfo)
    let lastProgressAt = 0
    const { buffer, mime } = await fetchOnlineAudio(plainInfo, (progress) => {
      if (canceled()) throw new Error(CANCEL_ERROR)
      const now = Date.now()
      if (progress < 1 && now - lastProgressAt < 150) return
      lastProgressAt = now
      setSongStatus(songId, { status: 'caching', progress, message: '' })
    })
    if (canceled()) throw new Error(CANCEL_ERROR)
    const result = await sendKtvAction<{ ok: boolean, message: string }, {
      musicInfo: LX.Music.MusicInfo
      buffer: ArrayBuffer
      mime: string
    }>('writeAudioCache', {
      musicInfo: plainInfo,
      buffer,
      mime,
    })
    if (!result?.ok) throw new Error(result?.message || '写入音频缓存失败')
    ktvStems.audioReadyBySongId[songId] = true
    return true
  } catch (err: any) {
    if (canceled() || err?.message === CANCEL_ERROR) {
      setSongStatus(songId, { status: 'idle', progress: 0, message: '' })
      return false
    }
    console.error('Cache KTV song audio failed:', err)
    setSongStatus(songId, { status: 'error', progress: 0, message: err?.message ?? '音频缓存失败' })
    return false
  }
}

const doPrepare = async(
  musicInfo: LX.Music.MusicInfo,
  shouldCancel?: () => boolean,
): Promise<KtvStemInfo | null> => {
  const songId = musicInfo.id
  const canceled = () => shouldCancel?.() === true
  const checkCanceled = () => {
    if (canceled()) throw new Error(CANCEL_ERROR)
  }
  let pcmPath = ''
  let stemKey = ''
  setSongStatus(songId, { status: 'preparing', progress: 0, message: '' })
  try {
    const plainInfo = toPlainMusicInfo(musicInfo)
    const prepared = await sendKtvAction<LX.Ktv.StemPrepareResult, { musicInfo: LX.Music.MusicInfo }>('stemPrepare', { musicInfo: plainInfo })
    stemKey = prepared.key
    keyToSongId.set(prepared.key, songId)
    if (prepared.status == 'ready') {
      const info = toStemInfo(prepared)
      setSongStatus(songId, { status: 'ready', progress: 1, message: '' })
      return info
    }
    checkCanceled()
    pcmPath = prepared.pcmPath
    setSongStatus(songId, { status: 'decoding', progress: 0 })
    const arrayBuffer = await fetchStemAudio(plainInfo)
    checkCanceled()
    const offline = new OfflineAudioContext(2, 44100, 44100)
    const audioBuffer = await offline.decodeAudioData(arrayBuffer)
    checkCanceled()
    const frames = audioBuffer.length
    if (!frames) throw new Error('音频解码失败')
    await writePcmFile(pcmPath, audioBuffer)
    checkCanceled()
    setSongStatus(songId, { status: 'processing', progress: 0 })
    const ready = await sendKtvAction<LX.Ktv.StemRunResult, {
      musicInfo: LX.Music.MusicInfo
      key: string
      pcmPath: string
      frames: number
      sampleRate: number
    }>('stemRun', {
      musicInfo: plainInfo,
      key: prepared.key,
      pcmPath,
      frames,
      sampleRate: 44100,
    })
    if (ready.status === 'canceled') throw new Error(CANCEL_ERROR)
    const info = toStemInfo(ready)
    setSongStatus(songId, { status: 'ready', progress: 1, message: '' })
    return info
  } catch (err: any) {
    if (pcmPath) {
      try {
        fs.rmSync(pcmPath, { force: true })
      } catch {}
    }
    if (canceled() || err?.message === CANCEL_ERROR || err?.message === '分轨任务已取消') {
      if (stemKey && keyToSongId.get(stemKey) === songId) keyToSongId.delete(stemKey)
      setSongStatus(songId, { status: 'idle', progress: 0, message: '' })
      return null
    }
    console.error('Prepare KTV stems failed:', err)
    setSongStatus(songId, { status: 'error', progress: 0, message: err?.message ?? '分轨处理失败' })
    return null
  }
}

const maybeActivateForCurrentSong = (musicInfo: LX.Music.MusicInfo, info: KtvStemInfo) => {
  const session = ktv.session
  if (!session || session.nowPlaying?.musicInfo?.id != musicInfo.id) return
  if (!ktv.hostPlaying) return
  if (session.vocalMode == 'original') return
  if (session.playbackOwner == 'browser') return
  if (playMusicInfo.musicInfo?.id != musicInfo.id) return
  activateKtvStemPlayback(info.urls)
}

interface PendingTask {
  musicInfo: LX.Music.MusicInfo
  priority: number
  cancelled: boolean
  promise: Promise<KtvStemInfo | null>
  resolve: (info: KtvStemInfo | null) => void
}

const queue: PendingTask[] = []
let running = false
let runningTask: PendingTask | null = null

const insertPendingTask = (task: PendingTask) => {
  let index = queue.length
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].priority > task.priority) {
      index = i
      break
    }
  }
  queue.splice(index, 0, task)
}

const cancelTaskIfBackground = (task: PendingTask, incomingPriority: number) => {
  if (task.cancelled) return
  if (task.priority < KTV_BACKGROUND_PRIORITY) return
  if (incomingPriority >= KTV_BACKGROUND_PRIORITY) return
  task.cancelled = true
  // 主进程 worker 若正在分轨则立即终止，让高优先级歌曲尽快开始
  void sendKtvAction('stemCancel').catch(() => {})
}

const pump = async() => {
  if (running) return
  running = true
  while (queue.length) {
    const task = queue.shift()
    if (!task) continue
    runningTask = task
    const songId = task.musicInfo.id
    const isBackground = task.priority >= KTV_BACKGROUND_PRIORITY
    if (isBackground && !task.cancelled) {
      ktvIdleStem.active = true
      ktvIdleStem.currentId = songId
      ktvIdleStem.currentName = task.musicInfo.name || ''
      ktvIdleStem.currentSinger = task.musicInfo.singer || ''
      ktvIdleStem.status = ''
      ktvIdleStem.percent = 0
      ktvIdleStem.message = ''
    }
    const shouldCancel = () => task.cancelled
    let info: KtvStemInfo | null = null
    // 所有任务先确保原曲已缓存，再分轨；后台任务可被当前/下一首高优先级任务打断
    if (!task.cancelled && ktvStems.audioReadyBySongId[songId] !== true) {
      await cacheKtvSongAudio(task.musicInfo, shouldCancel).catch(() => false)
    }
    if (!task.cancelled) {
      const existingCached = cacheBySongId.get(songId)
      if (existingCached) {
        info = existingCached
      } else {
        info = await doPrepare(task.musicInfo, shouldCancel).catch(() => null)
        if (info) cacheBySongId.set(songId, info)
      }
    }
    if (task.cancelled && !info) {
      setSongStatus(songId, { status: 'idle', progress: 0, message: '' })
    }
    if (isBackground && ktvIdleStem.currentId == songId) {
      ktvIdleStem.active = false
      ktvIdleStem.currentId = ''
      ktvIdleStem.currentName = ''
      ktvIdleStem.currentSinger = ''
      ktvIdleStem.status = ''
      ktvIdleStem.percent = 0
      ktvIdleStem.message = ''
    }
    if (info) maybeActivateForCurrentSong(task.musicInfo, info)
    runningTask = null
    if (pendingTasks.get(songId) === task) pendingTasks.delete(songId)
    task.resolve(info)
  }
  running = false
}

// 获取已就绪的分轨（同步，供播放器选择音源）
export const getPreparedStems = (musicInfo: LX.Music.MusicInfo | null | undefined): KtvStemInfo | null => {
  if (!musicInfo?.id) return null
  return cacheBySongId.get(musicInfo.id) ?? null
}

// 清空缓存后重置本地缓存状态，让已缓存歌曲重新进入待缓存/分轨状态
export const resetKtvStemCacheState = () => {
  for (const id of Object.keys(ktvStems.readyBySongId)) {
    Reflect.deleteProperty(ktvStems.readyBySongId, id)
  }
  for (const id of Object.keys(ktvStems.audioReadyBySongId)) {
    Reflect.deleteProperty(ktvStems.audioReadyBySongId, id)
  }
  for (const id of Object.keys(ktvStems.bySongId)) {
    Reflect.deleteProperty(ktvStems.bySongId, id)
  }
  ktvIdleStem.active = false
  ktvIdleStem.currentId = ''
  ktvIdleStem.status = ''
  ktvIdleStem.percent = 0
  ktvIdleStem.message = ''
  cacheBySongId.clear()
  keyToSongId.clear()
  reportKtvStemProgress()
}

// 请求缓存并准备分轨（去重 + 按优先级串行处理）
// priority 数值越小优先级越高：当前歌曲 0 > 下一首 1 > 其余已点按顺序 > 后台空闲任务 1000
export const prepareKtvStems = async(
  musicInfo: LX.Music.MusicInfo | null | undefined,
  priority: boolean | number = false,
): Promise<KtvStemInfo | null> => {
  if (!musicInfo?.id) return null
  const songId = musicInfo.id
  const numericPriority = typeof priority == 'number' ? priority : (priority ? 0 : 2)
  const cached = cacheBySongId.get(songId)
  if (cached && ktvStems.audioReadyBySongId[songId] === true) {
    ktvStems.readyBySongId[songId] = true
    return cached
  }
  const existing = pendingTasks.get(songId)
  if (existing) {
    if (runningTask === existing) {
      if (existing.priority >= KTV_BACKGROUND_PRIORITY && numericPriority < KTV_BACKGROUND_PRIORITY) {
        // 正在跑的后台低优先级任务被高优先级同曲目打断：取消旧任务并新建高优先级任务
        cancelTaskIfBackground(existing, numericPriority)
        existing.priority = numericPriority
        pendingTasks.delete(songId)
      } else {
        existing.priority = numericPriority
        return await existing.promise
      }
    } else {
      if (existing.priority !== numericPriority) {
        const index = queue.indexOf(existing)
        if (index >= 0) queue.splice(index, 1)
        existing.priority = numericPriority
        insertPendingTask(existing)
      }
      return await existing.promise
    }
  } else if (runningTask) {
    cancelTaskIfBackground(runningTask, numericPriority)
  }
  let resolveFn!: (info: KtvStemInfo | null) => void
  const promise = new Promise<KtvStemInfo | null>((resolve) => {
    resolveFn = resolve
  })
  const task: PendingTask = {
    musicInfo,
    priority: numericPriority,
    cancelled: false,
    promise,
    resolve: (info) => {
      resolveFn(info)
    },
  }
  pendingTasks.set(songId, task)
  insertPendingTask(task)
  void pump()
  return await promise
}

// 当前歌曲声态切到伴唱/导唱时调用：分轨已就绪则立即热切换
export const activateReadyKtvStems = () => {
  const session = ktv.session
  const song = session?.nowPlaying?.musicInfo
  if (!session || !song || session.vocalMode == 'original') return
  if (!ktv.hostPlaying) return
  if (session.playbackOwner == 'browser') return
  if (playMusicInfo.musicInfo?.id != song.id) return
  const info = cacheBySongId.get(song.id)
  if (!info) return
  activateKtvStemPlayback(info.urls)
}
