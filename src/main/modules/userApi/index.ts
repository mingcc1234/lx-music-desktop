import { closeAllWindows } from './main'
import { getUserApis, importApi as handleImportApi, removeApi as handleRemoveApi, setAllowShowUpdateAlert as saveAllowShowUpdateAlert, setApiEnabled as handleSetApiEnabled, reportApiCheck as handleReportApiCheck } from './utils'
import { loadApi, removeRuntime, setRuntimeAllowShowUpdateAlert, setDefaultApiId, init } from './rendererEvent/rendererEvent'

export const getApiList = getUserApis

export const importApi = async(script: string): Promise<LX.UserApi.ImportUserApi> => {
  return {
    apiInfo: await handleImportApi(script),
    apiList: getUserApis(),
  }
}
export const removeApi = async(ids: string[]): Promise<LX.UserApi.UserApiInfo[]> => {
  handleRemoveApi(ids)
  const remainingIds = getUserApis().map(api => api.id)
  const removedIds = ids.filter(id => !remainingIds.includes(id))
  await removeRuntime(removedIds)
  return getUserApis()
}

export const setApi = async(id: string) => {
  const apiList = getUserApis()
  if (!apiList.some(a => a.id === id)) return
  setDefaultApiId(id)
  await loadApi(id)
}

export const loadUserApi = async(id: string): Promise<LX.UserApi.UserApiStatus> => {
  return await loadApi(id)
}

export const setApiEnabled = (id: string, enable: boolean) => {
  handleSetApiEnabled(id, enable)
  return getUserApis()
}

export const reportApiCheck = (id: string, ok: boolean, reason?: string) => {
  return handleReportApiCheck(id, ok, reason)
}

export const setAllowShowUpdateAlert = (id: string, enable: boolean) => {
  saveAllowShowUpdateAlert(id, enable)
  setRuntimeAllowShowUpdateAlert(id, enable)
}


export * from './rendererEvent/rendererEvent'

export default () => {
  init()

  global.lx.event_app.on('main_window_close', () => {
    void closeAllWindows()
  })
}
