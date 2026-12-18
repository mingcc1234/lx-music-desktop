import { randomBytes } from 'node:crypto'

const TICKET_TTL = 10 * 60 * 1000
const RATE_LIMIT_WINDOW = 60 * 1000
// 仅对写操作（POST 等）计数，只读请求不占用配额，故可将额度放宽
const RATE_LIMIT_MAX = 120

interface TokenInfo {
  nickname: string
  createdAt: number
}

let sessionId: string
let ticket: string
let ticketExpireAt = 0
const tokens = new Map<string, TokenInfo>()
const requestIps = new Map<string, { count: number, resetAt: number }>()

const randomHex = () => randomBytes(16).toString('hex')
// 扫码票据用最短的 6 位字符，缩短二维码/地址长度
const randomTicket = () => randomBytes(4).toString('base64url')

export const initAuth = () => {
  sessionId = randomHex()
  ticket = randomTicket()
  ticketExpireAt = Date.now() + TICKET_TTL
  tokens.clear()
  requestIps.clear()
  refreshTicket()
}

export const refreshTicket = () => {
  if (Date.now() < ticketExpireAt - 1000) return
  ticket = randomTicket()
  ticketExpireAt = Date.now() + TICKET_TTL
}

export const getSessionId = () => sessionId
export const getTicket = () => {
  refreshTicket()
  return ticket
}
export const getTicketExpireAt = () => ticketExpireAt

/**
 * 校验扫码票据。票据在有效期内可被多台设备使用（同一张二维码面向全家）。
 */
export const verifyTicket = (value: unknown): boolean => {
  return typeof value == 'string' && value.length > 0 && value == ticket && Date.now() < ticketExpireAt
}

// 设备 token 上限：够一大家子用，超限时淘汰最久未刷新的设备
const MAX_TOKENS = 200

/**
 * 用票据换取设备 token，并绑定昵称。
 * 同一昵称复用既有 token：设备刷新页面、重连、重进都不会堆积新 token，
 * 也不会把别家设备挤下线（这样固定网址可以长期直接访问）。
 */
export const createToken = (nickname: string): string => {
  for (const [token, info] of tokens) {
    if (info.nickname == nickname) {
      info.createdAt = Date.now()
      return token
    }
  }
  const token = randomHex()
  tokens.set(token, {
    nickname,
    createdAt: Date.now(),
  })
  if (tokens.size > MAX_TOKENS) {
    let oldestKey: string | null = null
    let oldestAt = Infinity
    for (const [key, info] of tokens) {
      if (info.createdAt < oldestAt) {
        oldestAt = info.createdAt
        oldestKey = key
      }
    }
    if (oldestKey) tokens.delete(oldestKey)
  }
  return token
}

export const getTokenInfo = (token: unknown): TokenInfo | null => {
  if (typeof token != 'string') return null
  return tokens.get(token) ?? null
}

export const verifyToken = (token: unknown): boolean => {
  return getTokenInfo(token) != null
}

export const getNickname = (token: unknown): string | null => {
  return getTokenInfo(token)?.nickname ?? null
}

/**
 * 简单的 IP 限流，防止弱网重试或异常设备刷接口。
 * 只对写操作（isWrite=true）计数：只读的会话/选歌/歌词等请求直接放行，
 * 避免家人正常浏览也会触发限流。
 */
export const checkRateLimit = (ip: string, isWrite = false): boolean => {
  if (!isWrite) return true
  const now = Date.now()
  const info = requestIps.get(ip)
  if (!info || now > info.resetAt) {
    requestIps.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW })
    return true
  }
  if (info.count >= RATE_LIMIT_MAX) return false
  info.count++
  return true
}

export const resetAuth = () => {
  tokens.clear()
  requestIps.clear()
}
