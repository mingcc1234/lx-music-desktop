<template>
  <div :class="[$style.toolbar, { [$style.fullscreen]: isFullscreen }, appSetting['common.controlBtnPosition'] == 'left' ? $style.controlBtnLeft : $style.controlBtnRight]">
    <SearchInput />
    <div :class="$style.rightArea">
      <button
        type="button"
        :class="[$style.modeBtn, { [$style.modeBtnActive]: isKtvMode }]"
        :aria-label="isKtvMode ? $t('ktv_mode_tip_to_listen') : $t('ktv_mode_tip_to_ktv')"
        @click="toggleKtvMode"
      >
        <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24" space="preserve">
          <use :xlink:href="isKtvMode ? '#icon-audio-wave' : '#icon-sound'" />
        </svg>
        <span>{{ isKtvMode ? $t('ktv_mode_ktv') : $t('ktv_mode_listen') }}</span>
      </button>
      <div v-if="appSetting['common.controlBtnPosition'] == 'left'" :class="$style.logo">L X</div>
      <ControlBtns v-else />
    </div>
  </div>
</template>

<script setup>
import { computed, ref, watch } from '@common/utils/vueTools'
import { useRoute, useRouter } from '@common/utils/vueRouter'
import { isFullscreen } from '@renderer/store'
import { appSetting, updateSetting } from '@renderer/store/setting'
import { playMusicInfo } from '@renderer/store/player/state'
import { setPlayMusicInfo } from '@renderer/store/player/action'
import { ktv } from '@renderer/store/ktv'
import { sendKtvAction } from '@renderer/utils/ipc'
import { saveListenPlaybackSnapshot, stop } from '@renderer/core/player'
import ControlBtns from './ControlBtns.vue'
import SearchInput from './SearchInput.vue'

const route = useRoute()
const router = useRouter()

// 听歌模式即普通播放器模式；K歌模式以 K歌服务开启为准
const isKtvMode = computed(() => appSetting['ktv.enable'])
const lastListenPath = ref('/search')
const pendingKtvStart = ref(false)
watch(() => route.fullPath, (path) => {
  if (route.path && route.path != '/ktv') lastListenPath.value = path
}, { immediate: true })

const toggleKtvMode = () => {
  if (isKtvMode.value) {
    pendingKtvStart.value = false
    updateSetting({ 'ktv.enable': false })
    if (route.path == '/ktv') void router.push(lastListenPath.value)
    return
  }
  // 记录听歌模式当前歌曲与播放列表，切回听歌模式时按原状态恢复
  saveListenPlaybackSnapshot()
  if (playMusicInfo.musicInfo) stop()
  pendingKtvStart.value = true
  updateSetting({ 'ktv.enable': true })
  void router.push('/ktv')
}

// 进入 K歌模式后同步歌曲：K歌列表有歌则开唱，列表为空则清空播放器里的听歌歌曲
watch([() => ktv.status.status, () => ktv.session], () => {
  if (!pendingKtvStart.value || !isKtvMode.value) return
  const session = ktv.session
  if (!ktv.status.status || !session) return
  pendingKtvStart.value = false
  if (session.nowPlaying) return
  if (session.queue.length) {
    void sendKtvAction('control', { action: 'play' }).catch(() => {})
    return
  }
  if (playMusicInfo.musicInfo) {
    stop()
    setPlayMusicInfo(null, null)
  }
})

// 浏览器发声时主机不会收到 K歌播放请求，这里同步播放器显示的当前 K歌歌曲
watch([() => ktv.session?.nowPlaying, () => ktv.session?.playbackOwner, () => ktv.hostPlaying], ([nowPlaying, playbackOwner, hostPlaying]) => {
  if (!isKtvMode.value || hostPlaying) return
  if (playbackOwner != 'browser' || !nowPlaying) return
  if (playMusicInfo.musicInfo?.id == nowPlaying.musicInfo.id) return
  setPlayMusicInfo(null, nowPlaying.musicInfo, true)
})
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.toolbar {
  display: flex;
  height: @height-toolbar;
  align-items: center;
  justify-content: space-between;
  padding-left: 15px;
  -webkit-app-region: drag;
  z-index: 2;

  &.fullscreen {
    -webkit-app-region: no-drag;
    .logo {
      display: none;
    }
  }

  &.controlBtnLeft {
    .control {
      display: none;
    }
  }
  &.controlBtnRight {
    justify-content: space-between;
  }
}

.rightArea {
  flex: none;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
}
.toolbar.fullscreen .rightArea {
  padding-right: 12px;
}
.modeBtn {
  -webkit-app-region: no-drag;
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: 15px;
  border: 1px solid var(--color-primary-light-500-alpha-700);
  background-color: var(--color-primary-light-300-alpha-700);
  color: var(--color-font);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: background-color @transition-fast, border-color @transition-fast, color @transition-fast, opacity @transition-fast;

  svg {
    flex: none;
    width: 15px;
    height: 15px;
    fill: currentColor;
  }
  &:hover {
    background-color: var(--color-primary-light-400-alpha-700);
  }
  &:active {
    opacity: .75;
  }
}
.modeBtnActive {
  border-color: var(--color-primary);
  background-color: var(--color-primary);
  color: #fff;

  &:hover {
    background-color: var(--color-primary-dark-100);
  }
}

.logo {
  box-sizing: border-box;
  padding: 0 @height-toolbar * .4;
  height: @height-toolbar;
  color: var(--color-primary);
  flex: none;
  text-align: center;
  line-height: @height-toolbar;
  font-weight: bold;
  // -webkit-app-region: no-drag;
}

</style>
