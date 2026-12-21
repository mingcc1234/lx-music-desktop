import { onBeforeUnmount } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { onUserApiStatus, getUserApiList, onShowUserApiUpdateAlert } from '@renderer/utils/ipc'
import { openUrl } from '@common/utils/electron'
import { userApi } from '@renderer/store'
import { appSetting, setApiSource } from '@renderer/store/setting'
import { dialog } from '@renderer/plugins/Dialog'
import { setUserApi } from '@renderer/core/apiSource'
import { syncSourceList, handleSourceStatus, pickFallbackApiId } from '@renderer/core/music/sourceRegistry'
import { checkAllSourcesOnStartup } from '@renderer/core/music/sourceHealth'

export default () => {
  const t = useI18n()

  const rUserApiStatus = onUserApiStatus(({ params }) => {
    handleSourceStatus(params)
  })

  const rUserApiShowUpdateAlert = onShowUserApiUpdateAlert(({ params: { name, log, updateUrl } }) => {
    if (updateUrl) {
      void dialog({
        message: `${t('user_api__update_alert', { name })}\n${log}`,
        selection: true,
        showCancel: true,
        confirmButtonText: t('user_api__update_alert_open_url'),
        cancelButtonText: t('close'),
      }).then(confirm => {
        if (!confirm) return
        window.setTimeout(() => {
          void openUrl(updateUrl)
        }, 300)
      })
    } else {
      void dialog({
        message: `${t('user_api__update_alert', { name })}\n${log}`,
        selection: true,
        confirmButtonText: t('ok'),
      })
    }
  })

  onBeforeUnmount(() => {
    rUserApiStatus()
    rUserApiShowUpdateAlert()
  })

  return async() => {
    const list = await getUserApiList().catch(() => [])
    userApi.list = list
    syncSourceList(list)
    const currentId = appSetting['common.apiSource']
    const currentApi = list.find(api => api.id === currentId && api.enabled !== false)
    if (!currentApi) {
      const fallbackId = pickFallbackApiId()
      if (fallbackId && fallbackId !== currentId) {
        setApiSource(fallbackId)
        await setUserApi(fallbackId)
        void checkAllSourcesOnStartup()
        return
      }
    }
    await setUserApi(currentId)
    void checkAllSourcesOnStartup()
  }
}
