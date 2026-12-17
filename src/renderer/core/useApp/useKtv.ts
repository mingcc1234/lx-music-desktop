import { watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { ktv } from '@renderer/store/ktv'
import { sendKtvAction, onKtvStatus } from '@renderer/utils/ipc'

export default () => {
  const applyStatus = (status: LX.Ktv.Status) => {
    Object.assign(ktv.status, status)
    // 服务未启动时清空会话，触发渲染端清理伴奏分轨/声态/音准等 K歌状态
    if (!status.status) {
      ktv.session = null
      ktv.hostPlaying = false
    }
  }

  const handleEnable = async(enable: boolean, port: string, bindLan: boolean) => {
    await sendKtvAction<LX.Ktv.Status, LX.Ktv.EnableServer>('enable', {
      enable,
      port,
      bindLan,
    }).then((status) => {
      applyStatus(status)
      if (!status.status) return
      // 服务启动/重启后会话已被重置，主动拉一次快照，避免桌面端还停留在旧队列
      return sendKtvAction<LX.Ktv.SessionSnapshot>('session').then((session) => {
        ktv.session = session
      }).catch(() => {})
    }).catch((err: any) => {
      ktv.status.status = false
      ktv.status.message = err?.message ?? 'K歌服务操作失败'
    })
  }

  onKtvStatus(({ params }) => {
    ktv.session = params
  })

  watch(() => appSetting['ktv.enable'], enable => {
    if (!enable) {
      ktv.session = null
      ktv.hostPlaying = false
    }
    void handleEnable(enable, appSetting['ktv.port'], appSetting['ktv.bindLan'])
  })

  watch(() => appSetting['ktv.port'], port => {
    if (!appSetting['ktv.enable']) return
    void handleEnable(true, port, appSetting['ktv.bindLan'])
  })

  watch(() => appSetting['ktv.bindLan'], bindLan => {
    if (!appSetting['ktv.enable']) return
    void handleEnable(true, appSetting['ktv.port'], bindLan)
  })

  // 对外域名变化无需重启服务，仅刷新状态让二维码/地址更新
  watch(() => appSetting['ktv.publicHost'], () => {
    if (!appSetting['ktv.enable']) return
    void sendKtvAction<LX.Ktv.Status>('status').then(applyStatus).catch(() => {})
  })

  // HTTPS 证书模式/路径变化需要重启服务重新加载证书（自签模式下修改备用路径无需重启）
  watch(() => [appSetting['ktv.httpsCertMode'], appSetting['ktv.httpsCertPath'], appSetting['ktv.httpsKeyPath']], (value, oldValue) => {
    if (!appSetting['ktv.enable']) return
    const mode = value[0]
    if (mode !== 'custom' && oldValue && oldValue[0] === mode) return
    void handleEnable(true, appSetting['ktv.port'], appSetting['ktv.bindLan'])
  })

  if (appSetting['ktv.enable']) {
    void handleEnable(true, appSetting['ktv.port'], appSetting['ktv.bindLan'])
  }

  return async() => {
    if (appSetting['ktv.enable']) {
      void handleEnable(true, appSetting['ktv.port'], appSetting['ktv.bindLan'])
    }
  }
}
