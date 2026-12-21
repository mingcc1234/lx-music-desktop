import { mainOn } from '@common/mainIpc'

import USER_API_RENDERER_EVENT_NAME from './name'
import {
  createWindow,
  closeWindow,
  getProxy,
  openDevTools,
  sendEvent,
  getApiIdByWebContentsId,
  hasWindow,
} from '../main'
import { getUserApis } from '../utils'
import { sendShowUpdateAlert, sendStatusChange } from '@main/modules/winMain'

const MAX_RUNTIME_COUNT = 3
const IDLE_TIMEOUT = 10 * 60 * 1000
const REQUEST_TIMEOUT = 20_000

interface PendingRequest {
  resolve: (value: any) => void
  reject: (err: Error) => void
  data: any
}

interface RuntimeState {
  apiInfo: LX.UserApi.UserApiInfo
  status: LX.UserApi.UserApiStatus
  loaded: boolean
  initing: boolean
  requestQueue: Map<string, PendingRequest>
  timeouts: Map<string, NodeJS.Timeout>
  waiters: Array<(status: LX.UserApi.UserApiStatus) => void>
  lastUsedAt: number
}

const runtimes = new Map<string, RuntimeState>()
let defaultApiId: string | null = null
let isInited = false

interface InitParams {
  params: {
    status: boolean
    message: string
    data: {
      sources: LX.UserApi.UserApiSources
    }
  }
}
interface ResponseParams {
  params: {
    status: boolean
    message: string
    data: {
      requestKey: string
      result: any
    }
  }
}
interface UpdateInfoParams {
  params: {
    data: {
      log: string
      updateUrl: string
    }
  }
}

const createState = (apiInfo: LX.UserApi.UserApiInfo): RuntimeState => {
  return {
    apiInfo,
    status: { status: false, apiId: apiInfo.id, apiInfo, message: 'initing' },
    loaded: false,
    initing: false,
    requestQueue: new Map(),
    timeouts: new Map(),
    waiters: [],
    lastUsedAt: Date.now(),
  }
}

const settleWaiters = (state: RuntimeState, status: LX.UserApi.UserApiStatus) => {
  const waiters = state.waiters.splice(0)
  for (const resolve of waiters) resolve(status)
}

const clearRequestTimeout = (state: RuntimeState, requestKey: string) => {
  const timeout = state.timeouts.get(requestKey)
  if (timeout) {
    clearTimeout(timeout)
    state.timeouts.delete(requestKey)
  }
}

const rejectPendingRequests = (state: RuntimeState, message: string) => {
  for (const [requestKey, request] of state.requestQueue) {
    clearRequestTimeout(state, requestKey)
    request.reject(new Error(message))
  }
  state.requestQueue.clear()
  state.timeouts.clear()
}

const handleWindowClosed = (apiId: string) => {
  const state = runtimes.get(apiId)
  if (!state) return
  const wasIniting = state.initing
  state.loaded = false
  state.initing = false
  rejectPendingRequests(state, 'user api window closed')
  if (wasIniting) {
    state.status = { status: false, apiId, apiInfo: state.apiInfo, message: 'user api window closed' }
    sendStatusChange(state.status)
    settleWaiters(state, state.status)
  }
}

const handleUpdatedConfig = (keys: Array<keyof LX.AppSetting>) => {
  if (!keys.includes('network.proxy.enable') && !(global.lx.appSetting['network.proxy.enable'] && keys.some(k => k.startsWith('network.proxy.')))) return
  const proxy = getProxy()
  for (const apiId of runtimes.keys()) {
    if (hasWindow(apiId)) sendEvent(apiId, USER_API_RENDERER_EVENT_NAME.proxyUpdate, proxy)
  }
}

export const init = () => {
  if (isInited) return
  isInited = true

  const handleInit = ({ event, params: { status, message, data } }: LX.IpcMainEventParams<InitParams['params']>) => {
    const apiId = getApiIdByWebContentsId(event.sender.id)
    if (!apiId) return
    const state = runtimes.get(apiId)
    if (!state) return
    state.initing = false
    state.loaded = true
    state.status = status
      ? {
          status: true,
          apiId,
          apiInfo: { ...state.apiInfo, sources: data.sources },
        }
      : { status: false, apiId, apiInfo: state.apiInfo, message }
    sendStatusChange(state.status)
    settleWaiters(state, state.status)
  }
  const handleResponse = ({ event, params: { status, data: { requestKey, result }, message } }: LX.IpcMainEventParams<ResponseParams['params']>) => {
    const apiId = getApiIdByWebContentsId(event.sender.id)
    if (!apiId) return
    const state = runtimes.get(apiId)
    if (!state) return
    const request = state.requestQueue.get(requestKey)
    if (!request) return
    state.requestQueue.delete(requestKey)
    clearRequestTimeout(state, requestKey)
    if (status) {
      request.resolve(result)
    } else {
      request.reject(new Error(message))
    }
  }
  const handleOpenDevTools = ({ event }: LX.IpcMainEvent) => {
    const apiId = getApiIdByWebContentsId(event.sender.id)
    if (!apiId) return
    openDevTools(apiId)
  }
  const handleShowUpdateAlert = ({ event, params: { data } }: LX.IpcMainEventParams<UpdateInfoParams['params']>) => {
    const apiId = getApiIdByWebContentsId(event.sender.id)
    if (!apiId) return
    const state = runtimes.get(apiId)
    if (!state || !state.apiInfo.allowShowUpdateAlert) return
    sendShowUpdateAlert({
      name: state.apiInfo.name,
      description: state.apiInfo.description,
      log: data.log,
      updateUrl: data.updateUrl,
    })
  }
  const handleGetProxy = ({ event }: LX.IpcMainEvent) => {
    const apiId = getApiIdByWebContentsId(event.sender.id)
    if (!apiId) return
    sendEvent(apiId, USER_API_RENDERER_EVENT_NAME.proxyUpdate, getProxy())
  }

  mainOn(USER_API_RENDERER_EVENT_NAME.init, handleInit)
  mainOn(USER_API_RENDERER_EVENT_NAME.response, handleResponse)
  mainOn(USER_API_RENDERER_EVENT_NAME.openDevTools, handleOpenDevTools)
  mainOn(USER_API_RENDERER_EVENT_NAME.showUpdateAlert, handleShowUpdateAlert)
  mainOn(USER_API_RENDERER_EVENT_NAME.getProxy, handleGetProxy)

  global.lx.event_app.on('updated_config', handleUpdatedConfig)

  const idleTimer = setInterval(() => {
    const now = Date.now()
    for (const [apiId, state] of runtimes) {
      if (apiId === defaultApiId) continue
      if (!hasWindow(apiId)) continue
      if (state.requestQueue.size > 0) continue
      if (now - state.lastUsedAt < IDLE_TIMEOUT) continue
      void closeWindow(apiId)
    }
  }, 60_000)
  ;(idleTimer as any).unref?.()
}

export const setDefaultApiId = (apiId: string | null) => {
  defaultApiId = apiId
}

const rebalanceRuntimes = (keepApiId?: string) => {
  const loadedIds = [...runtimes.keys()].filter(apiId => hasWindow(apiId))
  if (loadedIds.length <= MAX_RUNTIME_COUNT) return
  const candidates = loadedIds
    .filter(apiId => apiId !== defaultApiId && apiId !== keepApiId)
    .map(apiId => ({ apiId, lastUsedAt: runtimes.get(apiId)?.lastUsedAt ?? 0 }))
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  let count = loadedIds.length
  for (const item of candidates) {
    if (count <= MAX_RUNTIME_COUNT) break
    void closeWindow(item.apiId)
    count--
  }
}

export const loadApi = async(apiId: string): Promise<LX.UserApi.UserApiStatus> => {
  const apiList = getUserApis()
  const targetApi = apiList.find(api => api.id == apiId)
  if (!targetApi) throw new Error('api not found')

  let state = runtimes.get(apiId)
  if (state?.loaded && state.status.status && hasWindow(apiId)) {
    sendStatusChange(state.status)
    return state.status
  }
  if (state?.initing) {
    return await new Promise<LX.UserApi.UserApiStatus>(resolve => {
      state!.waiters.push(resolve)
    })
  }
  if (state && hasWindow(apiId)) {
    await closeWindow(apiId)
    state.loaded = false
  }
  if (!state) {
    state = createState(targetApi)
    runtimes.set(apiId, state)
  } else {
    state.apiInfo = targetApi
    state.status = { status: false, apiId, apiInfo: targetApi, message: 'initing' }
  }
  state.loaded = false
  state.initing = true
  state.lastUsedAt = Date.now()

  const currentState = state
  const waitPromise = new Promise<LX.UserApi.UserApiStatus>(resolve => {
    currentState.waiters.push(resolve)
  })
  try {
    await createWindow(targetApi, () => {
      handleWindowClosed(apiId)
    })
  } catch (err: any) {
    currentState.initing = false
    currentState.loaded = true
    currentState.status = { status: false, apiId, apiInfo: targetApi, message: err?.message ?? 'create window failed' }
    sendStatusChange(currentState.status)
    settleWaiters(currentState, currentState.status)
    return currentState.status
  }
  rebalanceRuntimes(apiId)
  return await waitPromise
}

const ensureRuntimeLoaded = async(apiId: string): Promise<RuntimeState> => {
  let state = runtimes.get(apiId)
  if (state?.loaded && state.status.status && hasWindow(apiId)) {
    state.lastUsedAt = Date.now()
    return state
  }
  await loadApi(apiId)
  state = runtimes.get(apiId)
  if (!state || !state.loaded || !state.status.status) {
    throw new Error(state?.status.message ?? 'user api init failed')
  }
  state.lastUsedAt = Date.now()
  return state
}

const resolveApiId = (apiId?: string | null): string => {
  if (apiId) return apiId
  if (defaultApiId) return defaultApiId
  return global.lx.appSetting['common.apiSource'] ?? ''
}

export const request = async({ apiId, requestKey, data }: LX.UserApi.UserApiRequestParams): Promise<any> => {
  const targetApiId = resolveApiId(apiId)
  if (!targetApiId) throw new Error('user api id is null')
  const state = await ensureRuntimeLoaded(targetApiId)
  return await new Promise<any>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cancelRequest(requestKey)
    }, REQUEST_TIMEOUT)
    state.timeouts.set(requestKey, timeout)
    state.requestQueue.set(requestKey, { resolve, reject, data })
    sendEvent(targetApiId, USER_API_RENDERER_EVENT_NAME.request, { requestKey, data })
  })
}

export const cancelRequest = (requestKey: string) => {
  for (const state of runtimes.values()) {
    const request = state.requestQueue.get(requestKey)
    if (!request) continue
    request.reject(new Error('Cancel request'))
    state.requestQueue.delete(requestKey)
    clearRequestTimeout(state, requestKey)
    return
  }
}

export const getStatus = (apiId?: string): LX.UserApi.UserApiStatus => {
  const targetApiId = resolveApiId(apiId)
  if (!targetApiId) {
    return { status: false, message: 'api id is null' }
  }
  const state = runtimes.get(targetApiId)
  if (state) return state.status
  const apiInfo = getUserApis().find(api => api.id == targetApiId)
  if (apiInfo) {
    return { status: false, apiId: targetApiId, apiInfo, message: 'source not loaded' }
  }
  return { status: false, apiId: targetApiId, message: 'api not found' }
}

export const removeRuntime = async(ids: string[]) => {
  for (const apiId of ids) {
    if (defaultApiId === apiId) defaultApiId = null
    const state = runtimes.get(apiId)
    if (state) rejectPendingRequests(state, 'user api removed')
    if (hasWindow(apiId)) await closeWindow(apiId)
    runtimes.delete(apiId)
  }
}

export const setRuntimeAllowShowUpdateAlert = (id: string, enable: boolean) => {
  const state = runtimes.get(id)
  if (state) state.apiInfo.allowShowUpdateAlert = enable
}
