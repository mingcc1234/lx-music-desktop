import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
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
let status: LX.Ktv.Status = {
  status: false,
  message: '',
  port: '23333',
  bindLan: true,
  address: [],
  hostName: os.hostname(),
  url: '',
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

const buildJoinUrl = (port: string, ticket: string) => `http://${getLanAddress()}:${port}/ktv/?t=${ticket}`
const buildScreenUrl = (port: string, ticket: string) => `http://${getLanAddress()}:${port}/ktv/screen?t=${ticket}`

export const getStatus = (): LX.Ktv.Status => {
  if (!status.status) return { ...status }
  const url = buildJoinUrl(currentPort, auth.getTicket())
  return {
    ...status,
    port: currentPort,
    bindLan: currentBindLan,
    address: getAddress(),
    hostName: os.hostname(),
    url,
    screenUrl: buildScreenUrl(currentPort, auth.getTicket()),
    qr: createQr(url),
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

const handleSessionUpdate = (snapshot: LX.Ktv.SessionSnapshot) => {
  broadcast({ type: 'state', data: snapshot.state })
  broadcast({ type: 'queue', data: snapshot.queue })
  broadcast({ type: 'history', data: snapshot.history })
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

  if (!auth.checkRateLimit(ip)) {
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
    sendJson(res, 401, { ok: false, code: 'token_invalid', message: '登录已失效，请刷新页面重新进入' })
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
    sendJson(res, result.ok ? 200 : 400, result)
    return
  }

  sendJson(res, 404, { ok: false, message: 'Not Found' })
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
      url: buildJoinUrl(currentPort, auth.getTicket()),
      screenUrl: buildScreenUrl(currentPort, auth.getTicket()),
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
