import { mainHandle, mainOn } from '@common/mainIpc'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { handleResponse } from './bridge'
import { startServer, stopServer, getStatus, sendSpectrum, sendPitch } from './server'
import { diagnose } from './diagnose'
import * as session from './session'
import * as recordings from './recordings'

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
      case 'queueReplace':
        return session.replaceOldestAndAdd(params.data.musicInfo, params.data.requestedBy ?? '电脑端')
      case 'control':
        return session.control(params.data.action, params.data.value)
      case 'effect':
        return session.playEffect(params.data.kind)
      case 'spectrum':
        sendSpectrum(params.data.data)
        return { ok: true }
      case 'pitch':
        sendPitch(params.data.freq, params.data.rms)
        return { ok: true }
      case 'setPlaybackOwner':
        return session.setPlaybackOwner(params.data.owner, params.data.clientId)
      case 'recording':
        return session.setRecording(params.data.start)
      case 'recordingSave': {
        const saved = await recordings.add(
          { musicInfo: params.data.musicInfo, duration: params.data.duration },
          Buffer.from(params.data.buffer),
        )
        return saved ? { ok: true, message: '录音已保存', data: saved } : { ok: false, message: '录音保存失败' }
      }
      case 'recordings':
        return { ok: true, data: await recordings.list() }
      case 'recordingRemove':
        return recordings.remove(params.data.id)
      case 'recordingExport':
        return recordings.exportOne(params.data.id)
      case 'score':
        return session.applyScore(params.data)
      case 'scoreReset':
        return session.clearScore()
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
