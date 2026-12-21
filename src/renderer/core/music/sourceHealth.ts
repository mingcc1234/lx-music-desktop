import { userApi } from '@renderer/store'
import { appSetting, setApiSource } from '@renderer/store/setting'
import { reportUserApiCheck } from '@renderer/utils/ipc'
import musicSdk from '@renderer/utils/musicSdk'
import { setUserApi } from '../apiSource'
import { ensureApiLoaded, isUserApiId, pickFallbackApiId, sourceEntries, syncSourceList } from './sourceRegistry'

// 启动自检：音源默认全部启用，逐个尝试用真实歌曲获取播放地址，失败则停用并记录原因
const PROBE_KEYWORD = '晴天 周杰伦'
// 各平台固定测试歌曲（lx 旧版 musicInfo 结构），避免依赖平台搜索接口；未提供固定歌曲的平台再走搜索
const FIXED_PROBE_SONGS: Partial<Record<LX.Source, Record<string, any>>> = {
  tx: {
    name: '晴天',
    singer: '周杰伦',
    albumName: '叶惠美',
    source: 'tx',
    interval: '04:29',
    songmid: '0039MnYb0qxYhV',
    songid: '97773',
    strMediaMid: '0039MnYb0qxYhV',
    albumId: '1665',
    albumMid: '000MkMni19ClKG',
    img: null,
    lrc: null,
    types: [],
    _types: {},
    typeUrl: {},
  },
  kw: {
    name: '晴天',
    singer: '周杰伦',
    albumName: '叶惠美',
    source: 'kw',
    interval: '04:29',
    songmid: '228908',
    albumId: '1293',
    img: null,
    lrc: null,
    types: [],
    _types: {},
    typeUrl: {},
  },
  kg: {
    name: '晴天',
    singer: '周杰伦',
    albumName: '叶惠美',
    source: 'kg',
    interval: '04:29',
    songmid: '20505418',
    albumAudioId: '32100650',
    hash: 'B3A52A7A958BF0AED0EBFBA2E9A818B7',
    albumId: '966846',
    img: null,
    lrc: null,
    types: [],
    _types: {},
    typeUrl: {},
  },
  wy: {
    name: '晴天',
    singer: '周杰伦',
    albumName: '叶惠美',
    source: 'wy',
    interval: '04:29',
    songmid: '186016',
    img: null,
    lrc: null,
    types: [],
    _types: {},
    typeUrl: {},
  },
}
const PROBE_PLATFORMS: LX.Source[] = ['kw', 'kg', 'tx', 'wy', 'mg']
const MAX_PROBE_ATTEMPTS = 3
const SEARCH_TIMEOUT = 8_000
const URL_TIMEOUT = 8_000
const INIT_TIMEOUT = 15_000
const CHECK_CONCURRENCY = 2

const withTimeout = async<T>(
  promise: Promise<T>,
  timeout: number,
  message: string,
  onTimeout?: () => void,
): Promise<T> => {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout?.()
          reject(new Error(message))
        }, timeout)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface ProbeSongResult {
  song?: any
  error?: string
}

const probeSongCache = new Map<LX.Source, Promise<ProbeSongResult>>()

const searchProbeSong = async(platform: LX.Source): Promise<ProbeSongResult> => {
  const musicSearch = (musicSdk as any)[platform]?.musicSearch
  if (typeof musicSearch?.search != 'function') return { error: '该平台不支持搜索' }
  const result = await withTimeout(
    Promise.resolve(musicSearch.search(PROBE_KEYWORD, 1, 1)),
    SEARCH_TIMEOUT,
    '搜索测试歌曲超时',
  )
  const item = result?.list?.[0]
  if (!item) return { error: '搜索测试歌曲结果为空' }
  return { song: item }
}

const loadProbeSong = async(platform: LX.Source): Promise<ProbeSongResult> => {
  const fixed = FIXED_PROBE_SONGS[platform]
  if (fixed) return { song: fixed }
  let task = probeSongCache.get(platform)
  if (!task) {
    task = searchProbeSong(platform).catch((err: any): ProbeSongResult => ({ error: err?.message ?? String(err) }))
    probeSongCache.set(platform, task)
  }
  return await task
}

interface ProbeTarget {
  platform: LX.Source
  quality: LX.Quality
}

const getProbeTargets = (sources: LX.UserApi.UserApiSources | undefined): ProbeTarget[] => {
  if (!sources) return []
  const targets: ProbeTarget[] = []
  for (const platform of PROBE_PLATFORMS) {
    const info = sources[platform]
    if (!info || info.type != 'music' || !info.actions?.includes('musicUrl')) continue
    const quality = info.qualitys?.includes('128k') ? '128k' : (info.qualitys?.[0] ?? '128k')
    targets.push({ platform, quality })
  }
  return targets
}

interface CheckResult {
  ok: boolean
  reason?: string
}

const checkSource = async(api: LX.UserApi.UserApiInfo): Promise<CheckResult> => {
  let entry
  try {
    entry = await ensureApiLoaded(api.id, INIT_TIMEOUT)
  } catch (err: any) {
    const message = sourceEntries[api.id]?.message || err?.message || '音源初始化失败'
    return { ok: false, reason: `启动失败：${message}` }
  }
  const targets = getProbeTargets(entry.info?.sources)
  if (!targets.length) return { ok: false, reason: '启动失败：音源未提供可用的音乐平台接口' }

  const errors: string[] = []
  for (const target of targets.slice(0, MAX_PROBE_ATTEMPTS)) {
    const probe = await loadProbeSong(target.platform)
    if (!probe.song) {
      errors.push(`${target.platform} 获取测试歌曲失败：${probe.error ?? '未知错误'}`)
      continue
    }
    const sdk = (musicSdk as any)[target.platform]
    try {
      if (typeof sdk?.getMusicUrl != 'function') throw new Error('接口不可用')
      const req = sdk.getMusicUrl(probe.song, target.quality, api.id)
      const promise = req?.promise ?? req
      if (typeof promise?.then != 'function') throw new Error('接口不可用')
      const result = await withTimeout(
        Promise.resolve(promise),
        URL_TIMEOUT,
        '获取歌曲地址超时',
        () => {
          try {
            req?.canceleFn?.()
          } catch {}
        },
      ) as { url?: string }
      if (!result?.url) throw new Error('返回的歌曲地址为空')
      return { ok: true }
    } catch (err: any) {
      errors.push(`${target.platform} 获取歌曲失败：${err?.message ?? err}`)
    }
  }
  return { ok: false, reason: `获取歌曲失败（${errors.join('；')}）` }
}

let isChecking = false

export const checkAllSourcesOnStartup = async() => {
  if (isChecking) return
  isChecking = true
  try {
    // 默认全部启动：已启用的音源、以及上次自检自动停用的音源都参与自检
    const candidates = userApi.list.filter(api => {
      if (!isUserApiId(api.id)) return false
      return api.enabled !== false || api.autoDisabled
    })
    let index = 0
    const runWorker = async() => {
      while (index < candidates.length) {
        const api = candidates[index++]
        const result = await checkSource(api)
        let list: LX.UserApi.UserApiInfo[]
        try {
          list = await reportUserApiCheck(api.id, result.ok, result.reason)
        } catch (err) {
          console.warn('[sourceHealth] report check result failed:', err)
          continue
        }
        userApi.list = list
        syncSourceList(list)
        if (result.ok) continue
        console.warn(`[sourceHealth] 音源「${api.name}」未启动：${result.reason}`)
        // 当前默认音源被停用时，自动切换到其它可用音源
        if (appSetting['common.apiSource'] == api.id) {
          const fallbackId = pickFallbackApiId(api.id)
          if (fallbackId) {
            setApiSource(fallbackId)
            await setUserApi(fallbackId)
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, candidates.length) }, runWorker))
  } finally {
    // eslint-disable-next-line require-atomic-updates
    isChecking = false
  }
}
