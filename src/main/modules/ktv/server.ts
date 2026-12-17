import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import type { Socket } from 'node:net'
import { Readable, type Duplex } from 'node:stream'
import { WebSocketServer, WebSocket } from 'ws'
import qrcode from 'qrcode-generator'
import { getAddress } from '@common/utils/nodejs'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { sendEvent } from '@main/modules/winMain'
import * as auth from './auth'
import * as session from './session'
import { request } from './bridge'
import { diagnose } from './diagnose'
import { clearLyricCache, getLyric } from './lyric'
import * as songs from './songs'
import * as recordings from './recordings'

const API_PREFIX = '/ktv'
const MAX_BODY_SIZE = 512 * 1024
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

let httpServer: http.Server | null = null
let wss: WebSocketServer | null = null
let heartbeatTimer: NodeJS.Timeout | null = null
let sockets = new Set<Socket>()
let currentPort = '23333'
let currentBindLan = true
// 热门榜缓存，避免频繁请求音源
const HOT_CACHE_TTL = 10 * 60 * 1000
let hotCache: { at: number, list: LX.Music.MusicInfo[] } | null = null
let status: LX.Ktv.Status = {
  status: false,
  message: '',
  port: '23333',
  bindLan: true,
  address: [],
  hostName: os.hostname(),
  url: '',
  fixedUrl: '',
  screenUrl: '',
  qr: '',
  ticketExpireAt: 0,
}

const sendJson = (res: http.ServerResponse, code: number, data: unknown) => {
  const body = JSON.stringify(data)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

const sendText = (res: http.ServerResponse, code: number, text: string) => {
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

const getStaticRoot = () => path.join(global.staticPath, 'ktv')

const serveStatic = (res: http.ServerResponse, pathname: string) => {
  const root = path.resolve(getStaticRoot())
  const relative = pathname.replace(/^\/+/, '') || 'index.html'
  const filePath = path.resolve(root, relative)
  if (filePath != root && !filePath.startsWith(root + path.sep)) {
    sendText(res, 403, 'Forbidden')
    return
  }
  fs.stat(filePath, (err, stat) => {
    if (err != null || !stat.isFile()) {
      sendText(res, 404, 'Not Found')
      return
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    })
    fs.createReadStream(filePath).pipe(res)
  })
}

const readBody = async(req: http.IncomingMessage): Promise<any> => new Promise((resolve, reject) => {
  let size = 0
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > MAX_BODY_SIZE) {
      reject(new Error('请求内容过大'))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    if (!chunks.length) {
      resolve({})
      return
    }
    try {
      resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    } catch {
      reject(new Error('请求内容格式错误'))
    }
  })
  req.on('error', reject)
})

const getToken = (req: http.IncomingMessage, url: URL) => {
  const authHeader = req.headers.authorization
  if (typeof authHeader == 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim()
  }
  return url.searchParams.get('k') ?? url.searchParams.get('token') ?? undefined
}

const isLocalRequest = (req: http.IncomingMessage) => {
  const ip = req.socket.remoteAddress ?? ''
  return ip == '127.0.0.1' || ip == '::1' || ip == '::ffff:127.0.0.1'
}

const getLanAddress = () => getAddress()[0] ?? '127.0.0.1'

const createQr = (text: string) => {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  return qr.createDataURL(6, 8)
}

// 对外地址：可填公网域名/反向代理前缀（如 https://ktv.example.com 或 ktv.example.com:8443），留空则使用局域网 IP
const getPublicOrigin = () => {
  const raw = String(global.lx.appSetting['ktv.publicHost'] ?? '').trim().replace(/\/+$/, '')
  if (!raw) return ''
  return /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
}
const buildBaseUrl = (port: string) => getPublicOrigin() || `http://${getLanAddress()}:${port}`

const buildJoinUrl = (port: string, ticket: string) => `${buildBaseUrl(port)}/ktv/?t=${ticket}`
// 大屏入口：不带票据，直接输入即可打开（开了「只允许扫码进入」时用带票据的 buildScreenJoinUrl）
const buildScreenUrl = (port: string) => `${buildBaseUrl(port)}/ktv/screen`
// 固定入口：不带票据，收藏后长期可用（没开「只允许扫码进入」时无需扫码、无需重新登录）
const buildFixedUrl = (port: string) => `${buildBaseUrl(port)}/ktv/`

export const getStatus = (): LX.Ktv.Status => {
  if (!status.status) return { ...status }
  // 二维码内容保留带票据的地址，开启「只允许扫码进入」时扫码才能通过校验
  const joinUrl = buildJoinUrl(currentPort, auth.getTicket())
  return {
    ...status,
    port: currentPort,
    bindLan: currentBindLan,
    address: getAddress(),
    hostName: os.hostname(),
    url: buildFixedUrl(currentPort),
    fixedUrl: buildFixedUrl(currentPort),
    screenUrl: buildScreenUrl(currentPort),
    qr: createQr(joinUrl),
    ticketExpireAt: auth.getTicketExpireAt(),
  }
}

const broadcast = (message: unknown) => {
  if (!wss) return
  const data = JSON.stringify(message)
  for (const client of wss.clients) {
    if (client.readyState == WebSocket.OPEN) client.send(data)
  }
}

// 桌面端以约 10Hz 下发的频谱，仅广播给大屏（不写入快照，避免高频同步）
export const sendSpectrum = (data: number[]) => {
  if (!wss) return
  broadcast({ type: 'spectrum', data })
}

// 桌面端以约 10Hz 下发的麦克风基频（大屏实时音高条用），仅广播给大屏。
// 注意与升降调消息 type:'pitch'（semitones）区分，故名为 pitchLive。
export const sendPitch = (freq: number, rms: number) => {
  if (!wss) return
  broadcast({ type: 'pitchLive', data: { freq, rms } })
}

const handleSessionUpdate = (snapshot: LX.Ktv.SessionSnapshot) => {
  broadcast({ type: 'state', data: snapshot.state })
  broadcast({ type: 'queue', data: snapshot.queue })
  broadcast({ type: 'history', data: snapshot.history })
  broadcast({ type: 'lyric', data: snapshot.lyric })
  broadcast({ type: 'vocal', data: { mode: snapshot.vocalMode, guideLevel: snapshot.guideLevel } })
  broadcast({ type: 'pitch', data: { semitones: snapshot.pitch } })
  broadcast({ type: 'mic', data: { volume: snapshot.micVolume, muted: snapshot.micMuted, musicVolume: snapshot.musicVolume } })
  broadcast({ type: 'reverb', data: { preset: snapshot.reverb } })
  broadcast({ type: 'playback', data: { owner: snapshot.playbackOwner, clientId: snapshot.browserClientId, playUrl: snapshot.playUrl } })
  broadcast({ type: 'recording', data: { recording: snapshot.recording } })
  broadcast({ type: 'score', data: snapshot.lastScore })
  sendEvent(KTV_RENDERER_EVENT_NAME.status, snapshot)
}

const handleNotice = (text: string) => {
  broadcast({ type: 'notice', data: { level: 'warn', text } })
}

const routeApi = async(req: http.IncomingMessage, res: http.ServerResponse, url: URL, pathname: string) => {
  const method = req.method ?? 'GET'
  const apiPath = pathname.slice(API_PREFIX.length)
  const ip = req.socket.remoteAddress ?? 'unknown'

  if (apiPath == '/api/health' && method == 'GET') {
    sendJson(res, 200, { ok: true })
    return
  }

  // 只对写操作限流，只读请求（会话/选歌/歌词等）不占用配额；浏览器进度上报属于播放心跳，也不占配额
  const isWrite = method != 'GET' && method != 'HEAD' && apiPath != '/api/progress'
  if (!auth.checkRateLimit(ip, isWrite)) {
    sendJson(res, 429, { ok: false, message: '操作太频繁，请稍后再试' })
    return
  }

  // 仅本机可用的运维接口，不需要家人 token
  if (apiPath == '/api/qr' && method == 'GET') {
    if (!isLocalRequest(req)) {
      sendText(res, 403, 'Forbidden')
      return
    }
    const dataUrl = getStatus().qr
    const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '')
    const buffer = Buffer.from(base64, 'base64')
    res.writeHead(200, {
      'Content-Type': 'image/gif',
      'Content-Length': buffer.length,
      'Cache-Control': 'no-store',
    })
    res.end(buffer)
    return
  }

  if (apiPath == '/api/diagnose' && method == 'GET') {
    if (!isLocalRequest(req)) {
      sendText(res, 403, 'Forbidden')
      return
    }
    sendJson(res, 200, await diagnose(getStatus()))
    return
  }

  if (apiPath == '/api/join' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    // 默认不校验票据：家庭局域网内打开地址即可进入，二维码仅作为邀请入口。
    // 如需恢复门禁，在设置中开启「只允许扫码进入」，此处会重新校验票据。
    if (global.lx.appSetting['ktv.requireInvite'] && !auth.verifyTicket(body?.ticket)) {
      sendJson(res, 401, {
        ok: false,
        code: 'ticket_invalid',
        message: '这台电脑只允许扫码进入，请扫描屏幕上的二维码',
      })
      return
    }
    const rawNickname = typeof body?.nickname == 'string' ? body.nickname : ''
    // 电视大屏端不占用「家人」名单，也不需要填昵称
    const isScreen = body?.screen === true
    const nickname = isScreen
      ? '电视大屏'
      : String(rawNickname).split('').filter(char => char.charCodeAt(0) > 31).join('').trim().slice(0, 20)
    if (!nickname) {
      sendJson(res, 400, { ok: false, message: '请先填写昵称' })
      return
    }
    const token = auth.createToken(nickname)
    if (!isScreen) session.addGuest(nickname)
    sendJson(res, 200, {
      ok: true,
      data: {
        sessionToken: token,
        session: session.getSnapshot(),
      },
    })
    return
  }

  const token = getToken(req, url)
  if (!auth.verifyToken(token)) {
    // 前端会在收到 401 后静默重新进入并重放请求，这里不引导用户手动刷新
    sendJson(res, 401, { ok: false, code: 'token_invalid', message: '登录状态已过期' })
    return
  }

  if (apiPath == '/api/session' && method == 'GET') {
    sendJson(res, 200, { ok: true, data: session.getSnapshot() })
    return
  }

  // 邀请二维码：大屏待机屏保用，必须带 token 才能取
  if (apiPath == '/api/invite' && method == 'GET') {
    const current = getStatus()
    sendJson(res, 200, { ok: true, data: { url: current.url, qr: current.qr } })
    return
  }

  // 首字母 + 字数点歌：浏览「家人搜过/点过的歌」内存索引
  if (apiPath == '/api/songs' && method == 'GET') {
    const initial = (url.searchParams.get('initial') ?? '').trim()
    const chars = Number(url.searchParams.get('chars'))
    const data = songs.query({
      initial: initial && initial.toUpperCase() != 'ALL' ? initial : '',
      charCount: Number.isFinite(chars) && chars > 0 ? chars : 0,
    })
    sendJson(res, 200, { ok: true, data })
    return
  }

  // 热门榜入口：聚合各音源热歌榜首页，带 10 分钟缓存
  if (apiPath == '/api/hot' && method == 'GET') {
    try {
      if (!hotCache || Date.now() - hotCache.at > HOT_CACHE_TTL) {
        const list = await request<LX.Music.MusicInfo[]>('hot', {}, 30000)
        // eslint-disable-next-line require-atomic-updates
        hotCache = { at: Date.now(), list: list ?? [] }
        songs.addSongs(hotCache.list)
      }
      sendJson(res, 200, { ok: true, data: hotCache.list })
    } catch (err: any) {
      sendJson(res, 503, { ok: false, message: err?.message ?? '热门榜获取失败' })
    }
    return
  }

  if (apiPath == '/api/lyric' && method == 'GET') {
    const queueId = url.searchParams.get('queueId')
    const item = session.findQueueItem(queueId)
    if (!item) {
      sendJson(res, 404, { ok: false, message: '没有找到这首歌' })
      return
    }
    const payload = await getLyric(item.musicInfo, item.queueId).catch((err: any) => {
      sendJson(res, 503, { ok: false, message: err?.message ?? '歌词获取失败' })
      return null
    })
    if (!payload) return
    sendJson(res, 200, { ok: true, data: payload })
    return
  }

  if (apiPath == '/api/search' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const keyword = typeof body?.keyword == 'string' ? body.keyword.trim().slice(0, 60) : ''
    if (!keyword) {
      sendJson(res, 400, { ok: false, message: '请输入歌名或歌手' })
      return
    }
    const list = await request<LX.Music.MusicInfo[]>('search', { keyword }, 20000)
      .catch((err: any) => {
        sendJson(res, 503, { ok: false, message: err?.message ?? '搜索失败' })
        return null
      })
    if (!list) return
    songs.addSongs(list)
    sendJson(res, 200, { ok: true, data: list })
    return
  }

  if (apiPath == '/api/queue' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const nickname = auth.getNickname(token) ?? '家人'
    const result = session.addToQueue(body?.musicInfo, nickname, body?.top === true)
    if (result.ok) songs.addSong(body?.musicInfo)
    sendJson(res, result.ok ? 200 : (result.code == 'limit' ? 409 : 400), result)
    return
  }

  // 超出「每人最多点歌数」时，替换掉自己最早点的一首再入队
  if (apiPath == '/api/queue/replace' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const nickname = auth.getNickname(token) ?? '家人'
    const result = session.replaceOldestAndAdd(body?.musicInfo, nickname, body?.top === true)
    if (result.ok) songs.addSong(body?.musicInfo)
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  if (apiPath == '/api/queue/clear' && method == 'POST') {
    const result = session.clearQueue()
    sendJson(res, result.ok ? 200 : 429, result)
    return
  }

  if (apiPath.startsWith('/api/queue/') && method == 'DELETE') {
    const queueId = decodeURIComponent(apiPath.slice('/api/queue/'.length))
    const result = session.removeFromQueue(queueId, token)
    sendJson(res, result.ok ? 200 : 403, result)
    return
  }

  if (apiPath == '/api/queue/reorder' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const result = session.moveToTop(body?.queueId)
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  if (apiPath == '/api/control' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const result = session.control(body?.action, body?.value)
    if (result.ok && session.isBrowserOwner()) {
      // 模式 B：播放/暂停/进度/重唱等指令同步广播给大屏浏览器执行
      const action = body?.action
      if (action == 'play' || action == 'pause' || action == 'seek') {
        broadcast({ type: 'action', data: { action, value: body?.value } })
      } else if (action == 'replay') {
        broadcast({ type: 'action', data: { action: 'replay', value: 0 } })
      }
    }
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  // 模式 B：大屏浏览器上报播放进度/暂停状态/播完
  if (apiPath == '/api/progress' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const result = session.reportBrowserProgress(body || {})
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  // 气氛音效：掌声 / 喝彩 / 嘘声，主机侧独立播放
  if (apiPath == '/api/effect' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const result = session.playEffect(body?.kind)
    sendJson(res, result.ok ? 200 : 429, result)
    return
  }

  // 模式 B：发声方切换（desktop 桌面播放器 / browser 浏览器 <audio>）
  if (apiPath == '/api/playback' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const result = session.setPlaybackOwner(body?.owner, body?.clientId)
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  if (apiPath == '/api/recordings' && method == 'GET') {
    const list = await recordings.list().catch(() => [])
    sendJson(res, 200, { ok: true, data: list })
    return
  }

  if (apiPath.startsWith('/api/recordings/') && apiPath.endsWith('/export') && method == 'POST') {
    const id = decodeURIComponent(apiPath.slice('/api/recordings/'.length, -'/export'.length))
    const result = await recordings.exportOne(id)
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  if (apiPath.startsWith('/api/recordings/') && method == 'DELETE') {
    const id = decodeURIComponent(apiPath.slice('/api/recordings/'.length))
    const result = await recordings.remove(id)
    sendJson(res, result.ok ? 200 : 404, result)
    return
  }

  sendJson(res, 404, { ok: false, message: 'Not Found' })
}

const resolveMusicUrl = async(musicInfo: LX.Music.MusicInfo) => {
  const value = await request<string>('getUrl', { musicInfo }, 15000)
  return typeof value == 'string' ? value : ''
}

// 模式 B：把在线音频经主进程反向代理给浏览器，支持 Range 以便拖动进度
const proxyMusicStream = async(req: http.IncomingMessage, res: http.ServerResponse, musicInfo: LX.Music.MusicInfo) => {
  let target = ''
  try {
    target = await resolveMusicUrl(musicInfo)
  } catch (err: any) {
    sendText(res, 502, err?.message ?? '音频地址获取失败')
    return
  }
  if (!target) {
    sendText(res, 502, '音频地址获取失败')
    return
  }
  const headers: Record<string, string> = {}
  if (typeof req.headers.range == 'string') headers.Range = req.headers.range
  let upstream: Response
  try {
    upstream = await fetch(target, { headers })
  } catch {
    sendText(res, 502, '音频源连接失败')
    return
  }
  if (!upstream.ok && upstream.status != 206) {
    sendText(res, 502, `音频源返回 ${upstream.status}`)
    return
  }
  // 部分音源返回 application/octet-stream 等非音频类型，严格浏览器会拒绝解码，统一兜底为 audio/mpeg
  const upstreamType = upstream.headers.get('content-type') ?? ''
  const contentType = /^(audio|video)\//i.test(upstreamType) ? upstreamType : 'audio/mpeg'
  const head: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }
  const len = upstream.headers.get('content-length')
  if (len) head['Content-Length'] = len
  const contentRange = upstream.headers.get('content-range')
  if (contentRange) head['Content-Range'] = contentRange
  res.writeHead(upstream.status == 206 ? 206 : 200, head)
  if (req.method == 'HEAD' || !upstream.body) {
    res.end()
    return
  }
  const nodeStream = Readable.fromWeb(upstream.body as any)
  req.on('close', () => {
    void upstream.body?.cancel?.().catch(() => {})
  })
  nodeStream.on('error', () => {
    try {
      res.destroy()
    } catch {}
  })
  nodeStream.pipe(res)
}

// 本地录音文件流（支持 Range）
const serveRecording = (req: http.IncomingMessage, res: http.ServerResponse, id: string) => {
  const found = recordings.getFilePath(id)
  if (!found) {
    sendText(res, 404, 'Not Found')
    return
  }
  const stat = fs.statSync(found.file)
  const range = req.headers.range
  const type = 'audio/webm'
  if (typeof range == 'string') {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    let start = match ? Number(match[1] || 0) : 0
    let end = match?.[2] ? Number(match[2]) : stat.size - 1
    if (Number.isNaN(start) || start < 0) start = 0
    if (Number.isNaN(end) || end >= stat.size) end = stat.size - 1
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
      res.end()
      return
    }
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    })
    if (req.method == 'HEAD') {
      res.end()
      return
    }
    fs.createReadStream(found.file, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  })
  if (req.method == 'HEAD') {
    res.end()
    return
  }
  fs.createReadStream(found.file).pipe(res)
}

const handleRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    sendText(res, 400, 'Bad Request')
    return
  }

  if (pathname == '/') {
    res.writeHead(302, { Location: '/ktv/screen' })
    res.end()
    return
  }
  if (pathname == '/favicon.ico') {
    res.writeHead(204)
    res.end()
    return
  }
  if (pathname == '/ktv') {
    res.writeHead(302, { Location: '/ktv/' })
    res.end()
    return
  }
  if (!pathname.startsWith(`${API_PREFIX}/`) && pathname != API_PREFIX) {
    sendText(res, 404, 'Not Found')
    return
  }

  const subPath = pathname.slice(API_PREFIX.length)
  if (subPath.startsWith('/api/')) {
    void routeApi(req, res, url, pathname).catch((err: any) => {
      if (res.headersSent) return
      sendJson(res, 500, { ok: false, message: err?.message ?? 'Server Error' })
    })
    return
  }

  // 电视/投影大屏入口
  if (subPath == '/screen' || subPath == '/screen/') {
    serveStatic(res, '/screen.html')
    return
  }

  // 模式 B：浏览器发声使用的音频反向代理（原曲 / 伴奏），支持 Range
  if ((subPath.startsWith('/audio/') || subPath.startsWith('/accompaniment/')) &&
    (req.method == 'GET' || req.method == 'HEAD')) {
    const token = getToken(req, url)
    if (!auth.verifyToken(token)) {
      sendText(res, 401, 'Unauthorized')
      return
    }
    const queueId = decodeURIComponent(subPath.slice(subPath.indexOf('/', 1) + 1))
    const item = session.findQueueItem(queueId)
    if (!item) {
      sendText(res, 404, 'Not Found')
      return
    }
    void proxyMusicStream(req, res, item.musicInfo).catch(() => {
      if (!res.headersSent) sendText(res, 500, 'Server Error')
    })
    return
  }

  // 录音回放
  if (subPath.startsWith('/recording/') && (req.method == 'GET' || req.method == 'HEAD')) {
    const token = getToken(req, url)
    if (!auth.verifyToken(token)) {
      sendText(res, 401, 'Unauthorized')
      return
    }
    serveRecording(req, res, decodeURIComponent(subPath.slice('/recording/'.length)))
    return
  }

  serveStatic(res, subPath)
}

const handleUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  if (url.pathname != '/ktv/ws') {
    socket.destroy()
    return
  }
  const token = url.searchParams.get('k')
  if (!auth.verifyToken(token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }
  wss?.handleUpgrade(req, socket, head, (client) => {
    wss?.emit('connection', client, req)
  })
}

const handleStartServer = async(port: number, ip: string) => new Promise<void>((resolve, reject) => {
  const server = http.createServer(handleRequest)
  server.on('upgrade', handleUpgrade)
  server.on('error', (error) => {
    reject(error)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
    })
  })
  server.on('listening', () => {
    httpServer = server
    wss = new WebSocketServer({ noServer: true })
    wss.on('connection', (client) => {
      ;(client as any).isAlive = true
      client.on('pong', () => {
        ;(client as any).isAlive = true
      })
      client.on('message', (raw) => {
        const text = Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Buffer.from(raw).toString('utf8')
        let message: any
        try {
          message = JSON.parse(text)
        } catch {
          return
        }
        if (message?.type == 'ping') {
          client.send(JSON.stringify({ type: 'pong', data: Date.now() }))
        }
      })
      client.send(JSON.stringify({ type: 'snapshot', data: session.getSnapshot() }))
    })
    heartbeatTimer = setInterval(() => {
      wss?.clients.forEach((client) => {
        if ((client as any).isAlive == false) {
          client.terminate()
          return
        }
        ;(client as any).isAlive = false
        client.ping()
      })
    }, 30000)
    resolve()
  })
  server.listen(port, ip)
})

const handleStopServer = async() => new Promise<void>((resolve) => {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  if (wss) {
    for (const client of wss.clients) client.close()
    wss.close()
    wss = null
  }
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  if (!httpServer) {
    resolve()
    return
  }
  const server = httpServer
  httpServer = null
  server.close(() => {
    resolve()
  })
})

export const stopServer = async(): Promise<LX.Ktv.Status> => {
  if (!status.status) {
    status = {
      ...status,
      status: false,
      message: '',
      url: '',
      fixedUrl: '',
      screenUrl: '',
      qr: '',
      address: [],
    }
    return { ...status }
  }
  await handleStopServer()
  session.resetSession()
  auth.resetAuth()
  clearLyricCache()
  status = {
    ...status,
    status: false,
    message: '',
    url: '',
    fixedUrl: '',
    screenUrl: '',
    qr: '',
    address: [],
  }
  return { ...status }
}

export const startServer = async(port: string, bindLan: boolean): Promise<LX.Ktv.Status> => {
  const portNum = Number(port)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return {
      ...getStatus(),
      status: false,
      message: '端口号无效，请输入 1-65535 之间的数字',
    }
  }
  if (status.status) await handleStopServer()

  session.resetSession()
  auth.initAuth()
  clearLyricCache()
  session.setHandlers({
    update: handleSessionUpdate,
    notice: handleNotice,
  })

  currentPort = String(portNum)
  currentBindLan = bindLan

  await handleStartServer(portNum, bindLan ? '0.0.0.0' : '127.0.0.1').then(() => {
    status = {
      status: true,
      message: '',
      port: currentPort,
      bindLan: currentBindLan,
      address: getAddress(),
      hostName: os.hostname(),
      url: buildFixedUrl(currentPort),
      fixedUrl: buildFixedUrl(currentPort),
      screenUrl: buildScreenUrl(currentPort),
      qr: '',
      ticketExpireAt: auth.getTicketExpireAt(),
    }
  }).catch((err: any) => {
    status = {
      ...status,
      status: false,
      message: err?.code == 'EADDRINUSE' ? `端口 ${currentPort} 已被占用，请换一个端口` : (err?.message ?? '服务启动失败'),
      address: [],
      url: '',
      qr: '',
    }
  })
  return getStatus()
}
