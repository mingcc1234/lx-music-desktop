import { watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { ktv } from '@renderer/store/ktv'
import { sendKtvAction, onKtvStatus } from '@renderer/utils/ipc'

export default () => {
  const applyStatus = (status: LX.Ktv.Status) => {
    Object.assign(ktv.status, status)
  }

  const handleEnable = async(enable: boolean, port: string, bindLan: boolean) => {
    await sendKtvAction<LX.Ktv.Status, LX.Ktv.EnableServer>('enable', {
      enable,
      port,
      bindLan,
    }).then((status) => {
      applyStatus(status)
    }).catch((err: any) => {
      ktv.status.status = false
      ktv.status.message = err?.message ?? 'K歌服务操作失败'
    })
  }

  onKtvStatus(({ params }) => {
    ktv.session = params
  })

  watch(() => appSetting['ktv.enable'], enable => {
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

  if (appSetting['ktv.enable']) {
    void handleEnable(true, appSetting['ktv.port'], appSetting['ktv.bindLan'])
  }

  return async() => {
    if (appSetting['ktv.enable']) {
      void handleEnable(true, appSetting['ktv.port'], appSetting['ktv.bindLan'])
    }
  }
}
