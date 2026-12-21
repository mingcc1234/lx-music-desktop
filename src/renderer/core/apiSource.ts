import { apiSource, qualityList, userApi } from '@renderer/store'
import { appSetting, setApiSource } from '@renderer/store/setting'
import { setUserApi as setUserApiAction, getUserApiList } from '@renderer/utils/ipc'
import musicSdk from '@renderer/utils/musicSdk'
import apiSourceInfo from '@renderer/utils/musicSdk/api-source-info'
import {
  ensureApiLoaded,
  isUserApiId,
  pickFallbackApiId,
  sourceEntries,
  syncSourceList,
} from '@renderer/core/music/sourceRegistry'

let prevId = ''
const setInitPromise = (value: boolean) => {
  if (!window.lx.apiInitPromise[1]) window.lx.apiInitPromise[2](value)
}
const resetInitPromise = () => {
  if (window.lx.apiInitPromise[1]) {
    window.lx.apiInitPromise[0] = new Promise<boolean>(resolve => {
      window.lx.apiInitPromise[1] = false
      window.lx.apiInitPromise[2] = (result: boolean) => {
        window.lx.apiInitPromise[1] = true
        resolve(result)
      }
    })
  }
}

export const setUserApi = async(apiId: string) => {
  if (prevId == apiId) return
  prevId = apiId
  resetInitPromise()

  if (isUserApiId(apiId)) {
    qualityList.value = {}
    userApi.status = false
    userApi.message = 'initing'

    const entry = sourceEntries[apiId]
    if (entry) {
      entry.status = 'loading'
      entry.message = 'initing'
    }
    await ensureApiLoaded(apiId).then(async() => {
      if (prevId != apiId) return
      await setUserApiAction(apiId)
      if (prevId != apiId) return
      apiSource.value = apiId
      const latest = sourceEntries[apiId]
      userApi.status = latest?.status === 'ready'
      userApi.message = latest?.message
      userApi.apis = latest?.apis ?? {}
      qualityList.value = (latest?.qualityList ?? {}) as LX.QualityList
      if (latest?.status === 'ready') {
        setInitPromise(true)
      } else {
        throw new Error(latest?.message || 'source init failed')
      }
    }).catch(async(err) => {
      if (prevId != apiId) return
      console.log(err)
      const fallbackId = pickFallbackApiId(apiId)
      if (fallbackId) {
        prevId = ''
        setApiSource(fallbackId)
        await setUserApi(fallbackId)
        return
      }
      let api = apiSourceInfo.find(api => !api.disabled)
      if (api) {
        apiSource.value = api.id
        if (api.id != appSetting['common.apiSource']) setApiSource(api.id)
        setInitPromise(true)
        return
      }
      userApi.status = false
      userApi.message = err?.message
      setInitPromise(false)
    })
  } else {
    // @ts-expect-error
    qualityList.value = musicSdk.supportQuality[apiId] ?? {}
    apiSource.value = apiId
    void setUserApiAction(apiId)
    setInitPromise(true)
  }

  if (prevId != apiId) return
  if (apiId != appSetting['common.apiSource']) setApiSource(apiId)
}

// 兼容旧的 direct 调用：确保列表和注册表已同步后再切换
export const initSourceList = async() => {
  const list = await getUserApiList()
  userApi.list = list
  syncSourceList(list)
  return list
}
