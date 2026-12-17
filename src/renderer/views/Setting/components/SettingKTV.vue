<template lang="pug">
dt#ktv {{ $t('setting__ktv') }}
dd.gap-top
  div
    .p
      base-checkbox(id="setting_ktv_enable" :model-value="appSetting['ktv.enable']" :label="$t('setting__ktv_enable')" @update:model-value="updateSetting({ 'ktv.enable': $event })")
    .p.gap-top
      base-checkbox(id="setting_ktv_bind_lan" :model-value="appSetting['ktv.bindLan']" :label="$t('setting__ktv_bind_lan')" @update:model-value="updateSetting({ 'ktv.bindLan': $event })")
    .p.gap-top
      .p.small {{ $t('setting__ktv_playback_channel') }}
      div
        base-btn.gap-left(min :outline="playbackOwner !== 'desktop'" :disabled="!ktv.status.status" @click="setPlaybackOwner('desktop')") {{ $t('setting__ktv_playback_channel_desktop') }}
        base-btn.gap-left(min :outline="playbackOwner !== 'both'" :disabled="!ktv.status.status" @click="setPlaybackOwner('both')") {{ $t('setting__ktv_playback_channel_both') }}
        base-btn.gap-left(min :outline="playbackOwner !== 'browser'" :disabled="!ktv.status.status" @click="setPlaybackOwner('browser')") {{ $t('setting__ktv_playback_channel_browser') }}
      .p.small(v-if="!ktv.status.status") {{ $t('setting__ktv_playback_channel_disabled') }}
      .p.small {{ $t('setting__ktv_playback_channel_hint') }}
    .p.gap-top(v-if="playbackOwner !== 'browser'")
      .p.small {{ $t('setting__ktv_output_device') }}
      div
        base-selection.gap-left(v-model="mediaDeviceId" :class="$style.deviceSelect" :list="mediaDevices" item-key="deviceId" item-name="label" @change="handleMediaDeviceChange")
    .p.small(v-else) {{ $t('setting__ktv_browser_device_hint') }}
    .p.gap-top
      base-checkbox(id="setting_ktv_require_invite" :model-value="appSetting['ktv.requireInvite']" :label="$t('setting__ktv_require_invite')" @update:model-value="updateSetting({ 'ktv.requireInvite': $event })")
    .p.small {{ $t('setting__ktv_require_invite_tip') }}
    .p.gap-top
      base-checkbox(id="setting_ktv_countdown" :model-value="appSetting['ktv.countdown']" :label="$t('setting__ktv_countdown')" @update:model-value="updateSetting({ 'ktv.countdown': $event })")
    .p.small {{ $t('setting__ktv_countdown_tip') }}
    .p.gap-top
      base-checkbox(id="setting_ktv_scoring" :model-value="appSetting['ktv.scoring']" :label="$t('setting__ktv_scoring')" @update:model-value="updateSetting({ 'ktv.scoring': $event })")
    .p.small {{ $t('setting__ktv_scoring_tip') }}
    .p.gap-top
      .p.small {{ $t('setting__ktv_mic_device') }}
      div
        base-selection.gap-left(:class="$style.deviceSelect" :model-value="micDeviceId" :list="micDevices" item-key="deviceId" item-name="label" @change="setMicDeviceId")
    .p.small {{ $t('setting__ktv_mic_device_hint') }}
    .p.gap-top.small
      | {{ $t('setting__ktv_address') }}
      span.select {{ addressText }}
    .p.small(v-if="ktv.status.message") {{ ktv.status.message }}
    .p
      .p.small {{ $t('setting__ktv_port') }}
      div
        base-input.gap-left(:class="$style.portInput" :model-value="appSetting['ktv.port']" type="number" :placeholder="$t('setting__ktv_port_tip')" @update:model-value="setPort")
    .p.gap-top
      .p.small {{ $t('setting__ktv_public_host') }}
      div
        base-input.gap-left(:class="$style.hostInput" :model-value="appSetting['ktv.publicHost']" :placeholder="$t('setting__ktv_public_host_tip')" @update:model-value="setPublicHost")
    .p.small {{ $t('setting__ktv_public_host_hint') }}
    .p.gap-top
      .p.small HTTPS 证书
      div
        base-btn.gap-left(min :outline="httpsCertMode !== 'selfsigned'" @click="setHttpsCertMode('selfsigned')") 自动生成自签证书
        base-btn.gap-left(min :outline="httpsCertMode !== 'custom'" @click="setHttpsCertMode('custom')") 使用自定义证书
      .p.small(v-show="httpsCertMode === 'selfsigned'") 自动生成本地根 CA 与服务端证书；手机扫描 KTV 页「安装证书」二维码安装并信任后即可使用麦克风。
      div(v-show="httpsCertMode !== 'selfsigned'")
        .p.small 证书文件（PEM，可包含完整证书链）
        div
          base-input.gap-left(:class="$style.hostInput" :model-value="appSetting['ktv.httpsCertPath']" placeholder="例如 C:/certs/fullchain.pem" @update:model-value="setHttpsCertPath")
          base-btn.gap-left(min @click="selectHttpsCert") 选择文件
        .p.small 私钥文件（PEM）
        div
          base-input.gap-left(:class="$style.hostInput" :model-value="appSetting['ktv.httpsKeyPath']" placeholder="例如 C:/certs/privkey.pem" @update:model-value="setHttpsKeyPath")
          base-btn.gap-left(min @click="selectHttpsKey") 选择文件
        .p.small 修改后会自动重启 K歌 服务；需配合「对外域名/公网地址」使用 https:// 且域名与证书一致，并确保路由器与防火墙已放通端口。
      .p.small 当前证书：{{ certSummary }}
      .p.small(v-show="!!ktv.status.certWarning" :class="$style.certWarning") 提示：{{ ktv.status.certWarning }}
    .p.gap-top
      .p.small {{ $t('setting__ktv_max_per_member') }}
      div
        base-input.gap-left(:class="$style.numInput" :model-value="appSetting['ktv.maxPerMember']" type="number" :placeholder="$t('setting__ktv_max_per_member_tip')" @update:model-value="setMaxPerMember")
    .p.small {{ $t('setting__ktv_max_per_member_hint') }}
    .p.gap-top
      base-btn(min @click="openKtvPage") {{ $t('setting__ktv_open_page') }}
    .p.gap-top(v-if="ktv.status.qr")
      img(:class="$style.qr" :src="ktv.status.qr" alt="KTV QR")
      .p.small {{ ktv.status.url }}
</template>

<script>
import { computed, ref, onBeforeUnmount, watch } from '@common/utils/vueTools'
import { ktv } from '@renderer/store/ktv'
import { appSetting, updateSetting } from '@renderer/store/setting'
import { debounce } from '@common/utils'
import { useRouter } from '@common/utils/vueRouter'
import { sendKtvAction, showSelectDialog } from '@renderer/utils/ipc'

export default {
  name: 'SettingKTV',
  setup() {
    const router = useRouter()
    const setPort = debounce(port => {
      updateSetting({ 'ktv.port': port.trim() })
    }, 500)
    const setPublicHost = debounce(host => {
      updateSetting({ 'ktv.publicHost': host.trim() })
    }, 500)
    const setMaxPerMember = debounce(value => {
      const num = Math.max(0, Math.floor(Number(value) || 0))
      updateSetting({ 'ktv.maxPerMember': num })
    }, 500)

    // HTTPS 证书配置：自动自签 / 自定义证书与私钥文件
    const httpsCertMode = ref(appSetting['ktv.httpsCertMode'] === 'custom' ? 'custom' : 'selfsigned')
    watch(() => appSetting['ktv.httpsCertMode'], val => {
      httpsCertMode.value = val === 'custom' ? 'custom' : 'selfsigned'
    })
    const setHttpsCertMode = (mode) => {
      if (httpsCertMode.value === mode) return
      updateSetting({ 'ktv.httpsCertMode': mode })
    }
    const setHttpsCertPath = debounce(value => {
      updateSetting({ 'ktv.httpsCertPath': String(value ?? '').trim() })
    }, 800)
    const setHttpsKeyPath = debounce(value => {
      updateSetting({ 'ktv.httpsKeyPath': String(value ?? '').trim() })
    }, 800)
    const selectHttpsFile = (key) => {
      void showSelectDialog({
        title: key === 'ktv.httpsCertPath' ? '选择 HTTPS 证书文件' : '选择 HTTPS 私钥文件',
        defaultPath: appSetting[key] || undefined,
        properties: ['openFile'],
        filters: [
          { name: 'PEM 证书 / 私钥', extensions: ['pem', 'crt', 'cer', 'key', 'txt'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      }).then(result => {
        if (result.canceled || !result.filePaths?.length) return
        updateSetting({ [key]: result.filePaths[0] })
      }).catch(() => {})
    }
    const selectHttpsCert = () => { selectHttpsFile('ktv.httpsCertPath') }
    const selectHttpsKey = () => { selectHttpsFile('ktv.httpsKeyPath') }
    const certSummary = computed(() => {
      if (!ktv.status.status) return ktv.status.message || 'K歌服务未启动'
      if (!ktv.status.certFingerprint) return '未就绪'
      const modeText = ktv.status.certMode === 'custom' ? '自定义证书' : '自签证书'
      const expire = ktv.status.certValidTo ? `，有效期至 ${new Date(ktv.status.certValidTo).toLocaleDateString()}` : ''
      const issuer = ktv.status.certIssuer ? `（颁发者 ${ktv.status.certIssuer}）` : ''
      return `${modeText}：${ktv.status.certSubject || '未知主题'}${issuer}${expire}`
    })
    // 进入设置页时刷新一次状态，保证证书信息是最新的
    void sendKtvAction('status').then((status) => {
      if (status) Object.assign(ktv.status, status)
    }).catch(() => {})

    // 麦克风输入设备列表（需先授予麦克风权限才能拿到设备名）
    const micDevices = ref([])
    const micDeviceId = ref(appSetting['ktv.micDeviceId'])
    const getMicDevices = async() => {
      const list = [{ deviceId: '', label: '系统默认' }]
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        devices.filter(device => device.kind === 'audioinput').forEach((device, index) => {
          list.push({ deviceId: device.deviceId, label: device.label || `麦克风 ${index + 1}` })
        })
      } catch {
        // 枚举失败时仅保留「系统默认」
      }
      micDevices.value = list
    }
    void getMicDevices()
    navigator.mediaDevices.addEventListener('devicechange', getMicDevices)

    // 发声渠道与电脑输出设备
    const playbackOwner = computed(() => ktv.session?.playbackOwner ?? 'desktop')
    const refreshSession = () => {
      if (!ktv.status.status) return
      void sendKtvAction('session').then(session => {
        if (session) ktv.session = session
      }).catch(() => {})
    }
    refreshSession()
    watch(() => ktv.status.status, running => {
      if (running) refreshSession()
    })
    const setPlaybackOwner = (owner) => {
      if (!ktv.status.status) return
      void sendKtvAction('setPlaybackOwner', { owner }).catch(() => {})
    }
    const mediaDevices = ref([])
    const mediaDeviceId = ref(appSetting['player.mediaDeviceId'] || 'default')
    const loadOutputDevices = async() => {
      let list = []
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        list = devices
          .filter(device => device.kind === 'audiooutput')
          .map((device, index) => ({
            deviceId: device.deviceId,
            label: device.label || (device.deviceId === 'default' ? '系统默认' : `输出设备 ${index + 1}`),
          }))
      } catch {}
      if (!list.some(item => item.deviceId === 'default')) list.unshift({ deviceId: 'default', label: '系统默认' })
      const current = appSetting['player.mediaDeviceId']
      if (current && !list.some(item => item.deviceId === current)) list.push({ deviceId: current, label: '当前设备（可能已断开）' })
      mediaDevices.value = list
    }
    void loadOutputDevices()
    navigator.mediaDevices.addEventListener('devicechange', loadOutputDevices)
    watch(() => appSetting['player.mediaDeviceId'], val => {
      mediaDeviceId.value = val
    })
    const handleMediaDeviceChange = () => {
      updateSetting({ 'player.mediaDeviceId': mediaDeviceId.value })
    }

    onBeforeUnmount(() => {
      navigator.mediaDevices.removeEventListener('devicechange', getMicDevices)
      navigator.mediaDevices.removeEventListener('devicechange', loadOutputDevices)
    })

    const setMicDeviceId = (deviceId) => {
      micDeviceId.value = deviceId
      updateSetting({ 'ktv.micDeviceId': deviceId })
    }
    watch(() => appSetting['ktv.micDeviceId'], val => {
      micDeviceId.value = val
    })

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
      setPublicHost,
      httpsCertMode,
      setHttpsCertMode,
      setHttpsCertPath,
      setHttpsKeyPath,
      selectHttpsCert,
      selectHttpsKey,
      certSummary,
      setMaxPerMember,
      micDevices,
      micDeviceId,
      setMicDeviceId,
      playbackOwner,
      setPlaybackOwner,
      mediaDevices,
      mediaDeviceId,
      handleMediaDeviceChange,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.portInput[disabled] {
  opacity: .8 !important;
}
.certWarning {
  color: #e6a23c;
}
.hostInput {
  width: 260px;
}
.numInput {
  width: 120px;
}
.deviceSelect {
  width: 200px;
}
.qr {
  width: 140px;
  height: 140px;
  border-radius: 8px;
  background-color: #fff;
}
</style>
