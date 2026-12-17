import { randomBytes } from 'node:crypto'

const TICKET_TTL = 10 * 60 * 1000
const RATE_LIMIT_WINDOW = 60 * 1000
const RATE_LIMIT_MAX = 30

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

export const initAuth = () => {
  sessionId = randomHex()
  ticket = randomHex()
  ticketExpireAt = Date.now() + TICKET_TTL
  tokens.clear()
  requestIps.clear()
  refreshTicket()
}

export const refreshTicket = () => {
  if (Date.now() < ticketExpireAt - 1000) return
  ticket = randomHex()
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

/**
 * 用票据换取设备 token，并绑定昵称
 */
export const createToken = (nickname: string): string => {
  const token = randomHex()
  tokens.set(token, {
    nickname,
    createdAt: Date.now(),
  })
  if (tokens.size > 50) {
    const oldest = tokens.keys().next().value
    if (oldest != null) tokens.delete(oldest)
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
 * 简单的 IP 限流，防止弱网重试或异常设备刷接口
 */
export const checkRateLimit = (ip: string): boolean => {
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
