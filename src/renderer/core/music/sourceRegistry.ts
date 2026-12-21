import { reactive } from '@common/utils/vueTools'
import { qualityList, userApi } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { loadUserApi, sendUserApiRequest, userApiRequestCancel } from '@renderer/utils/ipc'

export type SourceEntryStatus = 'unloaded' | 'loading' | 'ready' | 'error'

export interface SourceEntry {
  id: string
  info: LX.UserApi.UserApiInfo
  status: SourceEntryStatus
  message?: string
  apis: Record<string, any>
  qualityList: Partial<Record<LX.OnlineSource, LX.Quality[]>>
  loaded: boolean
}

export const sourceEntries = reactive<Record<string, SourceEntry>>({})
export const isUserApiId = (apiId?: string | null): boolean => {
  return !!apiId && (apiId.startsWith('user_api_') || apiId.startsWith('bundled_'))
}

const loadingPromises = new Map<string, Promise<SourceEntry>>()

const buildApis = (apiId: string, sources: LX.UserApi.UserApiSources) => {
  let apis: any = {}
  const qualitys: Partial<Record<LX.OnlineSource, LX.Quality[]>> = {}
  for (const [source, sourceInfo] of Object.entries(sources)) {
    if (sourceInfo.type != 'music') continue
    apis[source] = {}
    for (const action of sourceInfo.actions) {
      switch (action) {
        case 'musicUrl':
          apis[source].getMusicUrl = (songInfo: LX.Music.MusicInfo, type: LX.Quality) => {
            const requestKey = `${apiId}__request__${Math.random().toString(36).substring(2)}`
            return {
              canceleFn() {
                userApiRequestCancel(requestKey)
              },
              promise: sendUserApiRequest({
                apiId,
                requestKey,
                data: {
                  source,
                  action: 'musicUrl',
                  info: {
                    type,
                    musicInfo: songInfo,
                  },
                },
              }).then((res: any) => {
                return { type, url: res.data.url }
              }).catch(async(err: any) => {
                console.log(err.message)
                return Promise.reject(err)
              }),
            }
          }
          break
        case 'lyric':
          apis[source].getLyric = (songInfo: LX.Music.MusicInfo) => {
            const requestKey = `${apiId}__request__${Math.random().toString(36).substring(2)}`
            return {
              canceleFn() {
                userApiRequestCancel(requestKey)
              },
              promise: sendUserApiRequest({
                apiId,
                requestKey,
                data: {
                  source,
                  action: 'lyric',
                  info: {
                    type: 'music',
                    musicInfo: songInfo,
                  },
                },
              }).then((res: any) => res.data).catch(async(err: any) => {
                console.log(err.message)
                return Promise.reject(err)
              }),
            }
          }
          break
        case 'pic':
          apis[source].getPic = (songInfo: LX.Music.MusicInfo) => {
            const requestKey = `${apiId}__request__${Math.random().toString(36).substring(2)}`
            return {
              canceleFn() {
                userApiRequestCancel(requestKey)
              },
              promise: sendUserApiRequest({
                apiId,
                requestKey,
                data: {
                  source,
                  action: 'pic',
                  info: {
                    type: 'music',
                    musicInfo: songInfo,
                  },
                },
              }).then((res: any) => res.data).catch(async(err: any) => {
                console.log(err.message)
                return Promise.reject(err)
              }),
            }
          }
          break
        default:
          break
      }
    }
    qualitys[source as LX.OnlineSource] = sourceInfo.qualitys
  }
  return { apis, qualitys }
}

const syncLegacyDefault = (apiId: string) => {
  if (apiId !== appSetting['common.apiSource']) return
  const entry = sourceEntries[apiId]
  if (!entry) return
  userApi.status = entry.status === 'ready'
  userApi.message = entry.status === 'error' ? entry.message : entry.status === 'unloaded' ? 'initing' : entry.status === 'loading' ? 'initing' : undefined
  userApi.apis = entry.apis
  if (entry.status === 'ready') qualityList.value = entry.qualityList as LX.QualityList
}

export const syncSourceList = (list: LX.UserApi.UserApiInfo[]) => {
  const ids = new Set(list.map(api => api.id))
  for (const id of Object.keys(sourceEntries)) {
    if (!ids.has(id)) Reflect.deleteProperty(sourceEntries, id)
  }
  for (const api of list) {
    let entry = sourceEntries[api.id]
    if (!entry) {
      sourceEntries[api.id] = {
        id: api.id,
        info: api,
        status: 'unloaded',
        apis: {},
        qualityList: {},
        loaded: false,
      }
    } else {
      entry.info = { ...api, sources: entry.info?.sources }
    }
  }
}

export const handleSourceStatus = (status: LX.UserApi.UserApiStatus) => {
  const apiId = status.apiId ?? status.apiInfo?.id
  if (!apiId) return
  let entry = sourceEntries[apiId]
  if (!entry) {
    if (!status.apiInfo) return
    sourceEntries[apiId] = {
      id: apiId,
      info: status.apiInfo,
      status: 'unloaded',
      apis: {},
      qualityList: {},
      loaded: false,
    }
    entry = sourceEntries[apiId]
  }
  if (status.apiInfo) {
    entry.info = { ...entry.info, ...status.apiInfo }
  }
  entry.loaded = true
  if (status.status && status.apiInfo?.sources) {
    const { apis, qualitys } = buildApis(apiId, status.apiInfo.sources)
    entry.apis = apis
    entry.qualityList = qualitys
    entry.status = 'ready'
    entry.message = undefined
  } else if (status.status) {
    // 没有 sources 字段时保留原有状态
    if (entry.status !== 'ready') {
      entry.status = 'ready'
      entry.message = undefined
    }
  } else {
    entry.status = 'error'
    entry.message = status.message
    entry.apis = {}
    entry.qualityList = {}
  }
  syncLegacyDefault(apiId)
}

export const ensureApiLoaded = async(apiId: string, timeout = 15_000): Promise<SourceEntry> => {
  const entry = sourceEntries[apiId]
  if (!entry) throw new Error('source not found')
  if (entry.status === 'ready') return entry
  let promise = loadingPromises.get(apiId)
  if (!promise) {
    if (entry.status !== 'loading') entry.status = 'loading'
    promise = loadUserApi(apiId).then((status) => {
      handleSourceStatus(status)
      const latest = sourceEntries[apiId]
      if (!latest || latest.status !== 'ready') {
        throw new Error(latest?.message || status.message || 'source init failed')
      }
      return latest
    }).finally(() => {
      loadingPromises.delete(apiId)
    })
    loadingPromises.set(apiId, promise)
  }
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<SourceEntry>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('source init timeout'))
        }, timeout)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const getSourceApis = (apiId: string, source: string) => {
  const entry = sourceEntries[apiId]
  const api = entry?.apis[source]
  if (!api) throw new Error('Api is not found')
  return api
}

export const getSourceQualityList = (apiId?: string | null): Partial<Record<LX.OnlineSource, LX.Quality[]>> => {
  const id = apiId ?? appSetting['common.apiSource']
  const entry = sourceEntries[id]
  if (entry) return entry.qualityList
  return qualityList.value as Partial<Record<LX.OnlineSource, LX.Quality[]>>
}

export const getEnabledApiIds = (): string[] => {
  return userApi.list
    .filter(api => api.enabled !== false && isUserApiId(api.id))
    .map(api => api.id)
}

export const isApiEnabled = (apiId: string): boolean => {
  const api = userApi.list.find(item => item.id === apiId)
  return api ? api.enabled !== false : true
}

export const pickFallbackApiId = (excludeId?: string): string | null => {
  const list = userApi.list.filter(api => api.id !== excludeId && api.enabled !== false && isUserApiId(api.id))
  const bundled = list.find(api => api.origin === 'bundled')
  return (bundled ?? list[0])?.id ?? null
}

export const getSourceName = (apiId?: string | null): string => {
  if (!apiId) return ''
  const entry = sourceEntries[apiId]
  if (entry) return entry.info.name
  return userApi.list.find(api => api.id === apiId)?.name ?? apiId
}
