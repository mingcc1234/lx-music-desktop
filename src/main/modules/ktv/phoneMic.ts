import { WebSocket, type RawData } from 'ws'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { sendEvent } from '@main/modules/winMain'
import { getPlaybackOwner, hasNowPlaying, resetReverbForPhoneMic } from './session'

// 二进制音频帧头：magic(4) + version(1) + type(1) + seq(uint16 LE) + sampleRate(uint32 LE)
const HEADER_SIZE = 12
const MAGIC_0 = 0x4b // K
const MAGIC_1 = 0x54 // T
const MAGIC_2 = 0x56 // V
const MAGIC_3 = 0x4d // M
const FRAME_VERSION = 1
const FRAME_TYPE_AUDIO = 1
// 单帧 PCM 上限约 16KB（48kHz 单声道约 170ms），防止异常大包占用内存/IPC
const MAX_PCM_BYTES = 16 * 1024
// 每路手机麦每秒最多转发 300 帧（正常 10ms 一帧为 100 帧/秒）
const MAX_FRAMES_PER_SECOND = 300
// 同时使用的手机麦克风上限
const MAX_PHONE_MICS = 4

// 转发给大屏浏览器的帧头：streamId(1) + version(1) + sampleRate(uint32 LE) + seq(uint16 LE)
const SCREEN_HEADER_SIZE = 8
const SCREEN_FRAME_VERSION = 1

interface ActiveMic {
  clientId: string
  nickname: string
  ws: WebSocket
  streamId: number
  sampleRate: number
  startedAt: number
  frames: number
  windowStart: number
  windowFrames: number
  lastFrameAt: number
}

const activeMics = new Map<string, ActiveMic>()
let nextStreamId = 0
// 大屏浏览器发声时，把手机麦二进制帧直接转发给大屏客户端（由大屏就地混音输出）
let screenBroadcaster: ((data: Buffer) => void) | null = null

export const setScreenBroadcaster = (broadcast: ((data: Buffer) => void) | null) => {
  screenBroadcaster = broadcast
}

const allocateStreamId = () => {
  for (let i = 0; i < 255; i++) {
    nextStreamId = nextStreamId >= 255 ? 1 : nextStreamId + 1
    let used = false
    for (const item of activeMics.values()) {
      if (item.streamId === nextStreamId) {
        used = true
        break
      }
    }
    if (!used) return nextStreamId
  }
  return 1
}

const sendRendererState = () => {
  sendEvent(KTV_RENDERER_EVENT_NAME.phoneMic, {
    type: 'state',
    data: { mics: getActiveMics() },
  })
}

export const getActiveMics = (): LX.Ktv.PhoneMicInfo[] => {
  return [...activeMics.values()].map(item => ({
    clientId: item.clientId,
    nickname: item.nickname,
    sampleRate: item.sampleRate,
    frames: item.frames,
    connectedAt: item.startedAt,
  }))
}

const sendErrorMessage = (ws: WebSocket, message: string) => {
  if (ws.readyState != WebSocket.OPEN) return
  try {
    ws.send(JSON.stringify({ type: 'phoneMicError', data: { message } }))
  } catch {}
}

const removeByClientId = (clientId: string, expectedWs?: WebSocket): boolean => {
  const current = activeMics.get(clientId)
  if (!current) return false
  if (expectedWs && current.ws != expectedWs) return false
  activeMics.delete(clientId)
  return true
}

// 手机端通过已有 /ktv/ws 连接发来的 JSON 控制消息
export const handleControl = (ws: WebSocket, message: any) => {
  if (!message || typeof message.type != 'string') return
  const data = message.data && typeof message.data == 'object' ? message.data : {}
  const nickname = String((ws as any).nickname ?? '').trim()
  if (message.type == 'micStart') {
    if (!nickname) {
      sendErrorMessage(ws, '登录状态已失效，请刷新页面后重试')
      return
    }
    if (nickname == '电视大屏') {
      sendErrorMessage(ws, '大屏端不能用作手机麦克风')
      return
    }
    const clientId = typeof data.clientId == 'string' ? data.clientId.trim().slice(0, 64) : ''
    if (!/^[a-zA-Z0-9_-]+$/.test(clientId)) {
      sendErrorMessage(ws, '设备标识无效')
      return
    }
    const sampleRate = Math.round(Number(data.sampleRate))
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
      sendErrorMessage(ws, '采样率无效')
      return
    }
    if (!activeMics.has(clientId) && activeMics.size >= MAX_PHONE_MICS) {
      sendErrorMessage(ws, `最多同时使用 ${MAX_PHONE_MICS} 部手机麦克风`)
      return
    }
    const existing = activeMics.get(clientId)
    if (existing && existing.ws != ws) {
      // 同一台手机刷新页面/重连：以新连接替换旧连接
      activeMics.delete(clientId)
    }
    const now = Date.now()
    activeMics.set(clientId, {
      clientId,
      nickname,
      ws,
      streamId: existing?.ws == ws ? existing.streamId : allocateStreamId(),
      sampleRate,
      startedAt: existing?.ws == ws ? existing.startedAt : now,
      frames: existing?.ws == ws ? existing.frames : 0,
      windowStart: now,
      windowFrames: 0,
      lastFrameAt: now,
    })
    resetReverbForPhoneMic()
    sendRendererState()
    return
  }
  if (message.type == 'micStop') {
    const clientId = typeof data.clientId == 'string' ? data.clientId.trim() : ''
    if (clientId) {
      if (removeByClientId(clientId, ws)) sendRendererState()
      return
    }
    // 未带 clientId 时停止该连接上的所有手机麦
    let changed = false
    for (const [id, item] of activeMics) {
      if (item.ws == ws) {
        activeMics.delete(id)
        changed = true
      }
    }
    if (changed) sendRendererState()
  }
}

const toBuffer = (raw: RawData): Buffer => {
  if (Buffer.isBuffer(raw)) return raw
  if (Array.isArray(raw)) return Buffer.concat(raw)
  return Buffer.from(raw)
}

// 二进制帧：校验包头、限流后仅把 PCM 载荷转发给渲染进程注入麦克风链
export const handleAudioFrame = (ws: WebSocket, raw: RawData) => {
  // 绝大多数帧来自当前唯一/少数活跃手机麦，直接按连接查找
  let target: ActiveMic | null = null
  for (const item of activeMics.values()) {
    if (item.ws == ws) {
      target = item
      break
    }
  }
  if (!target) return
  const buffer = toBuffer(raw)
  if (buffer.length <= HEADER_SIZE || buffer.length - HEADER_SIZE > MAX_PCM_BYTES) return
  if (buffer[0] != MAGIC_0 || buffer[1] != MAGIC_1 || buffer[2] != MAGIC_2 || buffer[3] != MAGIC_3) return
  if (buffer[4] != FRAME_VERSION || buffer[5] != FRAME_TYPE_AUDIO) return
  const payloadLength = buffer.length - HEADER_SIZE
  if (payloadLength % 2 != 0) return
  const now = Date.now()
  if (now - target.windowStart >= 1000) {
    target.windowStart = now
    target.windowFrames = 0
  }
  target.windowFrames++
  if (target.windowFrames > MAX_FRAMES_PER_SECOND) return
  const headerRate = buffer.readUInt32LE(8)
  const sampleRate = headerRate >= 8000 && headerRate <= 96000 ? headerRate : target.sampleRate
  target.sampleRate = sampleRate
  target.frames++
  target.lastFrameAt = now

  if (!global.lx.appSetting['ktv.enable']) return
  // 仅 K歌 正在演唱时转发，避免空闲时把环境声混入普通播放/空放
  if (!hasNowPlaying()) return

  const seq = buffer.readUInt16LE(6)
  const owner = getPlaybackOwner()
  // 电脑发声 / 同时发声：转发给桌面渲染进程混音
  if (owner !== 'browser') {
    const pcm = new Uint8Array(payloadLength)
    pcm.set(buffer.subarray(HEADER_SIZE))
    sendEvent(KTV_RENDERER_EVENT_NAME.phoneMic, {
      type: 'audio',
      data: {
        clientId: target.clientId,
        seq,
        sampleRate,
        pcm: pcm.buffer,
      },
    })
  }
  // 大屏发声 / 同时发声：直接转发给大屏浏览器，由大屏自身与伴奏混音后输出
  if (owner !== 'desktop' && screenBroadcaster) {
    const frame = Buffer.allocUnsafe(SCREEN_HEADER_SIZE + payloadLength)
    frame[0] = target.streamId & 0xff
    frame[1] = SCREEN_FRAME_VERSION
    frame.writeUInt32LE(sampleRate, 2)
    frame.writeUInt16LE(seq, 6)
    buffer.copy(frame, SCREEN_HEADER_SIZE, HEADER_SIZE, buffer.length)
    screenBroadcaster(frame)
  }
}

export const handleClose = (ws: WebSocket) => {
  let changed = false
  for (const [id, item] of activeMics) {
    if (item.ws == ws) {
      activeMics.delete(id)
      changed = true
    }
  }
  if (changed) sendRendererState()
}

export const reset = () => {
  const hadActive = activeMics.size > 0
  activeMics.clear()
  if (hadActive) sendRendererState()
}
