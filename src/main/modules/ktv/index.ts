import { mainHandle, mainOn } from '@common/mainIpc'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { handleResponse } from './bridge'
import { startServer, stopServer, getStatus } from './server'
import { diagnose } from './diagnose'
import * as session from './session'

let isRegistered = false

export default () => {
  if (isRegistered) return
  isRegistered = true

  mainHandle<LX.Ktv.Actions, any>(KTV_RENDERER_EVENT_NAME.action, async({ params }) => {
    switch (params.action) {
      case 'enable':
        return params.data.enable
          ? startServer(params.data.port, params.data.bindLan)
          : stopServer()
      case 'status':
        return getStatus()
      case 'session':
        return session.getSnapshot()
      case 'diagnose':
        return diagnose(getStatus())
      case 'queueRemove':
        return session.removeFromQueue(params.data.queueId)
      case 'queueTop':
        return session.moveToTop(params.data.queueId)
      case 'queueClear':
        return session.clearQueue()
      case 'queueAdd':
        return session.addToQueue(params.data.musicInfo, params.data.requestedBy ?? '电脑端')
      case 'control':
        return session.control(params.data.action, params.data.value)
    }
  })

  mainHandle<LX.Ktv.BridgeResponse>(KTV_RENDERER_EVENT_NAME.response, async({ params }) => {
    handleResponse(params)
  })

  mainOn(KTV_RENDERER_EVENT_NAME.ended, () => {
    session.handleEnded()
  })

  // 播放状态镜像进 K歌 会话，避免渲染进程额外上报
  global.lx.event_app.on('player_status', session.handlePlayerStatus)
}
