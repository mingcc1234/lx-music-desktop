import { appSetting } from '@renderer/store/setting'
import { requestMsg } from '@renderer/utils/message'
import { getMusicUrl as getStoreMusicUrl } from '@renderer/utils/ipc'
import { toOldMusicInfo } from '@renderer/utils'
import musicSdk from '@renderer/utils/musicSdk'
import {
  ensureApiLoaded,
  getEnabledApiIds,
  getSourceQualityList,
  isUserApiId,
} from './sourceRegistry'

const TRY_QUALITYS_LIST = ['flac24bit', 'flac', '320k', '128k'] as const
const SOURCE_REQUEST_TIMEOUT = 8_000
const MAX_FAILURES = 3
const CIRCUIT_OPEN_BASE = 60_000
const CIRCUIT_OPEN_MAX = 5 * 60_000
const PREF_KEY = 'lx_music_source_preference_v1'
const MAX_PREF_COUNT = 1000

interface SourcePreference {
  apiId: string
  updatedAt: number
}

interface HealthState {
  failures: number
  openUntil: number
}

interface LastSuccess {
  apiId: string
  platform: LX.OnlineSource
}

const healthMap = new Map<string, HealthState>()
const excludedBySong = new Map<string, Set<string>>()
const lastSuccessBySong = new Map<string, LastSuccess>()
let preferenceCache: Record<string, SourcePreference> | null = null

const healthKey = (apiId: string, platform: string) => `${apiId}|${platform}`

const isAbortOrBusyError = (err: any): boolean => {
  const message = err?.message ?? ''
  return message == requestMsg.tooManyRequests || message == requestMsg.cancelRequest || message == 'Cancel request'
}

export const isCircuitOpen = (apiId: string, platform: string): boolean => {
  const health = healthMap.get(healthKey(apiId, platform))
  return !!health && health.openUntil > Date.now()
}

export const markSourceFailure = (apiId: string, platform: string) => {
  const key = healthKey(apiId, platform)
  const health = healthMap.get(key) ?? { failures: 0, openUntil: 0 }
  health.failures++
  if (health.failures >= MAX_FAILURES) {
    const power = Math.min(health.failures - MAX_FAILURES, 4)
    const duration = Math.min(CIRCUIT_OPEN_BASE * (2 ** power), CIRCUIT_OPEN_MAX)
    health.openUntil = Date.now() + duration
  }
  healthMap.set(key, health)
}

export const markSourceSuccess = (apiId: string, platform: string) => {
  healthMap.delete(healthKey(apiId, platform))
}

const loadPreferences = (): Record<string, SourcePreference> => {
  if (preferenceCache) return preferenceCache
  const prefs: Record<string, SourcePreference> = {}
  try {
    const raw = window.localStorage.getItem(PREF_KEY)
    if (raw) {
      const data = JSON.parse(raw)
      if (data && typeof data == 'object') {
        Object.assign(prefs, data)
      }
    }
  } catch {}
  preferenceCache = prefs
  return prefs
}

const savePreferences = () => {
  if (!preferenceCache) return
  try {
    const entries = Object.entries(preferenceCache)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_PREF_COUNT)
    preferenceCache = Object.fromEntries(entries)
    window.localStorage.setItem(PREF_KEY, JSON.stringify(preferenceCache))
  } catch {}
}

const recordSuccess = (songId: string, apiId: string, platform: LX.OnlineSource) => {
  if (!songId) return
  lastSuccessBySong.set(songId, { apiId, platform })
  excludedBySong.delete(songId)
  const prefs = loadPreferences()
  prefs[songId] = { apiId, updatedAt: Date.now() }
  savePreferences()
  markSourceSuccess(apiId, platform)
}

export const getPreferredApiId = (songId: string): string | null => {
  const prefs = loadPreferences()
  const pref = prefs[songId]
  if (!pref) return null
  if (!getEnabledApiIds().includes(pref.apiId)) return null
  return pref.apiId
}

export const setPreferredApiId = (songId: string, apiId: string) => {
  const prefs = loadPreferences()
  prefs[songId] = { apiId, updatedAt: Date.now() }
  savePreferences()
}

export const getExcludedApiIds = (songId: string): string[] => {
  return [...(excludedBySong.get(songId) ?? [])]
}

export const clearSongExcludedApis = (songId: string) => {
  excludedBySong.delete(songId)
}

export const markSongApiFailed = (songId: string, apiId: string) => {
  let set = excludedBySong.get(songId)
  if (!set) {
    set = new Set()
    excludedBySong.set(songId, set)
  }
  set.add(apiId)
}

export const markSongPlaybackFailed = (songId: string) => {
  const last = lastSuccessBySong.get(songId)
  const defaultApiId = appSetting['common.apiSource']
  const apiId = last?.apiId ?? getPreferredApiId(songId) ?? (isUserApiId(defaultApiId) ? defaultApiId : null)
  if (!apiId) return
  markSongApiFailed(songId, apiId)
  if (last?.platform) markSourceFailure(apiId, last.platform)
  const prefs = loadPreferences()
  if (prefs[songId]?.apiId === apiId) {
    Reflect.deleteProperty(prefs, songId)
    savePreferences()
  }
}

export const getPlayQualityForApi = (
  highQuality: LX.Quality,
  musicInfo: LX.Music.MusicInfoOnline,
  apiId?: string | null,
): LX.Quality => {
  let type: LX.Quality = '128k'
  const qualitys = getSourceQualityList(apiId)
  const list = qualitys[musicInfo.source]
  if (TRY_QUALITYS_LIST.includes(highQuality as typeof TRY_QUALITYS_LIST[number])) {
    const start = TRY_QUALITYS_LIST.indexOf(highQuality as typeof TRY_QUALITYS_LIST[number])
    const target = TRY_QUALITYS_LIST.slice(start).find(q => musicInfo.meta._qualitys[q] && list?.includes(q))
    if (target) type = target
  } else if (list?.includes('128k')) {
    type = '128k'
  }
  return type
}

export const resolveSupportedQuality = async(
  apiId: string,
  musicInfo: LX.Music.MusicInfoOnline,
  targetQuality: LX.Quality,
): Promise<LX.Quality | null> => {
  if (isUserApiId(apiId)) await ensureApiLoaded(apiId)
  const qualitys = getSourceQualityList(apiId)
  const list = qualitys[musicInfo.source]
  if (!list?.length) return null
  const start = TRY_QUALITYS_LIST.indexOf(targetQuality as typeof TRY_QUALITYS_LIST[number])
  if (start < 0) return null
  for (const quality of TRY_QUALITYS_LIST.slice(start)) {
    if (musicInfo.meta._qualitys[quality] && list.includes(quality)) return quality
  }
  return null
}

export const getCandidateApiIds = ({
  platform,
  excludeApiId,
  songId,
  ignoreCircuit = false,
}: {
  platform: LX.OnlineSource
  excludeApiId?: string | null
  songId: string
  ignoreCircuit?: boolean
}): string[] => {
  const excludedSong = excludedBySong.get(songId)
  const all = getEnabledApiIds().filter(apiId => {
    if (apiId === excludeApiId) return false
    if (excludedSong?.has(apiId)) return false
    if (!ignoreCircuit && isCircuitOpen(apiId, platform)) return false
    return true
  })
  const ordered: string[] = []
  const push = (apiId?: string | null) => {
    if (!apiId || ordered.includes(apiId) || !all.includes(apiId)) return
    ordered.push(apiId)
  }
  push(getPreferredApiId(songId))
  push(appSetting['common.apiSource'])
  for (const apiId of all) push(apiId)
  return ordered
}

export interface FetchMusicUrlResult {
  url: string
  quality: LX.Quality
  apiId: string
  isFromCache: boolean
}

export const fetchMusicUrlWithApi = async({
  musicInfo,
  quality,
  apiId,
  isRefresh = false,
  checkCache = true,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  apiId: string
  isRefresh?: boolean
  checkCache?: boolean
}): Promise<FetchMusicUrlResult> => {
  const songId = musicInfo.id
  const platform = musicInfo.source
  if (isUserApiId(apiId)) await ensureApiLoaded(apiId)
  const targetQuality = quality ?? getPlayQualityForApi(appSetting['player.playQuality'], musicInfo, apiId)
  const resolvedQuality = await resolveSupportedQuality(apiId, musicInfo, targetQuality)
  if (!resolvedQuality) throw new Error('source not support this quality')
  if (!isRefresh && checkCache) {
    const cachedUrl = await getStoreMusicUrl(musicInfo, resolvedQuality)
    if (cachedUrl) {
      recordSuccess(songId, apiId, platform)
      return { url: cachedUrl, quality: resolvedQuality, apiId, isFromCache: true }
    }
  }
  const sdk = (musicSdk as any)[platform]
  if (!sdk?.getMusicUrl) throw new Error('Api is not found')
  let reqResult: any
  try {
    reqResult = sdk.getMusicUrl(toOldMusicInfo(musicInfo), resolvedQuality, apiId)
  } catch (err) {
    markSourceFailure(apiId, platform)
    throw err
  }
  const requestPromise = reqResult?.promise ?? reqResult
  if (!requestPromise || typeof requestPromise.then != 'function') {
    markSourceFailure(apiId, platform)
    throw new Error('Api is not found')
  }
  let timer: NodeJS.Timeout | null = null
  try {
    const result = await Promise.race([
      requestPromise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            reqResult?.canceleFn?.()
          } catch {}
          reject(new Error('source request timeout'))
        }, SOURCE_REQUEST_TIMEOUT)
      }),
    ]) as { url: string, type?: LX.Quality }
    if (!result?.url) throw new Error('empty url')
    const actualQuality = result.type ?? resolvedQuality
    recordSuccess(songId, apiId, platform)
    return { url: result.url, quality: actualQuality, apiId, isFromCache: false }
  } catch (err) {
    if (!isAbortOrBusyError(err)) markSourceFailure(apiId, platform)
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const getMusicUrlWithFallback = async({
  musicInfo,
  quality,
  apiIds,
  isRefresh = false,
  excludeApiIds = [],
  onAttempt,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  apiIds?: string[]
  isRefresh?: boolean
  excludeApiIds?: string[]
  onAttempt?: (apiId: string) => void
}): Promise<FetchMusicUrlResult> => {
  const songId = musicInfo.id
  const platform = musicInfo.source
  let candidates = apiIds
  if (!candidates) {
    candidates = getCandidateApiIds({ platform, songId })
    if (!candidates.length) candidates = getCandidateApiIds({ platform, songId, ignoreCircuit: true })
    if (!candidates.length) {
      const fallbackApiId = appSetting['common.apiSource']
      if (fallbackApiId && !isUserApiId(fallbackApiId)) candidates = [fallbackApiId]
    }
  }
  let lastError: any
  for (const apiId of candidates) {
    if (excludeApiIds.includes(apiId)) continue
    if (!apiIds && isCircuitOpen(apiId, platform)) continue
    try {
      onAttempt?.(apiId)
      console.log('try source api:', apiId, musicInfo.source, musicInfo.name, musicInfo.singer, musicInfo.interval)
      return await fetchMusicUrlWithApi({ musicInfo, quality, apiId, isRefresh })
    } catch (err: any) {
      if (isAbortOrBusyError(err)) throw err
      markSongApiFailed(songId, apiId)
      lastError = err
      console.log('source api failed:', apiId, err?.message)
    }
  }
  throw lastError ?? new Error(window.i18n.t('toggle_source_failed'))
}
