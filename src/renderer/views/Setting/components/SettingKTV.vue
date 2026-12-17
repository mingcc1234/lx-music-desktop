<template lang="pug">
dt#ktv {{ $t('setting__ktv') }}
dd.gap-top
  div
    .p
      base-checkbox(id="setting_ktv_enable" :model-value="appSetting['ktv.enable']" :label="$t('setting__ktv_enable')" @update:model-value="updateSetting({ 'ktv.enable': $event })")
    .p.gap-top
      base-checkbox(id="setting_ktv_bind_lan" :model-value="appSetting['ktv.bindLan']" :label="$t('setting__ktv_bind_lan')" @update:model-value="updateSetting({ 'ktv.bindLan': $event })")
    .p.gap-top
      base-checkbox(id="setting_ktv_require_invite" :model-value="appSetting['ktv.requireInvite']" :label="$t('setting__ktv_require_invite')" @update:model-value="updateSetting({ 'ktv.requireInvite': $event })")
    .p.small {{ $t('setting__ktv_require_invite_tip') }}
    .p.gap-top.small
      | {{ $t('setting__ktv_address') }}
      span.select {{ addressText }}
    .p.small(v-if="ktv.status.message") {{ ktv.status.message }}
    .p
      .p.small {{ $t('setting__ktv_port') }}
      div
        base-input.gap-left(:class="$style.portInput" :model-value="appSetting['ktv.port']" type="number" :placeholder="$t('setting__ktv_port_tip')" @update:model-value="setPort")
    .p.gap-top
      base-btn(min @click="openKtvPage") {{ $t('setting__ktv_open_page') }}
    .p.gap-top(v-if="ktv.status.qr")
      img(:class="$style.qr" :src="ktv.status.qr" alt="KTV QR")
      .p.small {{ ktv.status.url }}
</template>

<script>
import { computed } from '@common/utils/vueTools'
import { ktv } from '@renderer/store/ktv'
import { appSetting, updateSetting } from '@renderer/store/setting'
import { debounce } from '@common/utils'
import { useRouter } from '@common/utils/vueRouter'

export default {
  name: 'SettingKTV',
  setup() {
    const router = useRouter()
    const setPort = debounce(port => {
      updateSetting({ 'ktv.port': port.trim() })
    }, 500)

    const addressText = computed(() => {
      if (!ktv.status.address.length) return '-'
      return ktv.status.address.map(ip => `${ip}:${ktv.status.port}`).join(' / ')
    })

    const openKtvPage = () => {
      void router.push('/ktv')
    }

    return {
      appSetting,
      updateSetting,
      ktv,
      openKtvPage,
      addressText,
      setPort,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.portInput[disabled] {
  opacity: .8 !important;
}
.qr {
  width: 140px;
  height: 140px;
  border-radius: 8px;
  background-color: #fff;
}
</style>
