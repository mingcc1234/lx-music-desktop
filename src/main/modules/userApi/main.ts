import { mainSend } from '@common/mainIpc'
import { BrowserWindow } from 'electron'
import fs from 'fs'
import path from 'node:path'
import { openDevTools as handleOpenDevTools } from '@main/utils'
import USER_API_RENDERER_EVENT_NAME from './rendererEvent/name'
import { getScript } from './utils'

const windows = new Map<string, Electron.BrowserWindow>()
const windowApiIds = new Map<number, string>()

let html: string | null = null
let dir: string | null = null

const denyEvents = [
  'will-navigate',
  'will-redirect',
  'will-attach-webview',
  'will-prevent-unload',
  'media-started-playing',
] as const


export const getProxy = () => {
  if (global.lx.appSetting['network.proxy.enable'] && global.lx.appSetting['network.proxy.host']) {
    return {
      host: global.lx.appSetting['network.proxy.host'],
      port: global.lx.appSetting['network.proxy.port'],
    }
  }
  const envProxy = envParams.cmdParams['proxy-server']
  if (envProxy) {
    if (envProxy && typeof envProxy == 'string') {
      const [host, port = ''] = envProxy.split(':')
      return {
        host,
        port,
      }
    }
  }
  return {
    host: '',
    port: '',
  }
}

export const getApiIdByWebContentsId = (id: number) => windowApiIds.get(id)
export const hasWindow = (apiId: string) => {
  const win = windows.get(apiId)
  return !!win && !win.isDestroyed()
}
export const getLoadedApiIds = () => [...windows.keys()]

export const createWindow = async(userApi: LX.UserApi.UserApiInfo, onClosed?: () => void) => {
  const existing = windows.get(userApi.id)
  if (existing && !existing.isDestroyed()) return existing

  dir ??= process.env.NODE_ENV !== 'production' ? webpackUserApiPath : path.join(__dirname, 'userApi')

  if (!html) {
    // eslint-disable-next-line require-atomic-updates
    html = await fs.promises.readFile(path.join(dir, 'renderer/user-api.html'), 'utf8')
  }
  const preloadUrl = process.env.NODE_ENV !== 'production'
    ? `${path.join(__dirname, '../dist/user-api-preload.js')}`
    : `${path.join(__dirname, 'user-api-preload.js')}`

  /**
   * Initial window options
   */
  const browserWindow = new BrowserWindow({
    // enableRemoteModule: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    roundedCorners: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      // worldSafeExecuteJavaScript: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: false,

      spellcheck: false,
      autoplayPolicy: 'document-user-activation-required',
      enableWebSQL: false,
      disableDialogs: true,
      // nativeWindowOpen: false,
      webgl: false,
      images: false,
      // 每个音源使用独立的内存会话，避免关闭/清理一个音源时影响其它音源，也隔离脚本缓存与存储
      partition: `user-api-${userApi.id}`,

      preload: preloadUrl,
    },
  })

  windows.set(userApi.id, browserWindow)
  const webContentsId = browserWindow.webContents.id
  windowApiIds.set(webContentsId, userApi.id)

  for (const eventName of denyEvents) {
    // @ts-expect-error
    browserWindow.webContents.on(eventName, (event: Electron.Event) => {
      event.preventDefault()
    })
  }
  browserWindow.webContents.session.setPermissionRequestHandler((webContents, permission, resolve) => {
    if (webContents === browserWindow.webContents) {
      resolve(false)
      return
    }
    resolve(true)
  })
  browserWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' }
  })

  browserWindow.on('closed', () => {
    const isCurrent = windows.get(userApi.id) === browserWindow
    if (isCurrent) windows.delete(userApi.id)
    windowApiIds.delete(webContentsId)
    if (isCurrent) onClosed?.()
  })

  await browserWindow.loadURL('data:text/html;charset=UTF-8,' + encodeURIComponent(html))

  browserWindow.on('ready-to-show', async() => {
    if (browserWindow.isDestroyed()) return
    sendEvent(userApi.id, USER_API_RENDERER_EVENT_NAME.initEnv, { ...userApi, script: await getScript(userApi.id), proxy: getProxy() })
  })

  return browserWindow
}

export const closeWindow = async(apiId: string) => {
  const browserWindow = windows.get(apiId)
  if (!browserWindow) return
  windows.delete(apiId)
  const webContentsId = browserWindow.webContents.id
  windowApiIds.delete(webContentsId)
  if (browserWindow.isDestroyed()) return
  try {
    const session = browserWindow.webContents.session
    await Promise.all([
      session.clearAuthCache(),
      session.clearStorageData(),
      session.clearCache(),
    ])
  } catch {}
  if (!browserWindow.isDestroyed()) browserWindow.destroy()
}

export const closeAllWindows = async() => {
  const ids = [...windows.keys()]
  await Promise.all(ids.map(async(id) => {
    await closeWindow(id)
  }))
}

export const sendEvent = <T = any>(apiId: string, name: string, params?: T) => {
  const browserWindow = windows.get(apiId)
  if (!browserWindow || browserWindow.isDestroyed()) return
  mainSend(browserWindow, name, params)
}

export const openDevTools = (apiId: string) => {
  const browserWindow = windows.get(apiId)
  if (!browserWindow || browserWindow.isDestroyed()) return
  handleOpenDevTools(browserWindow.webContents)
}
