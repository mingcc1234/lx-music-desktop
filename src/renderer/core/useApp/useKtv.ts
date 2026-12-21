import { watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { ktv } from '@renderer/store/ktv'
import { sendKtvAction, onKtvStatus, onKtvAcmeProgress } from '@renderer/utils/ipc'
import { stop, restoreListenPlayback } from '@renderer/core/player'
import { setPlayMusicInfo } from '@renderer/store/player/action'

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

  onKtvAcmeProgress(({ params }) => {
    if (params) Object.assign(ktv.acmeProgress, params)
  })

  watch(() => appSetting['ktv.enable'], enable => {
    if (!enable) {
      const hadKtvPlayback = ktv.hostPlaying || !!ktv.session?.nowPlaying
      ktv.session = null
      ktv.hostPlaying = false
      // 切回听歌模式：优先恢复进入 K歌模式前的听歌歌单与歌曲，恢复过程会停止当前 K歌播放
      if (!restoreListenPlayback() && hadKtvPlayback) {
        stop()
        setTimeout(() => {
          setPlayMusicInfo(null, null)
        })
      }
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

  // 对外域名变化：Let's Encrypt 模式需要重新按域名申请证书，其它模式仅刷新状态让二维码/地址更新
  watch(() => appSetting['ktv.publicHost'], () => {
    if (!appSetting['ktv.enable']) return
    if (appSetting['ktv.httpsCertMode'] === 'acme') {
      void handleEnable(true, appSetting['ktv.port'], appSetting['ktv.bindLan'])
      return
    }
    void sendKtvAction<LX.Ktv.Status>('status').then(applyStatus).catch(() => {})
  })

  // HTTPS 证书模式/路径/申请参数变化需要重启服务重新加载证书（自签模式下修改备用路径无需重启）
  watch(() => [
    appSetting['ktv.httpsCertMode'],
    appSetting['ktv.httpsCertPath'],
    appSetting['ktv.httpsKeyPath'],
    appSetting['ktv.acmeEmail'],
    appSetting['ktv.acmeHttpPort'],
  ], (value, oldValue) => {
    if (!appSetting['ktv.enable']) return
    const [mode, certPath, keyPath, acmeEmail, acmeHttpPort] = value
    const [oldMode, oldCertPath, oldKeyPath, oldAcmeEmail, oldAcmeHttpPort] = oldValue || []
    let needRestart = mode !== oldMode
    if (!needRestart && mode === 'custom') needRestart = certPath !== oldCertPath || keyPath !== oldKeyPath
    if (!needRestart && mode === 'acme') needRestart = acmeEmail !== oldAcmeEmail || acmeHttpPort !== oldAcmeHttpPort
    if (!needRestart) return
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
