<template>
  <div :class="$style.ktv">
    <div :class="$style.header">
      <h2 :class="$style.title">{{ $t('ktv') }}</h2>
      <div :class="$style.headerActions">
        <span v-if="copyTip" :class="$style.headerTip">{{ copyTip }}</span>
        <base-btn v-if="ktv.status.status" min @click="handleDiagnose">自检</base-btn>
        <base-btn min @click="refreshStatus">刷新二维码</base-btn>
      </div>
    </div>

    <div v-if="!appSetting['ktv.enable']" :class="$style.empty">
      <p>K歌服务未开启</p>
      <base-btn @click="openSetting">去设置里开启</base-btn>
    </div>

    <div v-else-if="!ktv.status.status" :class="$style.empty">
      <p>K歌服务未启动</p>
      <p v-if="ktv.status.message" :class="$style.error">{{ ktv.status.message }}</p>
      <base-btn @click="refreshStatus">重试</base-btn>
    </div>

    <div v-else :class="$style.body">
      <div :class="$style.left">
        <div :class="$style.card">
          <p :class="$style.cardTitle">手机扫码或输入地址点歌</p>
          <img :class="$style.qr" :src="ktv.status.qr" alt="KTV QR" />
          <p :class="$style.url">{{ ktv.status.fixedUrl }}</p>
          <p :class="$style.tip">同一 Wi-Fi 下，手机浏览器直接打开上方地址就能进入；建议收藏，以后不用再扫码</p>
          <div :class="$style.screenActions">
            <base-btn min @click="copyFixedUrl">复制点歌地址</base-btn>
          </div>
          <p v-if="fixedCopyTip" :class="$style.copyTip">{{ fixedCopyTip }}</p>
        </div>

        <div :class="$style.card">
          <p :class="$style.cardTitle">电视 / 投影大屏</p>
          <p :class="$style.tip">在电视或投影仪的浏览器里打开下面地址，就能看到逐字歌词和待机二维码</p>
          <p :class="$style.url">{{ ktv.status.screenUrl }}</p>
          <div :class="$style.screenActions">
            <base-btn min @click="copyScreenUrl">复制投屏地址</base-btn>
            <base-btn min outline @click="openScreen">在新窗口预览</base-btn>
          </div>
        </div>
      </div>

      <div :class="$style.right">
        <div :class="$style.card">
          <p :class="$style.cardTitle">正在演唱</p>
          <template v-if="nowPlaying">
            <p :class="$style.songName">{{ nowPlaying.musicInfo.name }}</p>
            <p :class="$style.singer">{{ nowPlaying.musicInfo.singer }}</p>
            <p :class="$style.by">点歌：{{ nowPlaying.requestedBy }}</p>
            <p v-if="nextSong" :class="$style.next">下一首：{{ nextSong.musicInfo.name }}<template v-if="nextSong.musicInfo.singer"> · {{ nextSong.musicInfo.singer }}</template></p>
            <div :class="$style.progressBar">
              <div :class="$style.progressInner" :style="{ width: progressPercent }" />
            </div>
            <p :class="$style.time">{{ formatTime(state.progress) }} / {{ formatTime(state.duration) }}</p>
            <div :class="$style.controls">
              <base-btn min @click="control('play')">播放</base-btn>
              <base-btn min @click="control('pause')">暂停</base-btn>
              <base-btn min @click="control('replay')">重唱</base-btn>
              <base-btn min @click="control('next')">切歌</base-btn>
              <base-btn min outline @click="cycleVocalMode">{{ vocalModeText }}</base-btn>
            </div>
            <p v-if="ktv.session?.lastScore" :class="$style.score">上一首娱乐评分：{{ ktv.session.lastScore.score }} 分（非专业评判）</p>
          </template>
          <p v-else :class="$style.tip">队列空闲，用手机点一首歌吧</p>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">发声渠道</p>
            <span :class="$style.channelState">{{ playbackOwner === 'browser' ? '浏览器播放' : playbackOwner === 'both' ? '电脑 + 浏览器同时播放' : '电脑播放' }}</span>
          </div>
          <div :class="$style.channelActions">
            <base-btn min :outline="playbackOwner !== 'desktop'" @click="setPlaybackOwner('desktop')">仅电脑</base-btn>
            <base-btn min :outline="playbackOwner !== 'both'" @click="setPlaybackOwner('both')">同时发声</base-btn>
            <base-btn min :outline="playbackOwner !== 'browser'" @click="setPlaybackOwner('browser')">仅浏览器</base-btn>
          </div>
          <div v-if="playbackOwner !== 'browser'" :class="$style.deviceRow">
            <span :class="$style.deviceLabel">电脑输出设备</span>
            <base-selection v-model="mediaDeviceId" :class="$style.deviceSelect" :list="mediaDevices" item-key="deviceId" item-name="label" @change="handleMediaDeviceChange" />
          </div>
          <p v-if="playbackOwner === 'browser'" :class="$style.channelTip">浏览器发声由大屏或手机浏览器页面播放；可在对应页面选择浏览器输出设备。若大屏被拦截自动播放，请在大屏页点右上角「本屏出声」。</p>
          <p v-else-if="playbackOwner === 'both'" :class="$style.channelTip">电脑与大屏浏览器同时发声：两路各自解码同一首歌，不用传输音频流，延迟最低；大屏页右上角可切回仅电脑或选择本屏输出设备。</p>
          <p v-else :class="$style.channelTip">电脑发声由本程序通过电脑输出设备播放；浏览器发声由大屏或手机浏览器页面播放。</p>
          <p v-if="channelTip" :class="$style.copyTip">{{ channelTip }}</p>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">已点队列（{{ queue.length }}）</p>
            <base-btn v-if="queue.length" min outline @click="clearQueue">清空队列</base-btn>
          </div>
          <p v-if="!queue.length" :class="$style.tip">还没有人点歌</p>
          <ul :class="$style.queue">
            <li v-for="(item, index) in queue" :key="item.queueId" :class="$style.queueItem">
              <span :class="$style.index">{{ index + 1 }}</span>
              <span :class="$style.queueName">
                {{ item.musicInfo.name }}
                <span :class="$style.queueSinger"> - {{ item.musicInfo.singer }}</span>
              </span>
              <span :class="$style.queueBy">{{ item.requestedBy }}</span>
              <span :class="$style.queueActions">
                <base-btn v-if="index > 0" min outline @click="moveTop(item)">置顶</base-btn>
                <base-btn min outline @click="remove(item)">删除</base-btn>
              </span>
            </li>
          </ul>
        </div>

        <div :class="$style.card">
          <p :class="$style.cardTitle">已唱历史（最近 {{ history.length }} 首）</p>
          <p v-if="!history.length" :class="$style.tip">还没有唱完的歌</p>
          <ul :class="$style.queue">
            <li v-for="item in history" :key="item.historyId" :class="$style.queueItem">
              <span :class="$style.queueName">
                {{ item.musicInfo.name }}
                <span :class="$style.queueSinger"> - {{ item.musicInfo.singer }}</span>
              </span>
              <span :class="$style.queueBy">{{ item.requestedBy }}</span>
              <span :class="$style.queueActions">
                <base-btn min outline @click="queueAgain(item)">再来一次</base-btn>
              </span>
            </li>
          </ul>
        </div>

        <div v-if="ktv.diagnose" :class="$style.card">
          <p :class="$style.cardTitle">设备自检</p>
          <ul :class="$style.diagnose">
            <li v-for="item in ktv.diagnose.items" :key="item.id" :class="$style.diagnoseItem">
              <span :class="[$style.badge, $style['badge-' + item.status]]">{{ statusText(item.status) }}</span>
              <span :class="$style.diagnoseLabel">{{ item.label }}</span>
              <span :class="$style.diagnoseDetail">{{ item.detail }}</span>
              <span v-if="item.suggestion" :class="$style.diagnoseSuggestion">下一步：{{ item.suggestion }}</span>
            </li>
          </ul>
          <div :class="$style.diagnoseActions">
            <base-btn min @click="copyDiagnose">复制自检报告</base-btn>
            <span v-if="diagnoseTip" :class="$style.copyTip">{{ diagnoseTip }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import { computed, ref, watch, onMounted, onBeforeUnmount } from '@common/utils/vueTools'
import { appSetting, updateSetting } from '@renderer/store/setting'
import { ktv } from '@renderer/store/ktv'
import { sendKtvAction } from '@renderer/utils/ipc'
import { useRouter } from '@common/utils/vueRouter'

export default {
  name: 'Ktv',
  setup() {
    const router = useRouter()
    let refreshTimer = null

    const state = computed(() => ktv.session?.state ?? {
      status: 'stoped',
      progress: 0,
      duration: 0,
      media: null,
      volume: 0,
      mute: false,
    })
    const nowPlaying = computed(() => ktv.session?.nowPlaying ?? null)
    const queue = computed(() => ktv.session?.queue ?? [])
    const history = computed(() => ktv.session?.history ?? [])
    const nextSong = computed(() => queue.value[0] ?? null)
    const copyTip = ref('')
    const fixedCopyTip = ref('')
    const diagnoseTip = ref('')
    const progressPercent = computed(() => {
      const duration = state.value.duration
      if (!duration) return '0%'
      const percent = Math.min(100, Math.max(0, state.value.progress / duration * 100))
      return `${percent.toFixed(1)}%`
    })

    const playbackOwner = computed(() => ktv.session?.playbackOwner ?? 'desktop')
    const channelTip = ref('')
    const setPlaybackOwner = (owner) => {
      if (playbackOwner.value === owner) return
      void sendKtvAction('setPlaybackOwner', { owner }).then(result => {
        if (result && result.ok === false) {
          channelTip.value = result.message || '切换发声渠道失败'
          return
        }
        if (owner === 'browser') {
          channelTip.value = '已切换为浏览器发声：请确保大屏页已打开，或在手机遥控里选择「本机浏览器发声」'
        } else if (owner === 'both') {
          channelTip.value = '已切换为电脑 + 大屏同时发声：两路各自播放同一首歌，延迟最低'
        } else {
          channelTip.value = '已切换为电脑发声'
        }
      }).catch(err => {
        channelTip.value = err?.message || '切换发声渠道失败'
      })
    }

    // 电脑输出设备列表与当前选择
    const mediaDevices = ref([])
    const mediaDeviceId = ref(appSetting['player.mediaDeviceId'] || 'default')
    const loadMediaDevices = async() => {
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
    void loadMediaDevices()
    navigator.mediaDevices?.addEventListener('devicechange', loadMediaDevices)
    watch(() => appSetting['player.mediaDeviceId'], val => {
      mediaDeviceId.value = val
    })
    const handleMediaDeviceChange = () => {
      updateSetting({ 'player.mediaDeviceId': mediaDeviceId.value })
      channelTip.value = '已切换电脑输出设备'
    }

    const refreshStatus = () => {
      void sendKtvAction('status').then(status => {
        Object.assign(ktv.status, status)
      })
    }
    const refreshSession = () => {
      void sendKtvAction('session').then(session => {
        ktv.session = session
      })
    }
    const openSetting = () => {
      void router.push({ path: '/setting', query: { name: 'SettingKTV' } })
    }
    const control = (action) => {
      void sendKtvAction('control', { action })
    }
    // 演唱声态：原唱 → 伴唱 → 导唱 循环切换（G4 大屏/键盘切伴奏的桌面等价入口）
    const vocalModeText = computed(() => {
      switch (ktv.session?.vocalMode) {
        case 'original': return '原唱'
        case 'guide': return '导唱'
        default: return '伴唱'
      }
    })
    const cycleVocalMode = () => {
      const current = ktv.session?.vocalMode ?? 'cut'
      const order = ['original', 'cut', 'guide']
      const next = order[(order.indexOf(current) + 1) % order.length]
      void sendKtvAction('control', { action: 'vocalMode', value: next })
    }
    // 本地键盘操作：仅当 K歌页面挂载时生效，不注册全局热键；mod+ 组合键交给全局热键处理
    const handleKeydown = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const tag = event.target?.tagName
      if (tag == 'INPUT' || tag == 'TEXTAREA' || tag == 'SELECT') return
      let action = ''
      switch (event.code) {
        case 'Space':
          if (tag == 'BUTTON') return
          action = state.value.status == 'playing' ? 'pause' : 'play'
          break
        case 'ArrowRight': action = 'next'; break
        case 'ArrowLeft':
        case 'Enter': action = 'replay'; break
        case 'KeyV': cycleVocalMode(); return
        default: return
      }
      event.preventDefault()
      control(action)
    }
    const moveTop = (item) => {
      void sendKtvAction('queueTop', { queueId: item.queueId })
    }
    const remove = (item) => {
      void sendKtvAction('queueRemove', { queueId: item.queueId })
    }
    const clearQueue = () => {
      void sendKtvAction('queueClear').then(result => {
        copyTip.value = result?.message ?? ''
      })
    }
    const queueAgain = (item) => {
      void sendKtvAction('queueAdd', { musicInfo: item.musicInfo, requestedBy: item.requestedBy }).then(result => {
        copyTip.value = result?.message ?? ''
      })
    }
    const copyFixedUrl = async() => {
      try {
        await navigator.clipboard.writeText(ktv.status.fixedUrl)
        fixedCopyTip.value = '点歌地址已复制，手机收藏后长期可用'
      } catch {
        fixedCopyTip.value = '复制失败，请手动选择地址复制'
      }
    }
    const copyScreenUrl = async() => {
      try {
        await navigator.clipboard.writeText(ktv.status.screenUrl)
        copyTip.value = '投屏地址已复制'
      } catch {
        copyTip.value = '复制失败，请手动选择地址复制'
      }
    }
    const openScreen = () => {
      window.open(ktv.status.screenUrl, '_blank')
    }
    const handleDiagnose = () => {
      ktv.diagnosing = true
      void sendKtvAction('diagnose').then(result => {
        ktv.diagnose = result
      }).finally(() => {
        ktv.diagnosing = false
      })
    }
    // 诊断导出：把自检结果拼成纯文本，便于复制粘贴给家人/反馈问题时使用
    const copyDiagnose = async() => {
      if (!ktv.diagnose) return
      const lines = [`K歌设备自检 ${new Date().toLocaleString()}`]
      for (const item of ktv.diagnose.items) {
        lines.push(`[${statusText(item.status)}] ${item.label}：${item.detail}${item.suggestion ? `（下一步：${item.suggestion}）` : ''}`)
      }
      try {
        await navigator.clipboard.writeText(lines.join('\n'))
        diagnoseTip.value = '自检报告已复制'
      } catch {
        diagnoseTip.value = '复制失败，请手动记录'
      }
      setTimeout(() => {
        diagnoseTip.value = ''
      }, 3000)
    }
    const formatTime = (time) => {
      if (!time || !Number.isFinite(time)) return '00:00'
      const total = Math.max(0, Math.floor(time))
      const minute = String(Math.floor(total / 60)).padStart(2, '0')
      const second = String(total % 60).padStart(2, '0')
      return `${minute}:${second}`
    }
    const statusText = (status) => {
      switch (status) {
        case 'ok': return '正常'
        case 'warn': return '注意'
        default: return '异常'
      }
    }

    onMounted(() => {
      refreshStatus()
      refreshSession()
      refreshTimer = setInterval(refreshStatus, 60000)
      window.addEventListener('keydown', handleKeydown)
    })
    onBeforeUnmount(() => {
      if (refreshTimer) clearInterval(refreshTimer)
      window.removeEventListener('keydown', handleKeydown)
      navigator.mediaDevices?.removeEventListener('devicechange', loadMediaDevices)
    })

    return {
      appSetting,
      ktv,
      state,
      nowPlaying,
      queue,
      history,
      nextSong,
      copyTip,
      fixedCopyTip,
      progressPercent,
      refreshStatus,
      openSetting,
      control,
      moveTop,
      remove,
      clearQueue,
      queueAgain,
      copyFixedUrl,
      copyScreenUrl,
      openScreen,
      handleDiagnose,
      copyDiagnose,
      diagnoseTip,
      formatTime,
      statusText,
      vocalModeText,
      cycleVocalMode,
      playbackOwner,
      channelTip,
      setPlaybackOwner,
      mediaDevices,
      mediaDeviceId,
      handleMediaDeviceChange,
    }
  },
}
</script>

<style lang="less" module>
.ktv {
  display: flex;
  flex-direction: column;
  height: 100%;
  padding: 16px 20px;
  box-sizing: border-box;
  overflow: hidden;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: none;
  margin-bottom: 12px;
}
.title {
  font-size: 18px;
  font-weight: 600;
}
.headerActions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.headerTip {
  font-size: 12px;
  opacity: .7;
}
.body {
  flex: auto;
  display: flex;
  gap: 16px;
  min-height: 0;
  overflow: hidden;
}
.left {
  flex: none;
  width: 260px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.right {
  flex: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: auto;
  min-width: 0;
}
.card {
  padding: 12px 14px;
  border-radius: 10px;
  background-color: var(--color-primary-light-300-alpha-700);
}
.left .card {
  text-align: center;
}
.cardTitle {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 10px;
  opacity: .9;
}
.cardHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;

  .cardTitle {
    margin-bottom: 0;
  }
}
.next {
  margin-top: 6px;
  font-size: 12px;
  opacity: .75;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.screenActions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.qr {
  width: 210px;
  height: 210px;
  border-radius: 8px;
  background-color: #fff;
}
.url {
  margin-top: 8px;
  font-size: 12px;
  word-break: break-all;
  opacity: .75;
}
.tip {
  margin-top: 8px;
  font-size: 12px;
  opacity: .6;
}
.error {
  color: #e46;
}
.empty {
  flex: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  opacity: .85;
}
.songName {
  font-size: 20px;
  font-weight: 600;
}
.singer {
  margin-top: 4px;
  opacity: .8;
}
.by {
  margin-top: 6px;
  font-size: 12px;
  opacity: .6;
}
.progressBar {
  margin-top: 12px;
  height: 6px;
  border-radius: 3px;
  background-color: var(--color-primary-light-500-alpha-700);
  overflow: hidden;
}
.progressInner {
  height: 100%;
  border-radius: 3px;
  background-color: var(--color-primary);
  transition: width .25s linear;
}
.time {
  margin-top: 6px;
  font-size: 12px;
  opacity: .7;
  text-align: right;
}
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.score {
  margin-top: 8px;
  font-size: 12px;
  opacity: .7;
}
.queue {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow: auto;
}
.queueItem {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 8px;
  background-color: var(--color-primary-light-400-alpha-700);
}
.index {
  flex: none;
  width: 22px;
  text-align: center;
  opacity: .6;
}
.queueName {
  flex: auto;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.queueSinger {
  opacity: .6;
}
.queueBy {
  flex: none;
  max-width: 120px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  opacity: .6;
}
.queueActions {
  flex: none;
  display: flex;
  gap: 6px;
}
.diagnose {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.diagnoseItem {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.badge {
  flex: none;
  padding: 1px 8px;
  border-radius: 10px;
  font-size: 12px;
  color: #fff;
}
.ok {
  background-color: #07c556;
}
.warn {
  background-color: #e6a23c;
}
.errorBadge {
  background-color: #e46;
}
.badge-ok {
  background-color: #07c556;
}
.badge-warn {
  background-color: #e6a23c;
}
.badge-error {
  background-color: #e46;
}
.diagnoseLabel {
  flex: none;
  font-weight: 600;
}
.diagnoseDetail {
  flex: auto;
  opacity: .8;
}
.diagnoseSuggestion {
  flex-basis: 100%;
  font-size: 12px;
  opacity: .7;
}
.diagnoseActions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}
.copyTip {
  font-size: 12px;
  opacity: .7;
}
.channelState {
  flex: none;
  font-size: 12px;
  opacity: .65;
}
.channelActions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.deviceRow {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}
.deviceLabel {
  flex: none;
  font-size: 12px;
  opacity: .7;
}
.deviceSelect {
  --selection-width: 220px;
}
.channelTip {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  opacity: .65;
}
</style>
