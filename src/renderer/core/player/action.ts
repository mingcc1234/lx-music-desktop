import { bindKtvStemTracks, isKtvStemPlaybackActive, isEmpty, setPause, setPlay, setResource, setStop } from '@renderer/plugins/player'
import { isPlay, playedList, playInfo, playMusicInfo, statusText, tempPlayList, musicInfo as _musicInfo } from '@renderer/store/player/state'
import {
  getList,
  clearPlayedList,
  clearTempPlayeList,
  setPlayMusicInfo,
  addPlayedList,
  setMusicInfo,
  setAllStatus,
  removeTempPlayList,
  setPlayListId,
  removePlayedList,
} from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { playProgress } from '@renderer/store/player/playProgress'
import { getMusicUrl, getPicPath, getLyricInfo } from '../music/index'
import { getPreparedStems, getCachedAudioUrl } from '../ktv/stems'
import { ktv } from '@renderer/store/ktv'
import { filterList } from './utils'
import { clearSongExcludedApis } from '../music/sourceSwitch'
import { requestMsg } from '@renderer/utils/message'
import { getRandom } from '@renderer/utils/index'
import { addListMusics, removeListMusics } from '@renderer/store/list/action'
import { loveList } from '@renderer/store/list/state'
import { addDislikeInfo } from '@renderer/core/dislikeList'
import { sendKtvAction, sendPlayerStatus } from '@renderer/utils/ipc'
// import { checkMusicFileAvailable } from '@renderer/utils/music'

let gettingUrlId = ''
let ktvNoticeTimer: NodeJS.Timeout | null = null
const showKtvNotice = (text: string) => {
  if (!text) return
  setAllStatus(text)
  if (ktvNoticeTimer) clearTimeout(ktvNoticeTimer)
  ktvNoticeTimer = setTimeout(() => {
    ktvNoticeTimer = null
    if (statusText.value == text) setAllStatus('')
  }, 3000)
}
// KTV 是否正在进行（有正在演唱或待唱歌曲）：此时软件内点歌不再抢占播放器
const isKtvEngaged = () => {
  if (!appSetting['ktv.enable']) return false
  const session = ktv.session
  return !!session && (!!session.nowPlaying || session.queue.length > 0)
}
const sendKtvControl = (action: string, value?: unknown) => {
  void sendKtvAction<any, LX.Ktv.ControlAction>('control', { action, value }).then((result) => {
    if (result && result.ok === false && result.message) showKtvNotice(result.message)
  }).catch((err: any) => {
    showKtvNotice(err?.message || 'K歌操作失败')
  })
}
const queueKtvSong = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem | null | undefined, top = false) => {
  if (!musicInfo) return
  const info = ('progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo) as LX.Music.MusicInfo
  if (!info?.id) return
  const plainInfo: LX.Music.MusicInfo = JSON.parse(JSON.stringify(info))
  void sendKtvAction<any, { musicInfo: LX.Music.MusicInfo, requestedBy?: string }>('queueAdd', {
    musicInfo: plainInfo,
    requestedBy: '电脑端',
  }).then(async(result) => {
    if (!result) return
    if (result.ok === false) {
      showKtvNotice(result.message || '点歌失败')
      return
    }
    if (top && result.queueId) {
      await sendKtvAction<any, { queueId: string }>('queueTop', { queueId: result.queueId })
      showKtvNotice(result.duplicated ? '已在队列中，已置顶' : '已点歌并置顶')
      return
    }
    showKtvNotice(result.duplicated ? (result.message || '这首歌已经在队列里了') : `已加入K歌队列：${info.name}`)
  }).catch((err: any) => {
    showKtvNotice(err?.message || '点歌失败')
  })
}
const createGettingUrlId = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem) => {
  const tInfo = 'progress' in musicInfo ? musicInfo.metadata.musicInfo.meta.toggleMusicInfo : musicInfo.meta.toggleMusicInfo
  return `${musicInfo.id}_${tInfo?.id ?? ''}`
}
const createDelayNextTimeout = (delay: number) => {
  let timeout: NodeJS.Timeout | null
  const clearDelayNextTimeout = () => {
    // console.log(this.timeout)
    if (timeout) {
      clearTimeout(timeout)
      timeout = null
    }
  }

  const addDelayNextTimeout = () => {
    clearDelayNextTimeout()
    timeout = setTimeout(() => {
      timeout = null
      if (window.lx.isPlayedStop) return
      console.warn('delay next timeout timeout', delay)
      void playNext(true)
    }, delay)
  }

  return {
    clearDelayNextTimeout,
    addDelayNextTimeout,
  }
}
const { addDelayNextTimeout, clearDelayNextTimeout } = createDelayNextTimeout(5000)
const { addDelayNextTimeout: addLoadTimeout, clearDelayNextTimeout: clearLoadTimeout } = createDelayNextTimeout(100000)

/**
 * 检查音乐信息是否已更改
 */
const diffCurrentMusicInfo = (curMusicInfo: LX.Music.MusicInfo | LX.Download.ListItem): boolean => {
  // return curMusicInfo !== playMusicInfo.musicInfo || isPlay.value
  return gettingUrlId != createGettingUrlId(curMusicInfo) || curMusicInfo.id != playMusicInfo.musicInfo?.id || isPlay.value
}

let cancelDelayRetry: (() => void) | null = null
const delayRetry = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false): Promise<string | null> => {
  // if (cancelDelayRetry) cancelDelayRetry()
  return new Promise<string | null>((resolve, reject) => {
    const time = getRandom(2, 6)
    setAllStatus(window.i18n.t('player__getting_url_delay_retry', { time }))
    const tiemout = setTimeout(() => {
      getMusicPlayUrl(musicInfo, isRefresh, true).then((result) => {
        cancelDelayRetry = null
        resolve(result)
      }).catch(async(err: any) => {
        cancelDelayRetry = null
        reject(err)
      })
    }, time * 1000)
    cancelDelayRetry = () => {
      clearTimeout(tiemout)
      cancelDelayRetry = null
      resolve(null)
    }
  })
}
const getMusicPlayUrl = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false, isRetryed = false): Promise<string | null> => {
  // this.musicInfo.url = await getMusicPlayUrl(targetSong, type)
  setAllStatus(window.i18n.t('player__getting_url'))
  if (appSetting['player.autoSkipOnError']) addLoadTimeout()

  // K歌本地已缓存的原曲音频优先直接播放，断网也能用
  if (!isRefresh && !('progress' in musicInfo)) {
    const cachedUrl = await getCachedAudioUrl(musicInfo)
    if (cachedUrl) {
      if (window.lx.isPlayedStop || diffCurrentMusicInfo(musicInfo)) return null
      return cachedUrl
    }
  }

  // const type = getPlayType(appSetting['player.highQuality'], musicInfo)
  let toggleMusicInfo = ('progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo).meta.toggleMusicInfo

  return (toggleMusicInfo ? getMusicUrl({
    musicInfo: toggleMusicInfo,
    isRefresh,
    allowToggleSource: false,
  }) : Promise.reject(new Error('not found'))).catch(async() => {
    return getMusicUrl({
      musicInfo,
      isRefresh,
      onToggleSource(mInfo) {
        if (diffCurrentMusicInfo(musicInfo)) return
        setAllStatus(window.i18n.t('toggle_source_try'))
      },
    })
  }).then(url => {
    if (window.lx.isPlayedStop || diffCurrentMusicInfo(musicInfo)) return null

    return url
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  }).catch(err => {
    // console.log('err', err.message)
    if (window.lx.isPlayedStop ||
      diffCurrentMusicInfo(musicInfo) ||
      err.message == requestMsg.cancelRequest) return null

    if (err.message == requestMsg.tooManyRequests) return delayRetry(musicInfo, isRefresh)

    if (!isRetryed) return getMusicPlayUrl(musicInfo, isRefresh, true)

    throw err
  })
}

export const setMusicUrl = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh?: boolean) => {
  // if (appSetting['player.autoSkipOnError']) addLoadTimeout()
  if (!diffCurrentMusicInfo(musicInfo)) return
  if (cancelDelayRetry) cancelDelayRetry()
  if (!isRefresh) clearSongExcludedApis(musicInfo.id)
  gettingUrlId = createGettingUrlId(musicInfo)
  // K歌伴唱/导唱且分轨已就绪：直接播放伴奏轨 + 人声轨，无需再取在线地址；原唱态仍用原曲
  const getStemsForPlayback = (info: LX.Music.MusicInfo | LX.Download.ListItem) => {
    if ('progress' in info) return null
    // 仅主机当前播放的确实是 KTV 当前歌曲时才使用分轨，避免普通播放误用已缓存伴奏轨
    if (!ktv.hostPlaying || ktv.session?.nowPlaying?.musicInfo.id != info.id) return null
    const mode = ktv.session?.vocalMode ?? 'original'
    if (mode == 'original') return null
    return getPreparedStems(info)
  }
  const preparedStems = getStemsForPlayback(musicInfo)
  if (preparedStems) {
    bindKtvStemTracks(preparedStems.urls)
    setResource(preparedStems.urls.instrumental)
    gettingUrlId = ''
    clearLoadTimeout()
    return
  }
  void getMusicPlayUrl(musicInfo, isRefresh).then((url) => {
    if (!url) return
    const stems = getStemsForPlayback(musicInfo)
    if (stems) {
      if (!isKtvStemPlaybackActive(stems.urls)) {
        bindKtvStemTracks(stems.urls)
        setResource(stems.urls.instrumental)
      }
    } else {
      bindKtvStemTracks(null)
      setResource(url)
    }
  }).catch((err: any) => {
    console.log(err)
    setAllStatus(err.message)
    window.app_event.error()
    if (appSetting['player.autoSkipOnError']) addDelayNextTimeout()
  }).finally(() => {
    if (musicInfo === playMusicInfo.musicInfo) {
      gettingUrlId = ''
      clearLoadTimeout()
    }
  })
}

// 恢复上次播放的状态
const handleRestorePlay = async(restorePlayInfo: LX.Player.SavedPlayInfo) => {
  const musicInfo = playMusicInfo.musicInfo
  if (!musicInfo) return

  setImmediate(() => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    window.app_event.setProgress(appSetting['player.isSavePlayTime'] ? restorePlayInfo.time : 0, restorePlayInfo.maxTime)
    window.app_event.pause()
  })


  void getPicPath({ musicInfo, listId: playMusicInfo.listId }).then((url: string) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id || url == _musicInfo.pic) return
    setMusicInfo({ pic: url })
    window.app_event.picUpdated()
  }).catch(_ => _)

  void getLyricInfo({ musicInfo }).then((lyricInfo) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    setMusicInfo({
      lrc: lyricInfo.lyric,
      tlrc: lyricInfo.tlyric,
      lxlrc: lyricInfo.lxlyric,
      rlrc: lyricInfo.rlyric,
      rawlrc: lyricInfo.rawlrcInfo.lyric,
    })
    window.app_event.lyricUpdated()
  }).catch((err) => {
    console.log(err)
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    setAllStatus(window.i18n.t('lyric__load_error'))
  })

  if (appSetting['player.togglePlayMethod'] == 'random' && !playMusicInfo.isTempPlay) addPlayedList({ ...playMusicInfo as LX.Player.PlayMusicInfo })
}


// 听歌模式播放状态快照：进入 K歌模式前保存，切回听歌模式时恢复对应歌单与歌曲
interface ListenPlaybackSnapshot {
  listId: string | null
  musicInfo: LX.Download.ListItem | LX.Music.MusicInfo
  isTempPlay: boolean
  playIndex: number
  playerListId: string | null
  playerPlayIndex: number
  playedList: LX.Player.PlayMusicInfo[]
  tempPlayList: LX.Player.PlayMusicInfo[]
  time: number
  maxTime: number
  wasPlaying: boolean
}
let listenPlaybackSnapshot: ListenPlaybackSnapshot | null = null

export const saveListenPlaybackSnapshot = () => {
  if (listenPlaybackSnapshot) return
  if (ktv.hostPlaying) return
  const currentMusicInfo = playMusicInfo.musicInfo
  if (!currentMusicInfo) return
  listenPlaybackSnapshot = {
    listId: playMusicInfo.listId,
    musicInfo: currentMusicInfo,
    isTempPlay: playMusicInfo.isTempPlay,
    playIndex: playInfo.playIndex,
    playerListId: playInfo.playerListId,
    playerPlayIndex: playInfo.playerPlayIndex,
    playedList: playedList.slice(),
    tempPlayList: tempPlayList.slice(),
    time: playProgress.nowPlayTime,
    maxTime: playProgress.maxPlayTime,
    wasPlaying: isPlay.value,
  }
}

// 恢复听歌模式的歌单与歌曲（无快照时返回 false）
export const restoreListenPlayback = (): boolean => {
  const snapshot = listenPlaybackSnapshot
  if (!snapshot) return false
  listenPlaybackSnapshot = null
  window.lx.restorePlayInfo = null

  playedList.splice(0, playedList.length, ...snapshot.playedList)
  tempPlayList.splice(0, tempPlayList.length, ...snapshot.tempPlayList)
  playInfo.playerListId = snapshot.playerListId
  playInfo.playerPlayIndex = snapshot.playerPlayIndex
  setPlayMusicInfo(snapshot.listId, snapshot.musicInfo, snapshot.isTempPlay)
  playInfo.playIndex = snapshot.playIndex
  playInfo.playerListId = snapshot.playerListId
  playInfo.playerPlayIndex = snapshot.playerPlayIndex

  // 先停掉当前可能仍在播放的 K歌音频/分轨，再恢复听歌模式
  setStop()
  if (!snapshot.wasPlaying) {
    // 恢复为暂停状态：复用启动恢复逻辑，只展示歌曲与进度，用户点播放时再加载音频
    window.lx.restorePlayInfo = {
      time: snapshot.time,
      maxTime: snapshot.maxTime,
      listId: snapshot.listId ?? '',
      index: snapshot.playIndex,
    }
    handlePlay(false)
  } else {
    handlePlay(false)
    const seekTime = appSetting['player.isSavePlayTime'] ? snapshot.time : 0
    setImmediate(() => {
      window.app_event.setProgress(seekTime, snapshot.maxTime)
    })
  }
  // handlePlay 可能因随机模式改动已播放列表，这里还原为快照中的状态
  playedList.splice(0, playedList.length, ...snapshot.playedList)
  tempPlayList.splice(0, tempPlayList.length, ...snapshot.tempPlayList)
  return true
}

// 处理音乐播放
const handlePlay = (isKtv = false) => {
  if (!isKtv) listenPlaybackSnapshot = null
  window.lx.isPlayedStop &&= false
  ktv.hostPlaying = isKtv
  sendPlayerStatus({ isKtv })

  resetRandomNextMusicInfo()
  // 启动恢复上次播放信息只作用于普通播放，避免 K歌首次点播放被恢复逻辑拦截
  if (!isKtv && window.lx.restorePlayInfo) {
    void handleRestorePlay(window.lx.restorePlayInfo)
    window.lx.restorePlayInfo = null
    return
  }
  const musicInfo = playMusicInfo.musicInfo

  if (!musicInfo) return

  setStop()
  window.app_event.pause()

  clearDelayNextTimeout()
  clearLoadTimeout()


  if (appSetting['player.togglePlayMethod'] == 'random' && !playMusicInfo.isTempPlay) addPlayedList({ ...(playMusicInfo as LX.Player.PlayMusicInfo) })

  setMusicUrl(musicInfo)

  void getPicPath({ musicInfo, listId: playMusicInfo.listId }).then((url: string) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id || url == _musicInfo.pic) return
    setMusicInfo({ pic: url })
    window.app_event.picUpdated()
  }).catch(_ => _)

  void getLyricInfo({ musicInfo }).then((lyricInfo) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    setMusicInfo({
      lrc: lyricInfo.lyric,
      tlrc: lyricInfo.tlyric,
      lxlrc: lyricInfo.lxlyric,
      rlrc: lyricInfo.rlyric,
      rawlrc: lyricInfo.rawlrcInfo.lyric,
    })
    window.app_event.lyricUpdated()
  }).catch((err) => {
    console.log(err)
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    setAllStatus(window.i18n.t('lyric__load_error'))
  })
}

/**
 * 播放列表内歌曲
 * @param listId 列表id
 * @param id 歌曲id
 */
export const playListById = (listId: string, id: string) => {
  const musicInfo = getList(listId).find(m => m.id == id)
  if (!musicInfo) return
  // K歌进行中：软件内点歌统一加入 KTV 队列，不直接抢占当前演唱
  if (isKtvEngaged()) {
    queueKtvSong(musicInfo)
    return
  }
  const prevListId = playInfo.playerListId
  setPlayListId(listId)
  // pause()
  setPlayMusicInfo(listId, musicInfo)
  if (appSetting['player.isAutoCleanPlayedList'] || prevListId != listId) clearPlayedList()
  clearTempPlayeList()
  handlePlay()
}

/**
 * 播放列表内歌曲
 * @param listId 列表id
 * @param index 播放的歌曲位置
 */
export const playList = (listId: string, index: number) => {
  const musicInfo = getList(listId)[index]
  // K歌进行中：软件内点歌统一加入 KTV 队列，不直接抢占当前演唱
  if (isKtvEngaged()) {
    queueKtvSong(musicInfo)
    return
  }
  const prevListId = playInfo.playerListId
  setPlayListId(listId)
  // pause()
  setPlayMusicInfo(listId, musicInfo)
  if (appSetting['player.isAutoCleanPlayedList'] || prevListId != listId) clearPlayedList()
  clearTempPlayeList()
  handlePlay()
}

/**
 * K歌：播放主进程点歌队列指定的曲目
 * 不写入已播放列表、不进用户歌单，退出后不影响原有播放列表
 */
export const playKtvMusic = (musicInfo: LX.Music.MusicInfo) => {
  window.lx.isPlayedStop = false
  window.lx.restorePlayInfo = null
  // K歌接管播放器前保存听歌状态，方便切回听歌模式时恢复原歌单与歌曲
  saveListenPlaybackSnapshot()
  clearPlayedList()
  clearTempPlayeList()
  setPlayListId(null)
  ktv.hostPlaying = true
  setPlayMusicInfo(null, musicInfo, true)
  handlePlay(true)
}

const handleToggleStop = () => {
  stop()
  setTimeout(() => {
    setPlayMusicInfo(null, null)
  })
}

const randomNextMusicInfo = {
  info: null as LX.Player.PlayMusicInfo | null,
  // index: -1,
}
export const resetRandomNextMusicInfo = () => {
  if (randomNextMusicInfo.info) {
    randomNextMusicInfo.info = null
    // randomNextMusicInfo.index = -1
  }
}

export const getNextPlayMusicInfo = async(): Promise<LX.Player.PlayMusicInfo | null> => {
  if (tempPlayList.length) { // 如果稍后播放列表存在歌曲则直接播放改列表的歌曲
    const playMusicInfo = tempPlayList[0]
    return playMusicInfo
  }

  if (playMusicInfo.musicInfo == null) return null

  if (randomNextMusicInfo.info) return randomNextMusicInfo.info

  // console.log(playInfo.playerListId)
  const currentListId = playInfo.playerListId
  if (!currentListId) return null
  const currentList = getList(currentListId)

  if (playedList.length) { // 移除已播放列表内不存在原列表的歌曲
    let currentId: string
    if (playMusicInfo.isTempPlay) {
      const musicInfo = currentList[playInfo.playerPlayIndex]
      if (musicInfo) currentId = musicInfo.id
    } else {
      currentId = playMusicInfo.musicInfo.id
    }
    // 从已播放列表移除播放列表已删除的歌曲
    let index
    for (index = playedList.findIndex(m => m.musicInfo.id === currentId) + 1; index < playedList.length; index++) {
      const playMusicInfo = playedList[index]
      const currentId = playMusicInfo.musicInfo.id
      if (playMusicInfo.listId == currentListId && !currentList.some(m => m.id === currentId)) {
        removePlayedList(index)
        continue
      }
      break
    }

    if (index < playedList.length) return playedList[index]
  }
  // const isCheckFile = findNum > 2 // 针对下载列表，如果超过两次都碰到无效歌曲，则过滤整个列表内的无效歌曲
  let { filteredList, playerIndex } = await filterList({ // 过滤已播放歌曲
    listId: currentListId,
    list: currentList,
    playedList,
    playerMusicInfo: currentList[playInfo.playerPlayIndex],
    isNext: true,
  })

  if (!filteredList.length) return null
  // let currentIndex: number = filteredList.indexOf(currentList[playInfo.playerPlayIndex])
  if (playerIndex == -1 && filteredList.length) playerIndex = 0
  let nextIndex = playerIndex

  let togglePlayMethod = appSetting['player.togglePlayMethod']
  switch (togglePlayMethod) {
    case 'listLoop':
      nextIndex = playerIndex === filteredList.length - 1 ? 0 : playerIndex + 1
      break
    case 'random':
      nextIndex = getRandom(0, filteredList.length)
      break
    case 'list':
      nextIndex = playerIndex === filteredList.length - 1 ? -1 : playerIndex + 1
      break
    case 'singleLoop':
      break
    default:
      return null
  }
  if (nextIndex < 0) return null

  const nextPlayMusicInfo = {
    musicInfo: filteredList[nextIndex],
    listId: currentListId,
    isTempPlay: false,
  }

  if (togglePlayMethod == 'random') {
    randomNextMusicInfo.info = nextPlayMusicInfo
    // randomNextMusicInfo.index = nextIndex
  }
  return nextPlayMusicInfo
}

const handlePlayNext = (playMusicInfo: LX.Player.PlayMusicInfo) => {
  // pause()
  setPlayMusicInfo(playMusicInfo.listId, playMusicInfo.musicInfo, playMusicInfo.isTempPlay)
  handlePlay()
}
/**
 * 下一曲
 * @param isAutoToggle 是否自动切换
 * @returns
 */
export const playNext = async(isAutoToggle = false): Promise<void> => {
  console.log('skip next', isAutoToggle)
  if (isKtvEngaged()) {
    // KTV 进行中：手动切歌映射到 KTV 下一首；自动切歌不落到普通列表
    if (!isAutoToggle) sendKtvControl('next')
    return
  }
  if (tempPlayList.length) { // 如果稍后播放列表存在歌曲则直接播放改列表的歌曲
    const playMusicInfo = tempPlayList[0]
    removeTempPlayList(0)
    handlePlayNext(playMusicInfo)
    console.log('play temp list')
    return
  }

  if (playMusicInfo.musicInfo == null) {
    handleToggleStop()
    console.log('musicInfo empty')
    return
  }

  // console.log(playInfo.playerListId)
  const currentListId = playInfo.playerListId
  if (!currentListId) {
    handleToggleStop()
    console.log('currentListId empty')
    return
  }
  const currentList = getList(currentListId)

  if (playedList.length) { // 移除已播放列表内不存在原列表的歌曲
    let currentId: string
    if (playMusicInfo.isTempPlay) {
      const musicInfo = currentList[playInfo.playerPlayIndex]
      if (musicInfo) currentId = musicInfo.id
    } else {
      currentId = playMusicInfo.musicInfo.id
    }
    // 从已播放列表移除播放列表已删除的歌曲
    let index
    for (index = playedList.findIndex(m => m.musicInfo.id === currentId) + 1; index < playedList.length; index++) {
      const playMusicInfo = playedList[index]
      const currentId = playMusicInfo.musicInfo.id
      if (playMusicInfo.listId == currentListId && !currentList.some(m => m.id === currentId)) {
        removePlayedList(index)
        continue
      }
      break
    }

    if (index < playedList.length) {
      handlePlayNext(playedList[index])
      console.log('play played list')
      return
    }
  }
  if (randomNextMusicInfo.info) {
    handlePlayNext(randomNextMusicInfo.info)
    return
  }
  // const isCheckFile = findNum > 2 // 针对下载列表，如果超过两次都碰到无效歌曲，则过滤整个列表内的无效歌曲
  let { filteredList, playerIndex } = await filterList({ // 过滤已播放歌曲
    listId: currentListId,
    list: currentList,
    playedList,
    playerMusicInfo: currentList[playInfo.playerPlayIndex],
    isNext: true,
  })

  if (!filteredList.length) {
    handleToggleStop()
    console.log('filtered list empty')
    return
  }
  // let currentIndex: number = filteredList.indexOf(currentList[playInfo.playerPlayIndex])
  if (playerIndex == -1 && filteredList.length) playerIndex = 0
  let nextIndex = playerIndex

  let togglePlayMethod = appSetting['player.togglePlayMethod']
  if (!isAutoToggle) {
    switch (togglePlayMethod) {
      case 'list':
      case 'singleLoop':
      case 'none':
        togglePlayMethod = 'listLoop'
    }
  }
  switch (togglePlayMethod) {
    case 'listLoop':
      nextIndex = playerIndex === filteredList.length - 1 ? 0 : playerIndex + 1
      break
    case 'random':
      nextIndex = getRandom(0, filteredList.length)
      break
    case 'list':
      nextIndex = playerIndex === filteredList.length - 1 ? -1 : playerIndex + 1
      break
    case 'singleLoop':
      break
    default:
      nextIndex = -1
      console.log('stop toggle play', togglePlayMethod, isAutoToggle)
      return
  }
  if (nextIndex < 0) {
    console.log('next index empty')
    return
  }

  handlePlayNext({
    musicInfo: filteredList[nextIndex],
    listId: currentListId,
    isTempPlay: false,
  })
}

/**
 * 上一曲
 */
export const playPrev = async(isAutoToggle = false): Promise<void> => {
  if (isKtvEngaged()) {
    // KTV 进行中：上一首映射为 KTV 重唱
    if (!isAutoToggle) sendKtvControl('replay')
    return
  }
  if (playMusicInfo.musicInfo == null) {
    handleToggleStop()
    return
  }

  const currentListId = playInfo.playerListId
  if (!currentListId) {
    handleToggleStop()
    return
  }
  const currentList = getList(currentListId)

  if (playedList.length) {
    let currentId: string
    if (playMusicInfo.isTempPlay) {
      const musicInfo = currentList[playInfo.playerPlayIndex]
      if (musicInfo) currentId = musicInfo.id
    } else {
      currentId = playMusicInfo.musicInfo.id
    }
    // 从已播放列表移除播放列表已删除的歌曲
    let index
    for (index = playedList.findIndex(m => m.musicInfo.id === currentId) - 1; index > -1; index--) {
      const playMusicInfo = playedList[index]
      const currentId = playMusicInfo.musicInfo.id
      if (playMusicInfo.listId == currentListId && !currentList.some(m => m.id === currentId)) {
        removePlayedList(index)
        continue
      }
      break
    }

    if (index > -1) {
      handlePlayNext(playedList[index])
      return
    }
  }

  // const isCheckFile = findNum > 2
  let { filteredList, playerIndex } = await filterList({ // 过滤已播放歌曲
    listId: currentListId,
    list: currentList,
    playedList,
    playerMusicInfo: currentList[playInfo.playerPlayIndex],
    isNext: false,
  })
  if (!filteredList.length) {
    handleToggleStop()
    return
  }

  // let currentIndex = filteredList.indexOf(currentList[playInfo.playerPlayIndex])
  if (playerIndex == -1 && filteredList.length) playerIndex = 0
  let nextIndex = playerIndex
  if (!playMusicInfo.isTempPlay) {
    let togglePlayMethod = appSetting['player.togglePlayMethod']
    if (!isAutoToggle) {
      switch (togglePlayMethod) {
        case 'list':
        case 'singleLoop':
        case 'none':
          togglePlayMethod = 'listLoop'
      }
    }
    switch (togglePlayMethod) {
      case 'random':
        nextIndex = getRandom(0, filteredList.length)
        break
      case 'listLoop':
      case 'list':
        nextIndex = playerIndex === 0 ? filteredList.length - 1 : playerIndex - 1
        break
      case 'singleLoop':
        break
      default:
        nextIndex = -1
        return
    }
    if (nextIndex < 0) return
  }

  handlePlayNext({
    musicInfo: filteredList[nextIndex],
    listId: currentListId,
    isTempPlay: false,
  })
}

/**
 * 恢复播放
 */
export const play = () => {
  window.lx.isPlayedStop &&= false
  if (playMusicInfo.musicInfo == null) return
  if (isEmpty()) {
    if (createGettingUrlId(playMusicInfo.musicInfo) != gettingUrlId) setMusicUrl(playMusicInfo.musicInfo)
    return
  }
  setPlay()
}

/**
 * 暂停播放
 */
export const pause = () => {
  setPause()
}

/**
 * 停止播放
 */
export const stop = () => {
  if (ktv.hostPlaying) {
    ktv.hostPlaying = false
    sendPlayerStatus({ isKtv: false })
  }
  setStop()
  setTimeout(() => {
    window.app_event.stop()
  })
}

/**
 * 播放、暂停播放切换
 */
export const togglePlay = () => {
  if (isKtvEngaged()) {
    const playing = ktv.session?.state.status == 'playing'
    sendKtvControl(playing ? 'pause' : 'play')
    return
  }
  window.lx.isPlayedStop &&= false
  if (isPlay.value) {
    pause()
  } else {
    play()
  }
}

/**
 * 收藏当前播放的歌曲
 */
export const collectMusic = () => {
  if (!playMusicInfo.musicInfo) return
  void addListMusics(loveList.id, ['progress' in playMusicInfo.musicInfo ? playMusicInfo.musicInfo.metadata.musicInfo : playMusicInfo.musicInfo])
}

/**
 * 取消收藏当前播放的歌曲
 */
export const uncollectMusic = () => {
  if (!playMusicInfo.musicInfo) return
  void removeListMusics({ listId: loveList.id, ids: ['progress' in playMusicInfo.musicInfo ? playMusicInfo.musicInfo.metadata.musicInfo.id : playMusicInfo.musicInfo.id] })
}

/**
 * 不喜欢当前播放的歌曲
 */
export const dislikeMusic = async() => {
  if (!playMusicInfo.musicInfo) return
  const minfo = 'progress' in playMusicInfo.musicInfo ? playMusicInfo.musicInfo.metadata.musicInfo : playMusicInfo.musicInfo
  await addDislikeInfo([{ name: minfo.name, singer: minfo.singer }])
  await playNext(true)
}
