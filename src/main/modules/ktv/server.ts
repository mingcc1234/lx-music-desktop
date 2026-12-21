import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import type { Socket } from 'node:net'
import { Readable, type Duplex } from 'node:stream'
import { app } from 'electron'
import { WebSocketServer, WebSocket } from 'ws'
import qrcode from 'qrcode-generator'
import { getAddress } from '@common/utils/nodejs'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { sendEvent } from '@main/modules/winMain'
import * as auth from './auth'
import * as session from './session'
import * as certs from './certs'
import { request, resetBridge } from './bridge'
import { diagnose } from './diagnose'
import { clearLyricCache, getLyric } from './lyric'
import * as songs from './songs'
import * as recordings from './recordings'
import * as stems from './stems'
import { resolveStemFile } from './stems'
import { getScreenApkFilePath, getScreenApkInfo, getCurrentScreenApkFileName } from './screenApk'
import { getAcmeProgress } from './acme'
import * as covers from './covers'

const API_PREFIX = '/ktv'
const MAX_BODY_SIZE = 512 * 1024
// 手机录音人声轨上传上限（webm/opus，约 5 分钟 128kbps 仅数 MB，留足余量）
const MAX_RECORDING_UPLOAD_SIZE = 100 * 1024 * 1024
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

// 主端口通过协议嗅探同时兼容 HTTPS 与 HTTP（HTTP 统一 301 跳转 HTTPS）；
// 辅助 HTTP 服务仅用于证书安装引导与本机内部音频资源
let mainServer: net.Server | null = null
let httpsServer: https.Server | null = null
let redirectServer: http.Server | null = null
let httpServer: http.Server | null = null
let wss: WebSocketServer | null = null
let heartbeatTimer: NodeJS.Timeout | null = null
let syncTimer: NodeJS.Timeout | null = null
let certRenewTimer: NodeJS.Timeout | null = null
let certRenewRunning = false
const CERT_RENEW_CHECK_INTERVAL = 6 * 60 * 60 * 1000
let sockets = new Set<Socket>()
let currentPort = '23333'
let currentHttpPort = ''
let currentBindLan = true
let certInfo: certs.KtvCertificateBundle | null = null
// 榜单缓存（按榜单类型），避免频繁请求音源
const BOARD_CACHE_TTL = 10 * 60 * 1000
const BOARD_TYPES: LX.Ktv.BoardType[] = ['hot', 'ktv', 'new', 'rising', 'douyin']
const boardCache = new Map<LX.Ktv.BoardType, { at: number, list: LX.Music.MusicInfo[] }>()
const boardPending = new Map<LX.Ktv.BoardType, Promise<LX.Music.MusicInfo[]>>()
// 拉取榜单并写入缓存；同一类型并发请求合并为一次
const loadBoardData = async(type: LX.Ktv.BoardType): Promise<LX.Music.MusicInfo[]> => {
  const cached = boardCache.get(type)
  if (cached && Date.now() - cached.at <= BOARD_CACHE_TTL) return Promise.resolve(cached.list)
  const pendingTask = boardPending.get(type)
  if (pendingTask) return pendingTask
  const task = request<LX.Music.MusicInfo[]>('board', { type }, 30000).then(list => {
    const data = list ?? []
    boardCache.set(type, { at: Date.now(), list: data })
    return data
  })
  boardPending.set(type, task)
  void task.catch(() => {}).finally(() => {
    if (boardPending.get(type) === task) boardPending.delete(type)
  })
  return task
}
let boardWarmRunning = false
// 后台依次预热全部榜单，手机点开榜单时可直接命中缓存
const warmBoards = async() => {
  if (boardWarmRunning) return
  boardWarmRunning = true
  try {
    for (const type of BOARD_TYPES) {
      try {
        await loadBoardData(type)
      } catch {}
    }
  } finally {
    boardWarmRunning = false
  }
}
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
  certUrl: '',
  certQr: '',
  caFingerprint: '',
  certMode: 'selfsigned',
  certFingerprint: '',
  certSubject: '',
  certIssuer: '',
  certValidTo: 0,
  certNames: '',
  certWarning: '',
  qr: '',
  ticketExpireAt: 0,
  screenApkUrl: '',
  screenApkSize: 0,
  screenApkAt: 0,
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

// 前端静态资源版本：应用版本 + 静态文件大小/修改时间，前端重连时据此判断是否需要刷新页面
const computeAssetVersion = () => {
  const parts: string[] = [app.getVersion()]
  const root = getStaticRoot()
  try {
    for (const name of fs.readdirSync(root).sort()) {
      try {
        const stat = fs.statSync(path.join(root, name))
        if (stat.isFile()) parts.push(`${name}:${stat.size}:${Math.floor(stat.mtimeMs)}`)
      } catch {}
    }
  } catch {}
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16)
}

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

// 读取原始二进制请求体（手机录音人声轨上传）
const readRawBody = async(req: http.IncomingMessage, maxSize: number): Promise<Buffer> => new Promise((resolve, reject) => {
  let size = 0
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > maxSize) {
      reject(new Error('请求内容过大'))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    resolve(Buffer.concat(chunks))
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

// 桌面端本机访问录音回放/伴奏轨的 HTTP 基础地址（走辅助 HTTP 端口，本机免 token）
export const getLocalRecordingBaseUrl = () => (currentHttpPort ? `http://127.0.0.1:${currentHttpPort}/ktv/recording` : '')

const createQr = (text: string) => {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  return qr.createDataURL(6, 8)
}

// 对外地址：可填公网域名/反向代理前缀（如 https://ktv.example.com 或 ktv.example.com:8443），留空则使用局域网 IP；未写协议时默认按 https 处理
const getPublicOrigin = () => {
  const raw = String(global.lx.appSetting['ktv.publicHost'] ?? '').trim().replace(/\/+$/, '')
  if (!raw) return ''
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
}
const buildBaseUrl = (port: string) => getPublicOrigin() || `https://${getLanAddress()}:${port}`

// 对外访问地址统一使用最短路径：/ 点歌、/s 大屏、/c 证书安装页、/m iOS 描述文件、/a Android 证书、/d 大屏 APK 下载
const buildJoinUrl = (port: string, ticket: string) => `${buildBaseUrl(port)}/?t=${ticket}`
// 大屏入口统一走 HTTPS；辅助 HTTP 仅用于手机首次安装证书的引导页与电脑端内部音频资源
const buildScreenUrl = () => `${buildBaseUrl(currentPort)}/s`
// 固定入口：不带票据，收藏后长期可用（没开「只允许扫码进入」时无需扫码、无需重新登录）
const buildFixedUrl = (port: string) => `${buildBaseUrl(port)}/`
// 证书安装引导页走辅助 HTTP，手机尚未信任自签证书也能打开
const buildCertUrl = () => {
  if (!currentHttpPort) return ''
  const host = currentBindLan ? getLanAddress() : '127.0.0.1'
  return `http://${host}:${currentHttpPort}/c`
}

// 证书告警：自定义证书加载/过期提示 + 与当前对外地址不匹配的提示
const getCertWarning = () => {
  const publicHost = String(global.lx.appSetting?.['ktv.publicHost'] ?? '')
  return [certInfo?.warning ?? '', certs.getHostMismatchWarning(publicHost)].filter(Boolean).join('；')
}

export const getStatus = (): LX.Ktv.Status => {
  if (!status.status) return { ...status }
  // 二维码内容保留带票据的地址，开启「只允许扫码进入」时扫码才能通过校验
  const joinUrl = buildJoinUrl(currentPort, auth.getTicket())
  const certUrl = buildCertUrl()
  const apkInfo = getScreenApkInfo(buildBaseUrl(currentPort))
  return {
    ...status,
    port: currentPort,
    bindLan: currentBindLan,
    address: getAddress(),
    hostName: os.hostname(),
    url: buildFixedUrl(currentPort),
    fixedUrl: buildFixedUrl(currentPort),
    screenUrl: buildScreenUrl(),
    certUrl,
    certQr: certUrl ? createQr(certUrl) : '',
    caFingerprint: certInfo?.caFingerprint ?? '',
    certMode: certInfo?.source ?? 'selfsigned',
    certFingerprint: certInfo?.certFingerprint ?? '',
    certSubject: certInfo?.certSubject ?? '',
    certIssuer: certInfo?.certIssuer ?? '',
    certValidTo: certInfo?.certValidTo ?? 0,
    certNames: certInfo?.certNames ?? '',
    certWarning: getCertWarning(),
    qr: createQr(joinUrl),
    ticketExpireAt: auth.getTicketExpireAt(),
    screenApkUrl: apkInfo?.url ?? '',
    screenApkSize: apkInfo?.size ?? 0,
    screenApkAt: apkInfo?.at ?? 0,
  }
}

// 当前对外访问根地址（供大屏 APK 下载地址等拼接使用）
export const getKtvBaseUrl = () => buildBaseUrl(currentPort)

// 手动立即申请/续期 Let's Encrypt 证书（不依赖是否已开启 K歌 服务）
export const applyAcmeCertificateNow = async(): Promise<{ ok: boolean, message: string }> => {
  if (String(global.lx.appSetting?.['ktv.httpsCertMode'] ?? '') != 'acme') {
    return { ok: false, message: '请先选择「自动申请 Let\'s Encrypt 证书」并填好对外域名' }
  }
  const bundle = await certs.ensureCertificates({ forceAcme: true })
  if (status.status) {
    if (httpsServer) {
      try {
        httpsServer.setSecureContext({ key: bundle.key, cert: bundle.cert })
      } catch (err) {
        console.error('KTV certificate hot reload failed:', err)
      }
    }
    // eslint-disable-next-line require-atomic-updates
    certInfo = bundle
  }
  const progress = getAcmeProgress()
  if (progress.status == 'success') {
    return { ok: true, message: progress.message || 'Let\'s Encrypt 证书申请成功' }
  }
  return {
    ok: false,
    message: progress.error || bundle.warning || 'Let\'s Encrypt 证书申请失败',
  }
}

const broadcast = (message: unknown) => {
  if (!wss) return
  const data = JSON.stringify(message)
  for (const client of wss.clients) {
    if (client.readyState == WebSocket.OPEN) client.send(data)
  }
}

// 高频遥测只发给大屏客户端（电视大屏 token 昵称为「电视大屏」），避免手机端白白消耗流量
const broadcastToScreens = (message: unknown) => {
  if (!wss) return
  const data = JSON.stringify(message)
  for (const client of wss.clients) {
    if ((client as any).isScreen && client.readyState == WebSocket.OPEN) client.send(data)
  }
}

// 桌面端以约 10Hz 下发的频谱，仅广播给大屏（不写入快照，避免高频同步）
export const sendSpectrum = (data: number[]) => {
  broadcastToScreens({ type: 'spectrum', data })
}

// 桌面端以约 10Hz 下发的麦克风基频（大屏实时音高条用），仅广播给大屏。
// 注意与升降调消息 type:'pitch'（semitones）区分，故名为 pitchLive。
export const sendPitch = (freq: number, rms: number) => {
  broadcastToScreens({ type: 'pitchLive', data: { freq, rms } })
}

// 录音保存完成通知：手机端正在看录音页时自动刷新列表
export const notifyRecordingsChanged = () => {
  broadcast({ type: 'recordings', data: { at: Date.now() } })
}

// 每人限点设置变化时同步给手机/大屏（0 不限制，1 为一人一首）
export const broadcastMaxPerMember = () => {
  const value = Number(global.lx.appSetting['ktv.maxPerMember'])
  broadcast({ type: 'maxPerMember', data: Number.isFinite(value) && value > 0 ? Math.floor(value) : 0 })
}

// 各字段上次广播内容：只在变化时推送，避免进度心跳导致手机/大屏反复重建列表
let broadcastCache = {
  nowPlaying: '',
  queue: '',
  history: '',
  lyric: '',
  vocal: '',
  pitch: null as number | null,
  mic: '',
  reverb: '',
  playback: '',
  cover: '',
  recording: null as string | null,
  stem: '',
  score: null as LX.Ktv.ScoreResult | null,
}
const resetBroadcastCache = () => {
  broadcastCache = {
    nowPlaying: '',
    queue: '',
    history: '',
    lyric: '',
    vocal: '',
    pitch: null,
    mic: '',
    reverb: '',
    playback: '',
    cover: '',
    recording: null,
    stem: '',
    score: null,
  }
}

const handleSessionUpdate = (snapshot: LX.Ktv.SessionSnapshot) => {
  const nowPlayingJson = JSON.stringify(snapshot.nowPlaying)
  if (nowPlayingJson != broadcastCache.nowPlaying) {
    broadcastCache.nowPlaying = nowPlayingJson
    broadcast({ type: 'nowPlaying', data: snapshot.nowPlaying })
  }
  broadcast({ type: 'state', data: snapshot.state })

  const queueJson = JSON.stringify(snapshot.queue)
  if (queueJson != broadcastCache.queue) {
    broadcastCache.queue = queueJson
    broadcast({ type: 'queue', data: snapshot.queue })
  }
  const historyJson = JSON.stringify(snapshot.history)
  if (historyJson != broadcastCache.history) {
    broadcastCache.history = historyJson
    broadcast({ type: 'history', data: snapshot.history })
  }
  const lyricJson = JSON.stringify(snapshot.lyric)
  if (lyricJson != broadcastCache.lyric) {
    broadcastCache.lyric = lyricJson
    broadcast({ type: 'lyric', data: snapshot.lyric })
  }
  const vocalKey = `${snapshot.vocalMode}|${snapshot.guideLevel}`
  if (vocalKey != broadcastCache.vocal) {
    broadcastCache.vocal = vocalKey
    broadcast({ type: 'vocal', data: { mode: snapshot.vocalMode, guideLevel: snapshot.guideLevel } })
  }
  if (snapshot.pitch !== broadcastCache.pitch) {
    broadcastCache.pitch = snapshot.pitch
    broadcast({ type: 'pitch', data: { semitones: snapshot.pitch } })
  }
  const micKey = `${snapshot.micVolume}|${snapshot.micMuted}|${snapshot.musicVolume}`
  if (micKey != broadcastCache.mic) {
    broadcastCache.mic = micKey
    broadcast({
      type: 'mic',
      data: {
        volume: snapshot.micVolume,
        muted: snapshot.micMuted,
        musicVolume: snapshot.musicVolume,
      },
    })
  }
  if (snapshot.reverb != broadcastCache.reverb) {
    broadcastCache.reverb = snapshot.reverb
    broadcast({ type: 'reverb', data: { preset: snapshot.reverb } })
  }
  const playbackKey = `${snapshot.playbackOwner}|${snapshot.browserClientId}|${snapshot.playUrl}|${snapshot.playVocalUrl}`
  if (playbackKey != broadcastCache.playback) {
    broadcastCache.playback = playbackKey
    broadcast({
      type: 'playback',
      data: {
        owner: snapshot.playbackOwner,
        clientId: snapshot.browserClientId,
        playUrl: snapshot.playUrl,
        vocalUrl: snapshot.playVocalUrl,
      },
    })
  }
  const coverUrl = snapshot.coverUrl ?? ''
  if (coverUrl != broadcastCache.cover) {
    broadcastCache.cover = coverUrl
    broadcast({ type: 'cover', data: coverUrl })
  }
  const recordingKey = JSON.stringify({
    recording: snapshot.recording,
    info: snapshot.recordingInfo ?? null,
  })
  if (recordingKey != broadcastCache.recording) {
    broadcastCache.recording = recordingKey
    broadcast({
      type: 'recording',
      data: { recording: snapshot.recording, info: snapshot.recordingInfo ?? null },
    })
  }
  const stemJson = JSON.stringify({ stem: snapshot.stem, stems: snapshot.stems, stemReady: snapshot.stemReady })
  if (stemJson != broadcastCache.stem) {
    broadcastCache.stem = stemJson
    broadcast({ type: 'stem', data: { stem: snapshot.stem, stems: snapshot.stems, stemReady: snapshot.stemReady } })
  }
  if (snapshot.lastScore !== broadcastCache.score) {
    broadcastCache.score = snapshot.lastScore
    broadcast({ type: 'score', data: snapshot.lastScore })
  }
  // 实时播放进度时钟：会话有变化时立即下发，配合定时心跳让各端持续对齐
  broadcast({ type: 'sync', data: snapshot.sync })
  sendEvent(KTV_RENDERER_EVENT_NAME.status, snapshot)
}

// 高频下发实时进度时钟（电脑端为基准），供大屏和手机对齐本地音频
const broadcastPlaybackSync = () => {
  const sync = session.getPlaybackSync()
  if (!sync.queueId) return
  broadcast({ type: 'sync', data: sync })
}

const handleNotice = (text: string) => {
  broadcast({ type: 'notice', data: { level: 'warn', text } })
}

const routeApi = async(req: http.IncomingMessage, res: http.ServerResponse, url: URL, pathname: string) => {
  const method = req.method ?? 'GET'
  const apiPath = pathname.slice(API_PREFIX.length)
  const ip = req.socket.remoteAddress ?? 'unknown'

  if (apiPath == '/api/health' && method == 'GET') {
    sendJson(res, 200, { ok: true, version: computeAssetVersion() })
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
    // 有家人进入手机点歌页时顺手刷新过期的榜单缓存
    void warmBoards()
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

  // 收藏同步：手机端把收藏列表同步到主机，收藏歌曲同时进入本地缓存索引
  if (apiPath == '/api/favorites' && method == 'GET') {
    sendJson(res, 200, { ok: true, data: songs.getFavorites() })
    return
  }
  if (apiPath == '/api/favorites' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const result = songs.setFavorites(body?.list)
    sendJson(res, result.ok ? 200 : 400, { ok: result.ok, message: result.ok ? 'ok' : '收藏列表无效', data: result })
    return
  }

  // 首字母 + 字数点歌：浏览「点过 / 收藏的歌」本地缓存索引
  if (apiPath == '/api/songs' && method == 'GET') {
    const initial = (url.searchParams.get('initial') ?? '').trim()
    const chars = Number(url.searchParams.get('chars'))
    const data = songs.query({
      initial: initial && initial.toUpperCase() != 'ALL' ? initial : '',
      charCount: Number.isFinite(chars) && chars > 0 ? chars : 0,
    })
    // 仅统计计数时不必逐首检测伴奏缓存
    const includeStems = url.searchParams.get('counts') != '1'
    sendJson(res, 200, {
      ok: true,
      data: {
        ...data,
        stems: includeStems ? stems.checkCachedStems(data.items.map(item => item.musicInfo)) : {},
      },
    })
    return
  }

  // 榜单入口：聚合各音源对应榜单首页，带 10 分钟缓存（/api/hot 兼容旧路径）
  if ((apiPath == '/api/board' || apiPath == '/api/hot') && method == 'GET') {
    const rawType = apiPath == '/api/hot' ? 'hot' : (url.searchParams.get('type') ?? 'hot')
    if (!BOARD_TYPES.includes(rawType as LX.Ktv.BoardType)) {
      sendJson(res, 400, { ok: false, message: '未知的榜单类型' })
      return
    }
    const type = rawType as LX.Ktv.BoardType
    const cached = boardCache.get(type)
    if (cached) {
      // 过期后先返回旧缓存，同时后台刷新，避免手机端等待
      if (Date.now() - cached.at > BOARD_CACHE_TTL) void loadBoardData(type).catch(() => {})
      sendJson(res, 200, {
        ok: true,
        data: { type, list: cached.list, stems: stems.checkCachedStems(cached.list) },
      })
      return
    }
    try {
      const list = await loadBoardData(type)
      sendJson(res, 200, {
        ok: true,
        data: { type, list, stems: stems.checkCachedStems(list) },
      })
    } catch (err: any) {
      sendJson(res, 503, { ok: false, message: err?.message ?? '榜单获取失败' })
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
    const firstVocalAt = await stems.ensureFirstVocalAt(item.musicInfo).catch(() => 0)
    sendJson(res, 200, { ok: true, data: { ...payload, firstVocalAt } })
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
    sendJson(res, 200, {
      ok: true,
      data: { list, stems: stems.checkCachedStems(list) },
    })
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

  // 打乱待唱队列顺序（不影响正在演唱的歌曲）
  if (apiPath == '/api/queue/shuffle' && method == 'POST') {
    const result = session.shuffleQueue()
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  // 一人一首开关：开启时每人最多同时点 1 首（等价于把每人限点设为 1）
  if (apiPath == '/api/queue/one-per-member' && method == 'POST') {
    let body: any
    try {
      body = await readBody(req)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const enabled = body?.enabled === true
    const limit = enabled ? 1 : 0
    global.lx.event_app.update_config({ 'ktv.maxPerMember': limit })
    sendJson(res, 200, {
      ok: true,
      message: enabled ? '已开启一人一首：每人最多同时点 1 首' : '已关闭一人一首',
      data: { maxPerMember: limit },
    })
    return
  }

  // 已唱历史：清空全部 / 删除单条
  if (apiPath == '/api/history/clear' && method == 'POST') {
    const result = session.clearHistory()
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }
  if (apiPath.startsWith('/api/history/') && method == 'DELETE') {
    const historyId = decodeURIComponent(apiPath.slice('/api/history/'.length))
    const result = session.removeHistory(historyId)
    sendJson(res, result.ok ? 200 : 404, result)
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

  // 手机本地录制的麦克风人声轨上传（原始 webm 二进制），与电脑录制的伴奏轨归并为同一首录音
  if (apiPath.startsWith('/api/recordings/') && apiPath.endsWith('/voice') && method == 'POST') {
    const id = decodeURIComponent(apiPath.slice('/api/recordings/'.length, -'/voice'.length))
    if (!recordings.hasMeta(id)) {
      sendJson(res, 404, { ok: false, message: '录音会话已失效' })
      return
    }
    let body: Buffer
    try {
      body = await readRawBody(req, MAX_RECORDING_UPLOAD_SIZE)
    } catch (err: any) {
      sendJson(res, 400, { ok: false, message: err.message })
      return
    }
    const duration = Number(url.searchParams.get('duration'))
    const saved = await recordings.savePart(id, 'voice', body, Number.isFinite(duration) ? duration : undefined)
    if (!saved) {
      sendJson(res, 400, { ok: false, message: '人声轨保存失败' })
      return
    }
    notifyRecordingsChanged()
    sendJson(res, 200, { ok: true })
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

// 本地录音文件流（支持 Range）：默认人声轨，part=accompaniment 时提供伴奏轨；download=true 以附件下载
const serveRecording = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string,
  part: recordings.RecordingPart = 'voice',
  download = false,
) => {
  const found = recordings.getFilePath(id, part)
  if (!found) {
    sendText(res, 404, 'Not Found')
    return
  }
  const stat = fs.statSync(found.file)
  const range = req.headers.range
  const type = 'audio/webm'
  const downloadHeaders: Record<string, string> = {}
  if (download) {
    const fileName = recordings.getDownloadFileName(id, part)
    const fallback = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
    downloadHeaders['Content-Disposition'] = `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
  }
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
      'X-Content-Type-Options': 'nosniff',
      ...downloadHeaders,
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
    'X-Content-Type-Options': 'nosniff',
    ...downloadHeaders,
  })
  if (req.method == 'HEAD') {
    res.end()
    return
  }
  fs.createReadStream(found.file).pipe(res)
}

// 本地分轨文件流（伴奏 / 人声轨，支持 Range）
const serveStem = (req: http.IncomingMessage, res: http.ServerResponse, found: { file: string, size: number }) => {
  const stat = { size: found.size }
  const type = 'audio/wav'
  const baseHeaders: Record<string, string> = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
  }
  const range = req.headers.range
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
      ...baseHeaders,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
    })
    if (req.method == 'HEAD') {
      res.end()
      return
    }
    fs.createReadStream(found.file, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': stat.size,
  })
  if (req.method == 'HEAD') {
    res.end()
    return
  }
  fs.createReadStream(found.file).pipe(res)
}

// 本地已缓存原曲音频文件流（支持 Range）
const serveCachedAudio = (req: http.IncomingMessage, res: http.ServerResponse, found: { file: string, size: number, type: string }) => {
  const baseHeaders: Record<string, string> = {
    'Content-Type': found.type || 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
  }
  const range = req.headers.range
  if (typeof range == 'string') {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    let start = match ? Number(match[1] || 0) : 0
    let end = match?.[2] ? Number(match[2]) : found.size - 1
    if (Number.isNaN(start) || start < 0) start = 0
    if (Number.isNaN(end) || end >= found.size) end = found.size - 1
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${found.size}` })
      res.end()
      return
    }
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${found.size}`,
    })
    if (req.method == 'HEAD') {
      res.end()
      return
    }
    fs.createReadStream(found.file, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': found.size,
  })
  if (req.method == 'HEAD') {
    res.end()
    return
  }
  fs.createReadStream(found.file).pipe(res)
}

// 证书安装引导页（辅助 HTTP 端口，手机未信任自签证书时也能打开）
const serveCertInstallPage = (res: http.ServerResponse) => {
  if (!certInfo) {
    sendText(res, 503, '证书尚未就绪')
    return
  }
  const html = certs.renderCertInstallPage({
    bundle: certInfo,
    joinUrl: buildJoinUrl(currentPort, auth.getTicket()),
    fixedUrl: buildFixedUrl(currentPort),
  })
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(html)
}

// CA 证书下载：Android 用 crt，iOS 用 mobileconfig 描述文件
const serveCertDownload = (req: http.IncomingMessage, res: http.ServerResponse, isMobile: boolean) => {
  if (!certInfo) {
    sendText(res, 503, '证书尚未就绪')
    return
  }
  const body = Buffer.from(isMobile ? certInfo.mobileConfig : certInfo.caCert, 'utf8')
  res.writeHead(200, {
    'Content-Type': isMobile ? 'application/x-apple-aspen-config' : 'application/x-x509-ca-cert',
    'Content-Length': body.length,
    'Content-Disposition': `attachment; filename="${isMobile ? 'lx-music-ktv-ca.mobileconfig' : 'lx-music-ktv-ca.crt'}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (req.method == 'HEAD') {
    res.end()
    return
  }
  res.end(body)
}

// 生成的大屏 APK 安装包下载：只暴露按文件名校验过的安装包
const serveScreenApkDownload = (req: http.IncomingMessage, res: http.ServerResponse, fileName: string) => {
  const filePath = getScreenApkFilePath(fileName)
  let stat: fs.Stats | null = null
  try {
    stat = filePath ? fs.statSync(filePath) : null
  } catch {}
  if (!stat || !stat.isFile()) {
    sendText(res, 404, 'Not Found')
    return
  }
  res.writeHead(200, {
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${fileName}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (req.method == 'HEAD') {
    res.end()
    return
  }
  fs.createReadStream(filePath).pipe(res)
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

  if (pathname == '/favicon.ico') {
    res.writeHead(204)
    res.end()
    return
  }

  // 最短对外入口：/ 手机点歌、/s 大屏、/c 证书安装页、/m iOS 描述文件、/a Android 证书、/d 大屏 APK 下载
  if (pathname == '/') {
    serveStatic(res, '/index.html')
    return
  }
  if (pathname == '/s' || pathname == '/s/') {
    serveStatic(res, '/screen.html')
    return
  }
  if (pathname == '/c' || pathname == '/c/') {
    serveCertInstallPage(res)
    return
  }
  if ((req.method == 'GET' || req.method == 'HEAD')) {
    if (pathname == '/m' || pathname == '/m/') {
      serveCertDownload(req, res, true)
      return
    }
    if (pathname == '/a' || pathname == '/a/') {
      serveCertDownload(req, res, false)
      return
    }
    if (pathname == '/d' || pathname == '/d/') {
      const fileName = getCurrentScreenApkFileName()
      if (!fileName) {
        sendText(res, 404, 'Not Found')
        return
      }
      serveScreenApkDownload(req, res, fileName)
      return
    }
  }

  // 兼容旧地址：统一跳转到最短入口
  if (pathname == API_PREFIX || pathname == `${API_PREFIX}/`) {
    res.writeHead(302, { Location: `/${url.search}` })
    res.end()
    return
  }
  if (pathname == `${API_PREFIX}/screen` || pathname == `${API_PREFIX}/screen/`) {
    res.writeHead(302, { Location: `/s${url.search}` })
    res.end()
    return
  }
  if (pathname == `${API_PREFIX}/cert` || pathname == `${API_PREFIX}/cert/`) {
    res.writeHead(302, { Location: `/c${url.search}` })
    res.end()
    return
  }
  if (!pathname.startsWith(`${API_PREFIX}/`)) {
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

  // 兼容旧的证书下载地址
  if ((subPath == '/ca.crt' || subPath == '/ca.mobileconfig') && (req.method == 'GET' || req.method == 'HEAD')) {
    serveCertDownload(req, res, subPath == '/ca.mobileconfig')
    return
  }

  // 兼容旧的大屏 APK 下载地址
  if (subPath.startsWith('/apk/') && (req.method == 'GET' || req.method == 'HEAD')) {
    serveScreenApkDownload(req, res, subPath.slice('/apk/'.length))
    return
  }

  // 本地缓存的歌曲封面图片
  if (subPath.startsWith('/cover/') && (req.method == 'GET' || req.method == 'HEAD')) {
    const key = subPath.slice('/cover/'.length)
    const found = covers.resolveCoverFile(key)
    if (!found) {
      sendText(res, 404, 'Not Found')
      return
    }
    let size = 0
    try {
      size = fs.statSync(found.file).size
    } catch {
      sendText(res, 404, 'Not Found')
      return
    }
    res.writeHead(200, {
      'Content-Type': found.type,
      'Content-Length': size,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    })
    if (req.method == 'HEAD') {
      res.end()
      return
    }
    fs.createReadStream(found.file).pipe(res)
    return
  }

  // 模式 B：浏览器发声使用的音频反向代理（原曲 / 伴奏 / 导唱人声轨），支持 Range
  if ((subPath.startsWith('/audio/') || subPath.startsWith('/accompaniment/') || subPath.startsWith('/vocal/')) &&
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
    // 伴奏地址优先返回已缓存的分轨伴奏，未缓存时回退原曲
    if (subPath.startsWith('/accompaniment/')) {
      const instrumental = stems.resolveStemFileByMusicInfo(item.musicInfo, 'instrumental')
      if (instrumental) {
        serveStem(req, res, instrumental)
        return
      }
    }
    // 导唱人声轨：仅返回已缓存的分轨人声，缺失时由大屏静默忽略
    if (subPath.startsWith('/vocal/')) {
      const vocal = stems.resolveStemFileByMusicInfo(item.musicInfo, 'vocal')
      if (!vocal) {
        sendText(res, 404, 'Not Found')
        return
      }
      serveStem(req, res, vocal)
      return
    }
    // 优先使用本地缓存的原曲音频，避免重复走在线源
    const cachedAudio = stems.resolveAudioFileByMusicInfo(item.musicInfo)
    if (cachedAudio) {
      serveCachedAudio(req, res, cachedAudio)
      return
    }
    void proxyMusicStream(req, res, item.musicInfo).catch(() => {
      if (!res.headersSent) sendText(res, 500, 'Server Error')
    })
    return
  }

  // 已缓存原曲音频回放（桌面端分轨/播放、浏览器发声共用）
  if (subPath.startsWith('/cache-audio/') && (req.method == 'GET' || req.method == 'HEAD')) {
    if (!isLocalRequest(req)) {
      const token = getToken(req, url)
      if (!auth.verifyToken(token)) {
        sendText(res, 401, 'Unauthorized')
        return
      }
    }
    const key = subPath.slice('/cache-audio/'.length)
    const found = stems.resolveAudioFile(key)
    if (!found) {
      sendText(res, 404, 'Not Found')
      return
    }
    serveCachedAudio(req, res, found)
    return
  }

  // 分轨伴奏/人声轨回放（桌面播放器本机访问，也支持带 token 的浏览器访问）
  if (subPath.startsWith('/stem/') && (req.method == 'GET' || req.method == 'HEAD')) {
    if (!isLocalRequest(req)) {
      const token = getToken(req, url)
      if (!auth.verifyToken(token)) {
        sendText(res, 401, 'Unauthorized')
        return
      }
    }
    const rest = subPath.slice('/stem/'.length)
    const slashIndex = rest.indexOf('/')
    const key = slashIndex > 0 ? rest.slice(0, slashIndex) : ''
    const fileName = slashIndex > 0 ? rest.slice(slashIndex + 1) : ''
    const found = resolveStemFile(key, fileName)
    if (!found) {
      sendText(res, 404, 'Not Found')
      return
    }
    serveStem(req, res, found)
    return
  }

  // 录音回放/下载：/recording/:id 为人声轨，/recording/:id/accompaniment 为伴奏轨；本机桌面端可直接访问
  if (subPath.startsWith('/recording/') && (req.method == 'GET' || req.method == 'HEAD')) {
    if (!isLocalRequest(req)) {
      const token = getToken(req, url)
      if (!auth.verifyToken(token)) {
        sendText(res, 401, 'Unauthorized')
        return
      }
    }
    const download = url.searchParams.get('download') == '1'
    const rest = subPath.slice('/recording/'.length)
    if (rest.endsWith('/accompaniment')) {
      serveRecording(req, res, decodeURIComponent(rest.slice(0, -'/accompaniment'.length)), 'accompaniment', download)
    } else {
      serveRecording(req, res, decodeURIComponent(rest), 'voice', download)
    }
    return
  }

  serveStatic(res, subPath)
}

const getRequestPathname = (req: http.IncomingMessage) => {
  try {
    return decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
  } catch {
    return ''
  }
}

const isCertInstallPath = (pathname: string) => {
  return pathname == '/c' || pathname == '/c/' || pathname == '/m' || pathname == '/a' ||
    pathname == '/ktv/cert' || pathname == '/ktv/cert/' || pathname == '/ktv/ca.crt' || pathname == '/ktv/ca.mobileconfig'
}

// HTTP 跳转目标：优先对外域名；辅助 HTTP 端口上的请求需要把端口替换为 HTTPS 主端口
const buildHttpsRedirectUrl = (req: http.IncomingMessage, fromHttpPort: boolean) => {
  const publicOrigin = getPublicOrigin()
  const pathWithQuery = req.url ?? '/'
  if (publicOrigin) return `${publicOrigin}${pathWithQuery}`
  const rawHost = typeof req.headers.host == 'string' ? req.headers.host.trim() : ''
  if (!rawHost) return `https://${getLanAddress()}:${currentPort}${pathWithQuery}`
  if (fromHttpPort) {
    const match = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(rawHost)
    if (match) return `https://${match[1]}:${currentPort}${pathWithQuery}`
  }
  return `https://${rawHost}${pathWithQuery}`
}

const sendHttpsRedirect = (req: http.IncomingMessage, res: http.ServerResponse, fromHttpPort: boolean) => {
  const target = buildHttpsRedirectUrl(req, fromHttpPort)
  const body = `Redirecting to ${target}`
  res.writeHead(301, {
    Location: target,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(req.method == 'HEAD' ? undefined : body)
}

// 主端口收到的明文 HTTP 请求：统一跳转 HTTPS
const handleMainHttpRedirect = (req: http.IncomingMessage, res: http.ServerResponse) => {
  sendHttpsRedirect(req, res, false)
}

// 辅助 HTTP 端口：本机内部资源（分轨/缓存音频等）与证书安装引导页保留 HTTP，其余浏览器请求跳转 HTTPS
const handleFallbackHttpRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
  if (isLocalRequest(req) || isCertInstallPath(getRequestPathname(req))) {
    handleRequest(req, res)
    return
  }
  sendHttpsRedirect(req, res, true)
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
  const nickname = auth.getNickname(token) ?? ''
  wss?.handleUpgrade(req, socket, head, (client) => {
    ;(client as any).isScreen = nickname == '电视大屏'
    ;(client as any).nickname = nickname
    wss?.emit('connection', client, req)
  })
}

const trackConnection = (socket: Socket) => {
  sockets.add(socket)
  socket.once('close', () => {
    sockets.delete(socket)
  })
}

const listenServer = async(server: net.Server, port: number, ip: string): Promise<number> => new Promise((resolve, reject) => {
  const cleanup = () => {
    server.removeListener('listening', onListening)
    server.removeListener('error', onError)
  }
  const onListening = () => {
    cleanup()
    const address = server.address()
    resolve(typeof address == 'object' && address ? address.port : port)
  }
  const onError = (error: Error) => {
    cleanup()
    reject(error)
  }
  server.once('listening', onListening)
  server.once('error', onError)
  server.listen(port, ip)
})

const closeServer = async(server: net.Server): Promise<void> => new Promise((resolve) => {
  try {
    server.close(() => {
      resolve()
    })
  } catch {
    resolve()
  }
})

const setupRealtime = () => {
  wss = new WebSocketServer({ noServer: true })
  wss.on('connection', (client) => {
    ;(client as any).isAlive = true
    client.on('pong', () => {
      ;(client as any).isAlive = true
    })
    client.on('message', (raw, isBinary) => {
      if (isBinary) return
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
  if (syncTimer) clearInterval(syncTimer)
  syncTimer = setInterval(broadcastPlaybackSync, 200)
}

// 辅助 HTTP 服务：仅证书安装引导页与本机内部音频资源；优先紧跟主端口，冲突则顺延或由系统分配
const startHttpFallbackServer = async(preferredPort: number, ip: string): Promise<{ server: http.Server, port: number }> => {
  const candidates: number[] = []
  for (let offset = 1; offset <= 10; offset++) {
    const candidate = preferredPort + offset
    if (candidate <= 65535) candidates.push(candidate)
  }
  candidates.push(0)
  let lastError: any
  for (const candidate of candidates) {
    const server = http.createServer(handleFallbackHttpRequest)
    server.on('connection', trackConnection)
    try {
      const actualPort = await listenServer(server, candidate, ip)
      server.on('error', (error) => {
        console.error('KTV HTTP server error:', error)
      })
      return { server, port: actualPort }
    } catch (err: any) {
      lastError = err
      try {
        server.close()
      } catch {}
      if (err?.code != 'EADDRINUSE' && err?.code != 'EACCES') break
    }
  }
  throw lastError ?? new Error('辅助 HTTP 服务启动失败')
}

const handleStartServer = async(port: number, ip: string) => {
  const bundle = await certs.ensureCertificates()
  certInfo = bundle

  const secureServer = https.createServer({ key: bundle.key, cert: bundle.cert }, handleRequest)
  secureServer.on('upgrade', handleUpgrade)
  secureServer.on('connection', trackConnection)
  secureServer.on('error', (error) => {
    console.error('KTV HTTPS server error:', error)
  })
  httpsServer = secureServer

  const redirect = http.createServer(handleMainHttpRedirect)
  redirect.on('connection', trackConnection)
  redirect.on('error', (error) => {
    console.error('KTV HTTP redirect server error:', error)
  })
  redirectServer = redirect

  // 同一主端口嗅探首个字节：TLS 握手走 HTTPS，明文 HTTP 统一 301 跳转到 HTTPS
  const listener = net.createServer({ pauseOnConnect: true }, (socket) => {
    trackConnection(socket)
    socket.on('error', () => {
      try {
        socket.destroy()
      } catch {}
    })
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, 15000)
    socket.once('close', () => {
      clearTimeout(timer)
    })
    socket.once('readable', () => {
      clearTimeout(timer)
      const chunk = socket.read(1)
      if (!chunk) {
        socket.destroy()
        return
      }
      socket.unshift(chunk)
      try {
        if (chunk[0] === 0x16) secureServer.emit('connection', socket)
        else redirect.emit('connection', socket)
      } catch (err) {
        console.error('KTV protocol detect failed:', err)
        socket.destroy()
      }
    })
  })
  listener.on('error', (error) => {
    console.error('KTV listener error:', error)
  })
  try {
    await listenServer(listener, port, ip)
  } catch (err) {
    httpsServer = null
    redirectServer = null
    certInfo = null
    try {
      listener.close()
    } catch {}
    await closeServer(secureServer)
    throw err
  }
  mainServer = listener

  let fallback: { server: http.Server, port: number }
  try {
    fallback = await startHttpFallbackServer(port, ip)
  } catch (err) {
    httpsServer = null
    redirectServer = null
    certInfo = null
    const main = mainServer
    mainServer = null
    if (main) await closeServer(main)
    await closeServer(secureServer)
    throw err
  }
  httpServer = fallback.server
  currentHttpPort = String(fallback.port)
  setupRealtime()
  startCertRenewTimer()
}

// Let's Encrypt 证书自动续期检查：证书有更新时热更新 HTTPS 服务上下文，无需重启 K歌服务
const reloadAcmeCertificate = async() => {
  if (certRenewRunning || !status.status || !httpsServer) return
  if (String(global.lx.appSetting?.['ktv.httpsCertMode'] ?? '') != 'acme') return
  certRenewRunning = true
  try {
    const previousFingerprint = certInfo?.certFingerprint ?? ''
    const bundle = await certs.ensureCertificates()
    const server = httpsServer
    if (!server) return
    if (bundle.certFingerprint != previousFingerprint) {
      server.setSecureContext({ key: bundle.key, cert: bundle.cert })
    }
    // eslint-disable-next-line require-atomic-updates
    certInfo = bundle
  } catch (err) {
    console.error('KTV certificate renewal failed:', err)
  } finally {
    // eslint-disable-next-line require-atomic-updates
    certRenewRunning = false
  }
}

const startCertRenewTimer = () => {
  if (certRenewTimer) clearInterval(certRenewTimer)
  certRenewTimer = setInterval(() => {
    void reloadAcmeCertificate()
  }, CERT_RENEW_CHECK_INTERVAL)
  certRenewTimer.unref?.()
}

const handleStopServer = async() => {
  if (certRenewTimer) {
    clearInterval(certRenewTimer)
    certRenewTimer = null
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  if (syncTimer) {
    clearInterval(syncTimer)
    syncTimer = null
  }
  if (wss) {
    for (const client of wss.clients) client.close()
    wss.close()
    wss = null
  }
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  const servers: net.Server[] = []
  if (mainServer) {
    servers.push(mainServer)
    mainServer = null
  }
  if (httpsServer) {
    servers.push(httpsServer)
    httpsServer = null
  }
  if (redirectServer) {
    servers.push(redirectServer)
    redirectServer = null
  }
  if (httpServer) {
    servers.push(httpServer)
    httpServer = null
  }
  currentHttpPort = ''
  certInfo = null
  await Promise.all(servers.map(async(server) => {
    await closeServer(server)
  }))
}

export const stopServer = async(): Promise<LX.Ktv.Status> => {
  if (!status.status) {
    status = {
      ...status,
      status: false,
      message: '',
      url: '',
      fixedUrl: '',
      screenUrl: '',
      certUrl: '',
      certQr: '',
      caFingerprint: '',
      certMode: 'selfsigned',
      certFingerprint: '',
      certSubject: '',
      certIssuer: '',
      certValidTo: 0,
      certNames: '',
      certWarning: '',
      qr: '',
      address: [],
      screenApkUrl: '',
      screenApkSize: 0,
      screenApkAt: 0,
    }
    return { ...status }
  }
  await handleStopServer()
  session.flushPersist()
  songs.flush()
  stems.reset()
  session.resetSession()
  resetBridge()
  auth.resetAuth()
  clearLyricCache()
  resetBroadcastCache()
  status = {
    ...status,
    status: false,
    message: '',
    url: '',
    fixedUrl: '',
    screenUrl: '',
    certUrl: '',
    certQr: '',
    caFingerprint: '',
    certMode: 'selfsigned',
    certFingerprint: '',
    certSubject: '',
    certIssuer: '',
    certValidTo: 0,
    certNames: '',
    certWarning: '',
    qr: '',
    address: [],
    screenApkUrl: '',
    screenApkSize: 0,
    screenApkAt: 0,
  }
  return { ...status }
}

export const startServer = async(port: string, bindLan: boolean): Promise<LX.Ktv.Status> => {
  const portNum = Number(port)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    // 端口输入非法时保留正在运行的服务，只返回提示，避免误停当前服务
    return {
      ...getStatus(),
      message: '端口号无效，请输入 1-65535 之间的数字',
    }
  }
  if (status.status) await handleStopServer()
  resetBridge()
  stems.reset()

  // 恢复上次保存的已点队列、历史与 KTV 配置项，下次启动保持一致
  session.restoreSession()
  auth.initAuth()
  clearLyricCache()
  resetBroadcastCache()
  session.setHandlers({
    update: handleSessionUpdate,
    notice: handleNotice,
    effect: (kind, clientId) => {
      broadcastToScreens({ type: 'effect', data: { kind, clientId: clientId || '' } })
    },
  })

  currentPort = String(portNum)
  currentBindLan = bindLan

  await handleStartServer(portNum, bindLan ? '0.0.0.0' : '127.0.0.1').then(() => {
    // 桌面端渲染进程通过本机 HTTP 读取分轨与缓存音频，避免 Electron 校验证书的问题
    stems.setServerPort(currentHttpPort)
    status = {
      status: true,
      message: '',
      port: currentPort,
      bindLan: currentBindLan,
      address: getAddress(),
      hostName: os.hostname(),
      url: buildFixedUrl(currentPort),
      fixedUrl: buildFixedUrl(currentPort),
      screenUrl: buildScreenUrl(),
      certUrl: '',
      certQr: '',
      caFingerprint: certInfo?.caFingerprint ?? '',
      certMode: certInfo?.source ?? 'selfsigned',
      certFingerprint: certInfo?.certFingerprint ?? '',
      certSubject: certInfo?.certSubject ?? '',
      certIssuer: certInfo?.certIssuer ?? '',
      certValidTo: certInfo?.certValidTo ?? 0,
      certNames: certInfo?.certNames ?? '',
      certWarning: certInfo?.warning ?? '',
      qr: '',
      ticketExpireAt: auth.getTicketExpireAt(),
      screenApkUrl: '',
      screenApkSize: 0,
      screenApkAt: 0,
    }
    // 服务启动后在后台预热榜单，避免首次点开榜单等待聚合
    void warmBoards()
  }).catch((err: any) => {
    currentHttpPort = ''
    certInfo = null
    status = {
      ...status,
      status: false,
      message: err?.code == 'EADDRINUSE' ? `端口 ${currentPort} 已被占用，请换一个端口` : (err?.message ?? '服务启动失败'),
      address: [],
      url: '',
      fixedUrl: '',
      screenUrl: '',
      certUrl: '',
      certQr: '',
      caFingerprint: '',
      certMode: 'selfsigned',
      certFingerprint: '',
      certSubject: '',
      certIssuer: '',
      certValidTo: 0,
      certNames: '',
      certWarning: '',
      qr: '',
      screenApkUrl: '',
      screenApkSize: 0,
      screenApkAt: 0,
    }
  })
  return getStatus()
}
