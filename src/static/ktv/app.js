/* 家庭K歌 · 手机点歌 / 遥控（P0） */
(function () {
  'use strict'

  var TOKEN_KEY = 'lx_ktv_token'
  var NICKNAME_KEY = 'lx_ktv_nickname'
  var DEFAULT_NICKNAME_KEY = 'lx_ktv_default_nickname'
  var MAX_RETRY_DELAY = 8000
  var PLAY_PENDING_TTL = 2000
  var VOLUME_PENDING_TTL = 3000
  var ECHO_EPSILON = 1
  var FAV_KEY = 'lx_ktv_favorites'
  var MAX_FAVORITES = 30
  var CLIENT_KEY = 'lx_ktv_phone_client_id'
  var SINK_KEY = 'lx_ktv_phone_sink_id'
  var SNAPSHOT_KEY = 'lx_ktv_last_snapshot'
  var SNAPSHOT_SAVE_DELAY = 800
  var SOURCE_LABEL = { kw: '酷我', kg: '酷狗', tx: 'QQ', wy: '网易', mg: '咪咕', local: '本地' }
  // 导唱模式下原唱残留占比可选档位（与主进程一致）
  var GUIDE_LEVELS = [0, 0.15, 0.3, 0.5]

  var app = {
    token: '',
    nickname: '',
    ticket: '',
    snapshot: null,
    searchList: [],
    favorites: [],
    ws: null,
    wsConnected: false,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    connectionState: '',
    autoJoin: false,
    joinRetryTimer: null,
    retry: 0,
    retryTimer: null,
    seekDragging: false,
    volumeDragging: false,
    // 伴奏/人声音量滑块拖动中（不依赖 activeElement，部分手机浏览器触摸滑块不聚焦）
    micDragging: { volume: false, musicVolume: false },
    toastTimer: null,
    tab: 'search',
    lastQueueLength: -1,
    rejoinPromise: null,
    pendingPlay: null,
    pendingVolume: null,
    // 伴奏/人声音量待主机确认的目标值（百分比）：{ target, at }
    pendingMic: { volume: null, musicVolume: null },
    // 首字母 + 字数点歌
    listMode: 'search',
    indexList: [],
    indexCounts: {},
    indexLetter: '',
    charFilter: 0,
    // 点歌台榜单：当前选中榜单与各榜单缓存（热门 / K歌 / 新歌 / 飙升 / 抖音热歌）
    boardType: '',
    boards: {},
    // 歌词字号档位与偏移（秒）
    lyric: { font: 1, offset: 0 },
    // 歌词页：当前歌曲歌词、渲染节点与高亮状态
    lyricsView: {
      queueId: '',
      lines: [],
      nodes: [],
      activeLine: -1,
      activeWord: -1,
      userScrollAt: 0,
      programmaticScrollAt: 0,
    },
    // 演唱声态：original 原唱 / cut 伴唱 / guide 导唱
    vocal: { mode: 'original', guideLevel: 0.3 },
    // 升降调（半音），0 为原调
    pitch: 0,
    // 麦克风/伴奏音量（0~1）与麦克风静音
    mic: { volume: 1, muted: false, musicVolume: 1 },
    // 麦克风混响预设：off / bright / warm / hall
    reverb: 'off',
    // 手机音频采集：本地监听与手机麦克风录音共用 AudioContext / MediaStream
    capture: {
      ctx: null,
      stream: null,
      source: null,
      wakeLock: null,
      sessionPromise: null,
      // 本地监听：手机本机实时播放麦克风声音（零网络延迟），建议戴耳机
      monitorEnabled: false,
      monitorStarting: false,
      monitorVolume: 0.8,
      monitorGain: null,
      // 独立启动/停止序号，避免权限等待期间的取消/重开产生竞态
      monitorSeq: 0,
      // 手机麦克风录音：按主机统一下发的开始时间在本地录制，停止后上传人声轨
      recording: false,
      recordRecorder: null,
      recordChunks: [],
      recordMime: '',
      recordInfo: null,
      recordTimer: null,
      recordStartedAt: 0,
      recordSeq: 0,
      recordStopping: false,
      // 本机发起的录音请求是否仍处于待主机确认/待开唱状态
      pendingStart: false,
    },
    // 每台手机独立的本机播放歌曲开关（仅影响当前这台手机）
    phoneMusicEnabled: false,
    // 录音：主机是否正在录音 + 当前录音信息 + 录音来源（phone/desktop）+ 录音列表
    recording: false,
    recordingInfo: null,
    recordSource: 'desktop',
    // 当前歌曲伴奏分轨处理进度
    stem: null,
    // 当前歌曲与已点队列各歌曲的伴奏分轨进度（按 musicId 索引）
    stems: {},
    // 已有伴奏缓存的歌曲（按 musicId 索引，仅记录已就绪的）
    stemReady: {},
    recordings: [],
    recordingsLoaded: false,
    recordingsLoading: false,
    // 发声方：desktop 桌面播放器 / browser 浏览器
    playbackOwner: 'desktop',
    // 浏览器发声：本机客户端 id 与 <audio> 播放状态
    clientId: '',
    playbackClientId: '',
    audio: null,
    audioQueueId: null,
    audioPlayUrl: '',
    audioPendingSeek: 0,
    audioBlocked: false,
    audioSeekGuardAt: 0,
    // 实时播放进度时钟（由主机 WS 下发）与本地对齐状态
    playbackSync: null,
    playbackSyncOffset: null,
    // 网络时钟同步：通过 ping/pong RTT 估算本机与服务器的时钟差，抵消网络延迟
    clockOffset: null,
    clockRtt: 0,
    pingSentAt: 0,
    pongSamples: [],
    audioLastAlignSeekAt: 0,
    audioRateAdjusting: false,
    audioSinkId: '',
    soundDevicesSupported: false,
    soundDevices: [],
    // 当前页面加载的静态资源版本（重连时对比，资源更新后自动刷新页面）
    assetVersion: '',
  }

  var dom = {}

  var ICON_TOP =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V6M6 12l6-6 6 6"/></svg>'
  var ICON_DEL =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
  var ICON_PLUS =
    '<svg viewBox="0 0 24 24" aria-hidden="true" width="14" height="14"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>'
  var ICON_STAR =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.8l5.9-.9z"/></svg>'

  function $(id) {
    return document.getElementById(id)
  }

  function cacheDom() {
    dom.joinView = $('join-view')
    dom.mainView = $('main-view')
    dom.remoteDock = $('remote-dock')
    dom.joinForm = $('join-form')
    dom.nicknameInput = $('nickname-input')
    dom.joinBtn = $('join-btn')
    dom.joinError = $('join-error')
    dom.hostName = $('host-name')
    dom.myNickname = $('my-nickname')
    dom.leaveBtn = $('leave-btn')

    dom.hero = $('hero')
    dom.heroCover = $('hero-cover')
    dom.heroState = $('hero-state')
    dom.heroSong = $('hero-song')
    dom.heroMeta = $('hero-meta')
    dom.heroProgress = $('hero-progress')
    dom.heroCur = $('hero-cur')
    dom.heroDur = $('hero-dur')
    dom.heroStem = $('hero-stem')
    dom.heroStemText = $('hero-stem-text')
    dom.heroStemProgress = $('hero-stem-progress')
    dom.sheetStem = $('sheet-stem')

    dom.tabSearch = $('tab-search')
    dom.tabLyrics = $('tab-lyrics')
    dom.tabQueue = $('tab-queue')
    dom.tabHistory = $('tab-history')
    dom.tabFav = $('tab-fav')
    dom.tabRecord = $('tab-record')
    dom.panelRecord = $('panel-record')
    dom.recordSourceSeg = $('record-source-seg')
    dom.recordSourceBtns = dom.recordSourceSeg ? Array.prototype.slice.call(dom.recordSourceSeg.querySelectorAll('[data-record-source]')) : []
    dom.recordHint = $('record-hint')
    dom.phoneMonitorState = $('phone-monitor-state')
    dom.phoneMonitorTip = $('phone-monitor-tip')
    dom.btnPhoneMonitor = $('btn-phone-monitor')
    dom.phoneMonitorVolume = $('phone-monitor-volume')
    dom.phoneMonitorVolumeVal = $('phone-monitor-volume-val')
    dom.btnPhoneMusic = $('btn-phone-music')
    dom.phoneMusicTip = $('phone-music-tip')
    dom.queueBadge = $('queue-badge')
    dom.recordings = $('recordings')
    dom.recordCount = $('record-count')
    dom.btnRecord = $('btn-record')
    dom.effectSeg = $('effect-seg')
    dom.panelSearch = $('panel-search')
    dom.panelLyrics = $('panel-lyrics')
    dom.lyricsTitle = $('lyrics-title')
    dom.lyricsState = $('lyrics-state')
    dom.lyricsView = $('lyrics-view')
    dom.lyricsList = $('lyrics-list')
    dom.lyricsEmpty = $('lyrics-empty')
    dom.panelQueue = $('panel-queue')
    dom.panelHistory = $('panel-history')
    dom.panelFavorite = $('panel-favorite')

    dom.searchForm = $('search-form')
    dom.searchInput = $('search-input')
    dom.searchBtn = $('search-btn')
    dom.searchStatus = $('search-status')
    dom.searchIntro = $('search-intro')
    dom.boardBar = $('board-bar')
    dom.boardBtns = dom.boardBar ? Array.prototype.slice.call(dom.boardBar.querySelectorAll('[data-board]')) : []
    dom.quickKeywords = $('quick-keywords')
    dom.azBar = $('az-bar')
    dom.charFilter = $('char-filter')
    dom.results = $('results')

    dom.queue = $('queue')
    dom.queueCount = $('queue-count')
    dom.btnShuffleQueue = $('btn-shuffle-queue')
    dom.btnOnePerMember = $('btn-one-per-member')
    dom.btnClearQueue = $('btn-clear-queue')
    dom.history = $('history')
    dom.historyCount = $('history-count')
    dom.btnClearHistory = $('btn-clear-history')
    dom.favorites = $('favorites')
    dom.favoriteCount = $('favorite-count')
    dom.heroNext = $('hero-next')

    dom.miniCover = $('mini-cover')
    dom.miniTitle = $('mini-title')
    dom.miniSub = $('mini-sub')
    dom.btnToggle = $('btn-toggle')
    dom.btnNext = $('btn-next')
    dom.btnRemote = $('btn-remote')

    dom.sheet = $('control-sheet')
    dom.sheetMask = $('sheet-mask')
    dom.sheetSong = $('sheet-song')
    dom.sheetSinger = $('sheet-singer')
    dom.sheetClose = $('sheet-close')
    dom.seekCur = $('seek-cur')
    dom.seekDur = $('seek-dur')
    dom.seekInput = $('seek-input')
    dom.volumeInput = $('volume-input')
    dom.volumeVal = $('volume-val')
    dom.lyricFontVal = $('lyric-font-val')
    dom.lyricOffsetVal = $('lyric-offset-val')
    dom.vocalSeg = $('vocal-seg')
    dom.guideRow = $('guide-row')
    dom.guideVal = $('guide-val')
    dom.pitchVal = $('pitch-val')
    dom.musicVolume = $('music-volume')
    dom.musicVolumeVal = $('music-volume-val')
    dom.micVolume = $('mic-volume')
    dom.micVolumeVal = $('mic-volume-val')
    dom.micMute = $('mic-mute')
    dom.reverbBtns = Array.prototype.slice.call(document.querySelectorAll('[data-reverb]'))
    dom.effectBtns = dom.effectSeg ? Array.prototype.slice.call(dom.effectSeg.querySelectorAll('[data-effect]')) : []
    dom.outputSeg = $('output-seg')
    dom.outputDeviceRow = $('output-device-row')
    dom.outputDevice = $('output-device')
    dom.outputHint = $('output-hint')

    dom.toast = $('toast')
    dom.netBanner = $('net-banner')
    dom.playButtons = document.querySelectorAll('[data-control="toggle"]')
  }

  // token 过期时静默重新进入并重放请求，用户不会再看到「登录已失效」
  function api(path, options) {
    return apiRequest(path, options).catch(function (err) {
      if (!err || err.code !== 'token_invalid') throw err
      return ensureJoined().then(function () {
        return apiRequest(path, options)
      })
    })
  }

  function apiRequest(path, options) {
    options = options || {}
    var headers = { 'Content-Type': 'application/json' }
    if (app.token) headers.Authorization = 'Bearer ' + app.token
    var request = fetch('/ktv/api' + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    }).catch(function () {
      // 避免把原始 Failed to fetch 暴露给用户，并提示当前处于断网/重连状态
      var netError = new Error('网络已断开，正在重连…')
      netError.code = 'network'
      markConnectionLost()
      throw netError
    })
    return request.then(function (res) {
      return res.json().catch(function () {
        return { ok: false, message: '服务器返回异常' }
      }).then(function (data) {
        if (res.status === 401) {
          var unauthorized = new Error(data.message || '登录状态已过期')
          unauthorized.code = data.code || 'token_invalid'
          throw unauthorized
        }
        if (!res.ok || data.ok === false) {
          var error = new Error(data.message || '请求失败')
          error.code = data.code
          error.limit = data.limit
          error.status = res.status
          // 429 是限流，不是登录失效，调用方需区别对待
          error.rateLimited = res.status === 429
          throw error
        }
        return data.data === undefined ? data : data.data
      })
    })
  }

  function markConnectionLost() {
    if (!app.token) return
    if (navigator.onLine === false) {
      app.online = false
      setConnectionState('offline')
    } else if (!app.wsConnected) {
      setConnectionState('reconnecting')
    }
  }

  var netBannerTimer = null
  var snapshotSaveTimer = null

  function updateNetBanner(state, text) {
    app.connectionState = state
    if (!dom.netBanner) return
    if (!state) {
      dom.netBanner.hidden = true
      dom.netBanner.textContent = ''
      dom.netBanner.className = 'net-banner'
      return
    }
    dom.netBanner.hidden = false
    dom.netBanner.textContent = text || ''
    dom.netBanner.className = 'net-banner net-banner--' + state
  }

  function setConnectionState(state) {
    if (netBannerTimer) {
      clearTimeout(netBannerTimer)
      netBannerTimer = null
    }
    if (state === 'online') {
      updateNetBanner('online', '已重新连接')
      netBannerTimer = setTimeout(function () {
        netBannerTimer = null
        if (app.wsConnected && app.online) updateNetBanner('', '')
      }, 1800)
      return
    }
    if (state === 'offline') {
      updateNetBanner('offline', '网络已断开，恢复后会自动重连')
      return
    }
    if (state === 'reconnecting') {
      updateNetBanner('reconnecting', '已断开与电脑的连接，正在重连…')
      return
    }
    updateNetBanner('', '')
  }

  function saveCachedSnapshot() {
    try {
      if (app.snapshot) localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(app.snapshot))
    } catch (e) {}
  }

  function scheduleSnapshotSave() {
    if (snapshotSaveTimer) return
    snapshotSaveTimer = setTimeout(function () {
      snapshotSaveTimer = null
      saveCachedSnapshot()
    }, SNAPSHOT_SAVE_DELAY)
  }

  function loadCachedSnapshot() {
    try {
      var raw = localStorage.getItem(SNAPSHOT_KEY)
      if (!raw) return null
      var data = JSON.parse(raw)
      return data && typeof data === 'object' ? data : null
    } catch (e) {
      return null
    }
  }

  function toast(text) {
    if (!text) return
    dom.toast.textContent = text
    dom.toast.hidden = false
    if (app.toastTimer) clearTimeout(app.toastTimer)
    app.toastTimer = setTimeout(function () {
      dom.toast.hidden = true
    }, 2600)
  }

  function formatTime(time) {
    if (!time || !isFinite(time)) return '00:00'
    var total = Math.max(0, Math.floor(time))
    var minute = String(Math.floor(total / 60)).padStart(2, '0')
    var second = String(total % 60).padStart(2, '0')
    return minute + ':' + second
  }

  /* ---------- 收藏（存在本机，不占电脑存储） ---------- */

  function loadFavorites() {
    try {
      var list = JSON.parse(localStorage.getItem(FAV_KEY) || '[]')
      if (Array.isArray(list)) {
        app.favorites = list.filter(function (item) {
          return item && item.id
        })
      }
    } catch (e) {
      app.favorites = []
    }
  }

  function saveFavorites() {
    try {
      localStorage.setItem(FAV_KEY, JSON.stringify(app.favorites))
    } catch (e) {}
  }

  // 收藏同步到主机：主机据此把收藏歌曲纳入缓存列表，并在空闲时自动分轨
  function syncFavoritesToHost() {
    if (!app.token) return
    api('/favorites', { method: 'POST', body: { list: app.favorites } }).catch(function () {})
  }

  // 本机没有收藏时从主机拉取已保存的收藏（换手机或清过浏览器缓存也能找回）
  function syncFavoritesWithHost() {
    if (!app.token) return
    if (app.favorites.length) {
      syncFavoritesToHost()
      return
    }
    api('/favorites').then(function (list) {
      if (!Array.isArray(list) || !list.length || app.favorites.length) return
      app.favorites = list.slice(0, MAX_FAVORITES)
      saveFavorites()
      renderFavorites()
      renderResults()
    }).catch(function () {})
  }

  function isFavorite(musicInfo) {
    return !!musicInfo && app.favorites.some(function (item) {
      return item.id === musicInfo.id
    })
  }

  function toggleFavorite(musicInfo) {
    if (!musicInfo || !musicInfo.id) return
    if (isFavorite(musicInfo)) {
      app.favorites = app.favorites.filter(function (item) {
        return item.id !== musicInfo.id
      })
      toast('已取消收藏')
    } else {
      app.favorites = [musicInfo].concat(app.favorites).slice(0, MAX_FAVORITES)
      toast('已收藏，可在「收藏」里一键点歌')
    }
    saveFavorites()
    syncFavoritesToHost()
    renderFavorites()
    renderResults()
  }

  function renderFavoriteButton(musicInfo) {
    var active = isFavorite(musicInfo)
    var btn = el('button', 'row__fav' + (active ? ' is-fav' : ''))
    btn.type = 'button'
    btn.setAttribute('aria-label', active ? '取消收藏' : '收藏')
    btn.innerHTML = ICON_STAR
    btn.addEventListener('click', function () {
      toggleFavorite(musicInfo)
    })
    return btn
  }

  function queueMusic(musicInfo, button) {
    if (button) button.disabled = true
    return api('/queue', { method: 'POST', body: { musicInfo: musicInfo } })
      .then(function (data) {
        toast(data.message || '已点歌')
      })
      .catch(function (err) {
        // 达到「每人最多点歌数」时给一次「替换自己最早一首」的机会
        if (err && err.code === 'limit') {
          if (window.confirm((err.message || '已达点歌上限') + '。是否替换掉你最早点的一首？')) {
            return api('/queue/replace', { method: 'POST', body: { musicInfo: musicInfo } })
              .then(function (data) { toast(data.message || '已替换') })
              .catch(function (err2) { toast(err2.message) })
          }
          toast(err.message)
          return
        }
        toast(err.message)
      })
      .finally(function () {
        if (button) button.disabled = false
        refreshIndexCounts()
      })
  }

  function getTicketFromUrl() {
    try {
      return new URLSearchParams(location.search).get('t') || ''
    } catch (e) {
      return ''
    }
  }

  function el(tag, className, text) {
    var node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = text
    return node
  }

  /* ---------- 伴奏缓存提示 ---------- */

  function mergeStemReady(map) {
    if (!map || typeof map !== 'object') return false
    var changed = false
    for (var key in map) {
      if (Object.prototype.hasOwnProperty.call(map, key) && map[key] && !app.stemReady[key]) {
        app.stemReady[key] = true
        changed = true
      }
    }
    return changed
  }

  function isStemReady(musicInfo) {
    return !!(musicInfo && musicInfo.id && app.stemReady[musicInfo.id])
  }

  function appendStemTag(nameEl, musicInfo) {
    if (!nameEl || !isStemReady(musicInfo)) return nameEl
    nameEl.appendChild(el('em', 'tag tag--stem', '有伴奏'))
    return nameEl
  }

  function showJoin(message) {
    closeSheet(true)
    dom.joinView.hidden = false
    dom.mainView.hidden = true
    dom.remoteDock.hidden = true
    if (dom.netBanner) dom.netBanner.hidden = true
    dom.joinError.textContent = message || ''
    if (app.nickname) dom.nicknameInput.value = app.nickname
    else if (dom.nicknameInput.value) app.nickname = dom.nicknameInput.value
  }

  function showMain() {
    dom.joinView.hidden = true
    dom.mainView.hidden = false
    dom.remoteDock.hidden = false
    dom.myNickname.textContent = app.nickname ? '我是 ' + app.nickname : '我是家人'
    refreshIndexCounts()
    syncFavoritesWithHost()
    prefetchBoards()
  }

  // 首次进入时自动生成一个家人昵称并记住：固定网址无需输入昵称即可进入
  function getDefaultNickname() {
    var saved = localStorage.getItem(DEFAULT_NICKNAME_KEY)
    if (saved) return saved
    saved = '家人' + String(Math.floor(10 + Math.random() * 90))
    localStorage.setItem(DEFAULT_NICKNAME_KEY, saved)
    return saved
  }

  // 静默重新进入：token 过期（服务重启、换浏览器等）时用记住的昵称换新 token，
  // 并发请求合并为一次，成功后由调用方重放原请求，用户只会看到操作成功
  function ensureJoined() {
    if (app.rejoinPromise) return app.rejoinPromise
    app.token = ''
    localStorage.removeItem(TOKEN_KEY)
    closeWs()
    var task = join({ nickname: app.nickname || getDefaultNickname(), silent: true })
    app.rejoinPromise = task
    task.then(function () {
      if (app.rejoinPromise === task) app.rejoinPromise = null
      app.autoJoin = false
      if (app.joinRetryTimer) {
        clearTimeout(app.joinRetryTimer)
        app.joinRetryTimer = null
      }
    }, function (err) {
      if (app.rejoinPromise === task) app.rejoinPromise = null
      if (err && err.code === 'network') {
        app.online = navigator.onLine !== false
        app.autoJoin = true
        setConnectionState(app.online ? 'reconnecting' : 'offline')
        if (!app.snapshot) showJoin('连不上电脑，请确认同一 Wi-Fi 且电脑端 K歌 已开启，正在自动重试…')
        scheduleJoinRetry()
        return
      }
      // 例如电脑端开启了「只允许扫码进入」：给出可操作的提示，引导扫码
      showJoin(err && err.message ? err.message : '请扫描屏幕上的二维码进入')
    })
    return task
  }

  function join(options) {
    options = options || {}
    var silent = options.silent === true
    var nickname = (options.nickname || dom.nicknameInput.value || '').trim()
    if (!nickname) {
      if (!silent) dom.joinError.textContent = '请先填写昵称'
      return Promise.resolve()
    }
    if (!silent) {
      dom.joinBtn.disabled = true
      dom.joinError.textContent = ''
    }
    return api('/join', {
      method: 'POST',
      body: { nickname: nickname, ticket: app.ticket },
    }).then(function (data) {
      app.token = data.sessionToken
      app.nickname = nickname
      localStorage.setItem(TOKEN_KEY, app.token)
      localStorage.setItem(NICKNAME_KEY, nickname)
      app.autoJoin = false
      if (app.joinRetryTimer) {
        clearTimeout(app.joinRetryTimer)
        app.joinRetryTimer = null
      }
      if (data.session) app.snapshot = data.session
      if (data.session && data.session.sync) refreshPlaybackSync(data.session.sync)
      showMain()
      render()
      syncAudio()
      connectWs()
      if (history.replaceState) history.replaceState(null, '', '/')
    }).catch(function (err) {
      // 静默进入由调用方（ensureJoined）负责提示，这里继续向上抛出
      if (silent) throw err
      dom.joinError.textContent = err.message
    }).finally(function () {
      if (!silent) dom.joinBtn.disabled = false
    })
  }

  function loadSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      if (session && session.sync) refreshPlaybackSync(session.sync)
      showMain()
      render()
      syncAudio()
      connectWs()
    })
  }

  // 只同步数据、不重建连接：重连成功或页面回到前台时刷新主机真实状态
  function refreshSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      if (session && session.sync) refreshPlaybackSync(session.sync)
      render()
      syncAudio()
      scheduleSnapshotSave()
    }).catch(function (err) {
      if (err && err.code === 'network') markConnectionLost()
    })
  }

  // 断网/主机不可达时的重连调度：只在有 token 时重连，恢复在线后自动拉取会话并重连 WS
  function scheduleReconnect(delay) {
    if (app.retryTimer || !app.token) return
    app.retryTimer = setTimeout(function () {
      app.retryTimer = null
      if (!app.token) return
      if (navigator.onLine === false) {
        app.online = false
        setConnectionState('offline')
        scheduleReconnect(4000)
        return
      }
      app.online = true
      setConnectionState('reconnecting')
      loadSession().catch(function (err) {
        if (err && err.code === 'network') {
          app.retry = Math.min(app.retry + 1, 4)
          scheduleReconnect(Math.min(MAX_RETRY_DELAY, 1500 * Math.pow(2, Math.min(app.retry, 3))))
          return
        }
        if (err && err.code === 'token_invalid') {
          ensureJoined().catch(function () {})
          return
        }
        scheduleReconnect(2000)
      })
    }, delay || 1500)
  }

  function scheduleJoinRetry() {
    if (app.joinRetryTimer || !app.autoJoin || app.token) return
    app.joinRetryTimer = setTimeout(function () {
      app.joinRetryTimer = null
      if (!app.autoJoin || app.token) return
      if (navigator.onLine === false) {
        scheduleJoinRetry()
        return
      }
      ensureJoined().catch(function () {})
    }, 3000)
  }

  // 首屏加载会话失败：限流时保留登录态稍后重试；断网时保留登录态与缓存界面等待重连
  function handleSessionLoadError(err) {
    if (err && err.code === 'network') {
      app.online = navigator.onLine !== false
      setConnectionState(app.online ? 'reconnecting' : 'offline')
      if (app.snapshot) {
        scheduleReconnect(2000)
        return
      }
      showJoin('连不上电脑，请确认同一 Wi-Fi 且电脑端 K歌 已开启，正在自动重试…')
      if (app.token) {
        scheduleReconnect(2000)
      } else {
        app.autoJoin = true
        scheduleJoinRetry()
      }
      return
    }
    if (err && err.rateLimited) {
      setTimeout(function () {
        loadSession().catch(handleSessionLoadError)
      }, 3000)
      return
    }
    // token 失效（例如电脑重启过）时静默重新进入，不提示用户刷新
    ensureJoined().catch(function () {})
  }

  function closeWs() {
    if (app.capture.recording || app.capture.recordRecorder || app.capture.recordTimer) void stopPhoneLocalRecorder(true)
    app.wsConnected = false
    if (app.retryTimer) {
      clearTimeout(app.retryTimer)
      app.retryTimer = null
    }
    if (app.ws) {
      app.ws.onclose = null
      app.ws.close()
      app.ws = null
    }
  }

  // 电脑端更新/重启后静态资源版本变化：重连时自动刷新页面加载新资源
  function checkAssetVersion() {
    fetch('/ktv/api/health', { cache: 'no-store' }).then(function (res) {
      return res.json()
    }).then(function (data) {
      var version = data && data.version
      if (!version) return
      if (!app.assetVersion) {
        app.assetVersion = version
        return
      }
      if (app.assetVersion !== version) {
        app.assetVersion = version
        location.reload()
      }
    }).catch(function () {})
  }

  // 通过 WebSocket ping/pong 测量 RTT，估算本机与服务器的时钟差（本地时间 - 服务器时间）
  function handleClockPong(serverTime) {
    var sentAt = app.pingSentAt
    app.pingSentAt = 0
    var now = Date.now()
    var ts = Number(serverTime)
    if (!sentAt || !isFinite(ts) || ts <= 0) return
    var rtt = Math.max(0, now - sentAt)
    var offset = sentAt - ts + rtt / 2
    app.pongSamples.push({ rtt: rtt, offset: offset })
    if (app.pongSamples.length > 8) app.pongSamples.shift()
    var best = app.pongSamples[0]
    for (var i = 1; i < app.pongSamples.length; i++) {
      if (app.pongSamples[i].rtt < best.rtt) best = app.pongSamples[i]
    }
    app.clockOffset = best.offset
    app.clockRtt = best.rtt
  }

  function sendClockPing() {
    var ws = app.ws
    if (!ws || ws.readyState !== 1) return
    var now = Date.now()
    if (app.pingSentAt && now - app.pingSentAt < 1500) return
    app.pingSentAt = now
    try {
      ws.send(JSON.stringify({ type: 'ping' }))
    } catch (e) {}
  }

  function connectWs() {
    if (!app.token) return
    closeWs()
    var protocol = location.protocol === 'https:' ? 'wss' : 'ws'
    var ws = new WebSocket(protocol + '://' + location.host + '/ktv/ws?k=' + encodeURIComponent(app.token))
    app.ws = ws
    ws.onopen = function () {
      app.wsConnected = true
      app.retry = 0
      app.online = true
      setConnectionState('online')
      renderPhoneAudioControl()
      sendClockPing()
      // 重连后主动拉取一次会话，避免按钮停留在断线前的旧状态
      refreshSession()
      refreshIndexCounts()
      syncFavoritesWithHost()
      scheduleSnapshotSave()
      checkAssetVersion()
    }
    ws.onmessage = function (event) {
      var message
      try {
        message = JSON.parse(event.data)
      } catch (e) {
        return
      }
      handleWsMessage(message)
    }
    ws.onclose = function () {
      if (app.capture.recording || app.capture.recordRecorder || app.capture.recordTimer) void stopPhoneLocalRecorder(true)
      app.ws = null
      app.wsConnected = false
      if (!app.token) return
      app.online = navigator.onLine !== false
      app.retry += 1
      setConnectionState(app.online ? 'reconnecting' : 'offline')
      renderPhoneAudioControl()
      var delay = Math.min(MAX_RETRY_DELAY, 1000 * Math.pow(2, app.retry - 1))
      scheduleReconnect(delay)
    }
  }

  function handleWsMessage(message) {
    if (!message || !message.type) return
    if (!app.snapshot) app.snapshot = {}
    switch (message.type) {
      case 'snapshot':
        app.snapshot = message.data
        refreshPlaybackSync(message.data && message.data.sync)
        render()
        syncAudio()
        scheduleSnapshotSave()
        break
      case 'pong':
        handleClockPong(message.data)
        break
      case 'sync':
        refreshPlaybackSync(message.data)
        break
      case 'state':
        app.snapshot.state = message.data
        renderNowPlaying()
        syncAudio()
        break
      case 'nowPlaying':
        app.snapshot.nowPlaying = message.data || null
        renderNowPlaying()
        syncAudio()
        syncLyricsForCurrent()
        scheduleSnapshotSave()
        break
      case 'queue':
        app.snapshot.queue = message.data
        renderQueue()
        renderNowPlaying()
        scheduleSnapshotSave()
        break
      case 'history':
        app.snapshot.history = message.data
        renderHistory()
        scheduleSnapshotSave()
        break
      case 'cover':
        app.snapshot.coverUrl = message.data || ''
        renderNowPlaying()
        scheduleSnapshotSave()
        break
      case 'lyric':
        app.lyric = message.data || app.lyric
        if (app.snapshot) app.snapshot.lyric = message.data || app.snapshot.lyric
        renderLyricControls()
        scheduleSnapshotSave()
        break
      case 'vocal':
        app.vocal = {
          mode: (message.data && message.data.mode) || 'original',
          guideLevel: message.data && typeof message.data.guideLevel === 'number' ? message.data.guideLevel : app.vocal.guideLevel,
        }
        if (app.snapshot) {
          app.snapshot.vocalMode = app.vocal.mode
          app.snapshot.guideLevel = app.vocal.guideLevel
        }
        renderVocalControls()
        scheduleSnapshotSave()
        break
      case 'pitch':
        app.pitch = Math.round(Number(message.data && message.data.semitones) || 0)
        if (app.snapshot) app.snapshot.pitch = app.pitch
        renderPitchControl()
        scheduleSnapshotSave()
        break
      case 'mic':
        app.mic = {
          volume: message.data && typeof message.data.volume === 'number' ? message.data.volume : app.mic.volume,
          muted: !!(message.data && message.data.muted),
          musicVolume: message.data && typeof message.data.musicVolume === 'number' ? message.data.musicVolume : app.mic.musicVolume,
        }
        if (app.snapshot) {
          app.snapshot.micVolume = app.mic.volume
          app.snapshot.micMuted = app.mic.muted
          app.snapshot.musicVolume = app.mic.musicVolume
        }
        renderMicControls()
        syncAudio()
        scheduleSnapshotSave()
        break
      case 'reverb':
        app.reverb = (message.data && message.data.preset) || 'off'
        if (app.snapshot) app.snapshot.reverb = app.reverb
        renderReverbControl()
        scheduleSnapshotSave()
        break
      case 'recording': {
        var wasRecording = app.recording
        var recordingData = message.data || {}
        app.recording = !!recordingData.recording
        app.recordingInfo = app.recording ? (recordingData.info || null) : null
        handleRecordingBroadcast(app.recording, app.recordingInfo, wasRecording)
        renderRecordControl()
        // 刚录完一首：若已打开录音页就顺手刷新列表
        if (!app.recording && app.recordingsLoaded) loadRecordings(true)
        break
      }
      case 'recordings':
        // 录音文件保存完成：已打开录音页时刷新，避免停止瞬间列表还没写完
        if (app.recordingsLoaded) loadRecordings(true)
        break
      case 'stem':
        if (message.data && message.data.stems) {
          app.stems = message.data.stems || {}
          app.stem = message.data.stem || null
          if (app.snapshot) {
            app.snapshot.stem = app.stem
            app.snapshot.stems = app.stems
          }
          var readyChanged = mergeStemReady(message.data.stemReady)
          scheduleSnapshotSave()
          renderStemProgress()
          renderQueue()
          if (readyChanged) {
            renderHistory()
            renderFavorites()
            renderResults()
            renderNowPlaying()
          }
        } else {
          app.stem = message.data || null
          renderStemProgress()
        }
        break
      case 'playback':
        app.playbackOwner = (message.data && message.data.owner) || 'desktop'
        app.playbackClientId = (message.data && message.data.clientId) || ''
        if (app.snapshot) {
          app.snapshot.playbackOwner = app.playbackOwner
          app.snapshot.browserClientId = app.playbackClientId
          app.snapshot.playUrl = (message.data && message.data.playUrl) || ''
        }
        renderOutputControls()
        renderRecordControl()
        syncAudio()
        scheduleSnapshotSave()
        break
      case 'action':
        handlePlaybackAction(message.data)
        break
      case 'score':
        if (message.data && typeof message.data.score === 'number') {
          toast('本首娱乐评分：' + message.data.score + ' 分（非专业评判）')
        }
        break
      case 'notice':
        toast(message.data && message.data.text)
        break
      case 'maxPerMember':
        if (app.snapshot) app.snapshot.maxPerMember = Number(message.data) || 0
        renderQueue()
        break
    }
  }

  function getState() {
    return (app.snapshot && app.snapshot.state) || {
      status: 'stoped',
      progress: 0,
      duration: 0,
      media: null,
      volume: 100,
      mute: false,
    }
  }

  function setCover(node, media, cachedUrl) {
    // 优先使用电脑端已缓存的本地封面，没有再回退到音源原始封面地址
    var pic = cachedUrl || (media && media.meta && media.meta.picUrl) || (media && media.picUrl)
    if (pic) {
      node.style.backgroundImage = 'url("' + String(pic).replace(/"/g, '%22') + '")'
      node.classList.add('has-img')
    } else {
      node.style.backgroundImage = ''
      node.classList.remove('has-img')
    }
  }

  /**
   * 本地操作与主机推送并发时，以「用户刚做的操作」为准：
   * 主机状态一旦追上目标值（或等待超时）就交还给主机真实状态。
   */
  function syncPending(state) {
    var now = Date.now()
    var revision = typeof state.revision === 'number' ? state.revision : null
    if (app.pendingPlay) {
      var play = app.pendingPlay
      var playConfirmed = revision == null
        ? state.status === play.target
        : revision > play.baseRev && state.status === play.target
      if (playConfirmed || now - play.at > PLAY_PENDING_TTL) app.pendingPlay = null
    }
    if (app.pendingVolume) {
      var volume = app.pendingVolume
      var hostVolume = state.mute ? 0 : (state.volume || 0)
      var volumeMatched = Math.abs(hostVolume - volume.target) <= ECHO_EPSILON
      var volumeConfirmed = revision == null ? volumeMatched : revision > volume.baseRev && volumeMatched
      if (volumeConfirmed || now - volume.at > VOLUME_PENDING_TTL) app.pendingVolume = null
    }
  }

  function getEffectiveStatus() {
    var pending = app.pendingPlay
    if (pending && Date.now() - pending.at <= PLAY_PENDING_TTL) return pending.target
    return getState().status
  }

  function renderPlayState(playing) {
    var sheetToggle = $('sheet-toggle')
    var label = playing ? '暂停' : '播放'
    dom.hero.classList.toggle('is-playing', playing)
    for (var i = 0; i < dom.playButtons.length; i++) {
      dom.playButtons[i].classList.toggle('is-playing', playing)
      dom.playButtons[i].setAttribute('aria-label', label)
    }
    if (sheetToggle) sheetToggle.textContent = label
  }

  function render() {
    if (!app.snapshot) return
    dom.hostName.textContent = app.snapshot.hostName || '家庭K歌'
    if (app.snapshot.lyric) app.lyric = app.snapshot.lyric
    if (app.snapshot.vocalMode) app.vocal.mode = app.snapshot.vocalMode
    if (typeof app.snapshot.guideLevel === 'number') app.vocal.guideLevel = app.snapshot.guideLevel
    if (typeof app.snapshot.pitch === 'number') app.pitch = Math.round(app.snapshot.pitch)
    if (typeof app.snapshot.micVolume === 'number') app.mic.volume = app.snapshot.micVolume
    app.mic.muted = !!app.snapshot.micMuted
    if (typeof app.snapshot.musicVolume === 'number') app.mic.musicVolume = app.snapshot.musicVolume
    if (app.snapshot.reverb) app.reverb = app.snapshot.reverb
    app.recording = !!app.snapshot.recording
    app.recordingInfo = app.recording ? (app.snapshot.recordingInfo || null) : null
    app.stem = app.snapshot.stem || null
    app.stems = app.snapshot.stems || {}
    mergeStemReady(app.snapshot.stemReady)
    if (app.snapshot.playbackOwner) app.playbackOwner = app.snapshot.playbackOwner
    app.playbackClientId = app.snapshot.browserClientId || ''
    renderLyricControls()
    renderOutputControls()
    renderVocalControls()
    renderPitchControl()
    renderMicControls()
    renderReverbControl()
    renderRecordControl()
    renderNowPlaying()
    renderQueue()
    renderHistory()
    renderStemProgress()
    syncLyricsForCurrent()
  }

  function formatStemView(stem) {
    if (!stem) return null
    var status = stem.status
    if (status === 'ready' || status === 'idle') return null
    var raw = Number(stem.progress)
    var percent = isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw * 100))) : 0
    var text = ''
    if (status === 'caching') text = '正在缓存原曲 ' + percent + '%'
    else if (status === 'downloading-model') text = '伴奏模型下载中 ' + percent + '%'
    else if (status === 'decoding') text = '正在解码音频，准备分轨…'
    else if (status === 'processing') text = '伴奏分轨处理中 ' + percent + '%'
    else if (status === 'preparing') text = '伴奏分轨准备中…'
    else if (status === 'error') text = '伴奏分轨失败：' + (stem.message || '请稍后重试')
    else return null
    return { text: text, percent: percent, error: status === 'error' }
  }

  function getStemView(stem) {
    if (!stem) return null
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    var musicId = nowPlaying && nowPlaying.musicInfo && nowPlaying.musicInfo.id
    if (musicId && stem.musicId && musicId !== stem.musicId) return null
    return formatStemView(stem)
  }

  function getQueueStemView(musicInfo) {
    if (!musicInfo || !musicInfo.id || !app.stems) return null
    return formatStemView(app.stems[musicInfo.id])
  }

  function renderStemProgress() {
    var view = getStemView(app.stem)
    if (dom.heroStem) {
      dom.heroStem.hidden = !view
      if (view) {
        dom.heroStem.classList.toggle('is-error', !!view.error)
        dom.heroStemText.textContent = view.text
        dom.heroStemProgress.style.width = (view.error ? 100 : view.percent) + '%'
      }
    }
    if (dom.sheetStem) {
      dom.sheetStem.hidden = !view
      if (view) {
        dom.sheetStem.classList.toggle('is-error', !!view.error)
        dom.sheetStem.textContent = view.text
      }
    }
  }

  // 手机端遥控面板里的歌词字号 / 偏移显示
  function renderLyricControls() {
    var font = Math.min(2, Math.max(0, Math.floor(Number(app.lyric && app.lyric.font) || 0)))
    var offset = Number(app.lyric && app.lyric.offset) || 0
    dom.lyricFontVal.textContent = ['偏小', '标准', '偏大'][font]
    dom.lyricOffsetVal.textContent = (offset > 0 ? '+' : '') + offset + 's'
    if (dom.lyricsView) dom.lyricsView.dataset.font = String(font)
  }

  /* ---------- 歌词页 ---------- */

  function getCurrentLyricQueueId() {
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    return (nowPlaying && nowPlaying.queueId) || ''
  }

  function updateLyricsTitle() {
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    var info = nowPlaying && nowPlaying.musicInfo
    if (dom.lyricsTitle) dom.lyricsTitle.textContent = info ? (info.name || '歌词') : '歌词'
    if (dom.lyricsState) dom.lyricsState.textContent = info && info.singer ? info.singer : ''
  }

  function setLyricsPanelEmpty(text) {
    if (dom.lyricsEmpty) {
      dom.lyricsEmpty.textContent = text
      dom.lyricsEmpty.hidden = false
    }
    if (dom.lyricsView) dom.lyricsView.hidden = true
  }

  function syncLyricsForCurrent() {
    var queueId = getCurrentLyricQueueId()
    var view = app.lyricsView
    if (!queueId) {
      view.queueId = ''
      view.lines = []
      view.nodes = []
      view.activeLine = -1
      view.activeWord = -1
      view.userScrollAt = 0
      if (dom.lyricsList) dom.lyricsList.innerHTML = ''
      if (dom.lyricsTitle) dom.lyricsTitle.textContent = '歌词'
      if (dom.lyricsState) dom.lyricsState.textContent = ''
      setLyricsPanelEmpty('点歌后这里会显示逐字歌词')
      return
    }
    updateLyricsTitle()
    if (queueId === view.queueId) return
    loadLyrics(queueId)
  }

  function loadLyrics(queueId) {
    var view = app.lyricsView
    view.queueId = queueId
    view.lines = []
    view.nodes = []
    view.activeLine = -1
    view.activeWord = -1
    view.userScrollAt = 0
    if (dom.lyricsList) dom.lyricsList.innerHTML = ''
    setLyricsPanelEmpty('歌词加载中…')
    api('/lyric?queueId=' + encodeURIComponent(queueId)).then(function (data) {
      if (app.lyricsView.queueId !== queueId) return
      app.lyricsView.lines = (data && data.lines) || []
      if (app.lyricsView.lines.length) {
        renderLyricsLines()
        updateLyricHighlight(true)
        if (app.tab === 'lyrics') scrollLyricToLine(app.lyricsView.activeLine, false)
      } else {
        setLyricsPanelEmpty('这首歌暂时没有歌词，跟着旋律唱吧')
      }
    }).catch(function (err) {
      if (app.lyricsView.queueId !== queueId) return
      setLyricsPanelEmpty((err && err.message) || '歌词加载失败')
    })
  }

  function renderLyricsLines() {
    var view = app.lyricsView
    if (!dom.lyricsList) return
    dom.lyricsList.innerHTML = ''
    view.nodes = []
    if (dom.lyricsEmpty) dom.lyricsEmpty.hidden = true
    if (dom.lyricsView) dom.lyricsView.hidden = false
    view.lines.forEach(function (line, index) {
      var lineEl = el('div', 'lyric-line')
      lineEl.dataset.index = String(index)
      var wordEls = []
      if (line.words && line.words.length) {
        line.words.forEach(function (word) {
          var span = el('span', 'w', word.text)
          lineEl.appendChild(span)
          wordEls.push(span)
        })
      } else {
        var span = el('span', 'w', line.text || '')
        lineEl.appendChild(span)
        wordEls.push(span)
      }
      lineEl.addEventListener('click', function () {
        if (view.queueId !== getCurrentLyricQueueId()) return
        var ms = Number(line.start) || 0
        control('seek', Math.max(0, ms / 1000))
      })
      dom.lyricsList.appendChild(lineEl)
      view.nodes.push({ lineEl: lineEl, wordEls: wordEls })
    })
  }

  function scrollLyricToLine(index, smooth) {
    var viewEl = dom.lyricsView
    var node = app.lyricsView.nodes[index]
    if (!viewEl || !node || viewEl.hidden) return
    var viewRect = viewEl.getBoundingClientRect()
    var lineRect = node.lineEl.getBoundingClientRect()
    if (!viewRect.height) return
    var target = viewEl.scrollTop + (lineRect.top + lineRect.height / 2) - (viewRect.top + viewRect.height / 2)
    target = Math.max(0, target)
    app.lyricsView.programmaticScrollAt = Date.now()
    try {
      viewEl.scrollTo({ top: target, behavior: smooth ? 'smooth' : 'auto' })
    } catch (e) {
      viewEl.scrollTop = target
    }
  }

  // 歌词页当前播放时间：本机独立播放歌曲时直接用本机音频时间，否则用主机时钟+网络延迟补偿
  function getLyricViewTime() {
    var audio = app.audio
    if (isPhoneMusicActive() && audio && app.audioQueueId && audio.readyState >= 1 && !audio.seeking) {
      return Number(audio.currentTime) || 0
    }
    return getLiveSongProgress(getState().progress)
  }

  function updateLyricHighlight(force) {
    var view = app.lyricsView
    if (!view.lines.length) return
    if (view.queueId !== getCurrentLyricQueueId()) return
    var offset = Number(app.lyric && app.lyric.offset) || 0
    var ms = (getLyricViewTime() + offset) * 1000
    var lines = view.lines
    var index = -1
    for (var i = 0; i < lines.length; i++) {
      if (ms < lines[i].start) break
      index = i
    }
    if (index !== view.activeLine || force) {
      for (var j = 0; j < view.nodes.length; j++) {
        var node = view.nodes[j]
        node.lineEl.classList.toggle('is-active', j === index)
        node.lineEl.classList.toggle('is-past', j < index)
        for (var k = 0; k < node.wordEls.length; k++) {
          node.wordEls[k].classList.remove('is-sung')
          node.wordEls[k].classList.remove('is-current')
        }
      }
      view.activeLine = index
      view.activeWord = -1
      if (index >= 0 && app.tab === 'lyrics') {
        var now = Date.now()
        if (!view.userScrollAt || now - view.userScrollAt >= 4000) scrollLyricToLine(index, true)
      }
    }
    if (index < 0) return
    var words = lines[index].words || []
    if (!words.length) return
    var current = -1
    for (var w = 0; w < words.length; w++) {
      if (ms < words[w].start) break
      current = w
      if (ms < words[w].end) break
    }
    if (current === view.activeWord) return
    view.activeWord = current
    var nodeCurrent = view.nodes[index]
    if (!nodeCurrent) return
    for (var n = 0; n < nodeCurrent.wordEls.length; n++) {
      nodeCurrent.wordEls[n].classList.toggle('is-sung', n <= current)
      nodeCurrent.wordEls[n].classList.toggle('is-current', n === current)
    }
  }

  function tickLyricsPage() {
    var view = app.lyricsView
    if (!view.userScrollAt) return
    if (Date.now() - view.userScrollAt >= 4000) {
      view.userScrollAt = 0
      if (view.activeLine >= 0) scrollLyricToLine(view.activeLine, true)
    }
  }

  function nearestGuideIndex(level) {
    var best = 0
    for (var i = 1; i < GUIDE_LEVELS.length; i++) {
      if (Math.abs(GUIDE_LEVELS[i] - level) < Math.abs(GUIDE_LEVELS[best] - level)) best = i
    }
    return best
  }

  // 演唱声态：原唱 / 伴唱 / 导唱，导唱额外显示原音占比
  function renderVocalControls() {
    if (!dom.vocalSeg) return
    var mode = app.vocal.mode || 'original'
    var buttons = dom.vocalSeg.querySelectorAll('[data-vocal]')
    for (var i = 0; i < buttons.length; i++) buttons[i].classList.toggle('is-active', buttons[i].dataset.vocal === mode)
    dom.guideRow.hidden = mode !== 'guide'
    var level = Number(app.vocal.guideLevel)
    if (!isFinite(level)) level = 0.3
    dom.guideVal.textContent = Math.round(level * 100) + '%'
  }

  // 升降调显示：0 显示“原调”，升为 +N，降为 -N
  function renderPitchControl() {
    var semitones = Math.round(Number(app.pitch) || 0)
    semitones = Math.min(6, Math.max(-6, semitones))
    dom.pitchVal.textContent = semitones === 0 ? '原调' : (semitones > 0 ? '+' : '') + semitones
  }

  /**
   * 伴奏/人声音量待确认：主机广播追上目标值（或等待超时）就交还主机真实值，
   * 避免连调时旧回包把滑块和数字拉回去
   */
  function confirmMicPending() {
    var now = Date.now()
    var keys = ['volume', 'musicVolume']
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i]
      var pending = app.pendingMic[key]
      if (!pending) continue
      var value = Number(app.mic[key])
      if (!isFinite(value)) value = 0
      var hostPercent = Math.round(Math.min(1, Math.max(0, value)) * 100)
      if (Math.abs(hostPercent - pending.target) <= ECHO_EPSILON || now - pending.at > VOLUME_PENDING_TTL) {
        app.pendingMic[key] = null
      }
    }
  }

  // 伴奏 / 人声音量与麦克风静音显示
  function renderMicControls() {
    if (!dom.micVolume) return
    confirmMicPending()
    var music = Math.round(Math.min(1, Math.max(0, Number(app.mic.musicVolume) || 0)) * 100)
    var mic = Math.round(Math.min(1, Math.max(0, Number(app.mic.volume) || 0)) * 100)
    // 拖动中或待主机确认时以本地目标为准，避免与主机旧回包打架
    if (!app.micDragging.musicVolume) {
      if (app.pendingMic.musicVolume) music = app.pendingMic.musicVolume.target
      dom.musicVolume.value = String(music)
      dom.musicVolumeVal.textContent = String(music)
    }
    if (!app.micDragging.volume) {
      if (app.pendingMic.volume) mic = app.pendingMic.volume.target
      dom.micVolume.value = String(mic)
      dom.micVolumeVal.textContent = String(mic)
    }
    var muted = !!app.mic.muted
    dom.micMute.classList.toggle('is-active', muted)
    dom.micMute.setAttribute('aria-pressed', muted ? 'true' : 'false')
    dom.micMute.textContent = muted ? '取消静音' : '静音'
  }

  // 混响预设按钮高亮
  function renderReverbControl() {
    for (var i = 0; i < dom.reverbBtns.length; i++) {
      var btn = dom.reverbBtns[i]
      btn.classList.toggle('is-active', btn.getAttribute('data-reverb') === app.reverb)
    }
  }

  /* ---------- 发声渠道与浏览器输出设备 ---------- */

  function getOrCreateClientId() {
    var id = ''
    try {
      id = localStorage.getItem(CLIENT_KEY) || ''
    } catch (e) {}
    if (!id) {
      id = 'phone_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
      try {
        localStorage.setItem(CLIENT_KEY, id)
      } catch (e) {}
    }
    return id
  }

  function isPhoneBrowserActive() {
    // 手机不作为主发声/进度上报端；每台手机是否跟随播放歌曲由本机独立开关控制
    return false
  }

  function isPhoneMusicActive() {
    return !!app.phoneMusicEnabled && !!app.token && phoneMusicSupported()
  }

  function supportsOutputDeviceSelect() {
    return typeof HTMLMediaElement !== 'undefined' &&
      typeof HTMLMediaElement.prototype.setSinkId === 'function' &&
      !!(navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function')
  }

  function updateOutputDeviceSelect() {
    var select = dom.outputDevice
    if (!select) return
    var list = [{ deviceId: '', label: '系统默认输出' }].concat(app.soundDevices)
    var key = list.map(function (item) { return item.deviceId + ':' + item.label }).join('|')
    if (select.dataset.optionsKey !== key) {
      select.dataset.optionsKey = key
      select.innerHTML = ''
      list.forEach(function (item) {
        var option = document.createElement('option')
        option.value = item.deviceId
        option.textContent = item.label
        select.appendChild(option)
      })
    }
    select.value = app.audioSinkId || ''
  }

  function renderOutputControls() {
    if (!dom.outputSeg) return
    var owner = app.playbackOwner === 'browser' || app.playbackOwner === 'both' ? app.playbackOwner : 'desktop'
    var buttons = dom.outputSeg.querySelectorAll('[data-output]')
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].classList.toggle('is-active', buttons[i].dataset.output === owner)
    }
    var active = isPhoneBrowserActive()
    if (dom.outputDeviceRow) dom.outputDeviceRow.hidden = !(active && app.soundDevicesSupported)
    updateOutputDeviceSelect()
    if (dom.outputHint) {
      if (owner === 'desktop') {
        dom.outputHint.textContent = '当前由电脑播放器发声；手机默认不发声，可在下方单独开启本机播放歌曲。'
      } else if (owner === 'both') {
        dom.outputHint.textContent = '当前电脑与大屏浏览器同时发声；手机默认不发声，可在下方单独开启本机播放歌曲。'
      } else {
        dom.outputHint.textContent = '当前由大屏浏览器发声；手机默认不发声，可在下方单独开启本机播放歌曲。'
      }
    }
  }

  function applyAudioSinkId(audio) {
    if (!audio || typeof audio.setSinkId !== 'function') return
    var sinkId = app.audioSinkId || ''
    audio.setSinkId(sinkId).catch(function () {
      if (!sinkId) {
        toast('浏览器输出设备切换失败')
        return
      }
      app.audioSinkId = ''
      try { localStorage.removeItem(SINK_KEY) } catch (e) {}
      audio.setSinkId('').catch(function () {})
      refreshSoundDevices()
    })
  }

  function refreshSoundDevices() {
    app.soundDevicesSupported = supportsOutputDeviceSelect()
    if (!app.soundDevicesSupported) {
      app.soundDevices = []
      renderOutputControls()
      return
    }
    navigator.mediaDevices.enumerateDevices().then(function (devices) {
      var list = []
      devices.forEach(function (device) {
        if (device.kind !== 'audiooutput') return
        if (!device.deviceId || device.deviceId === 'default' || device.deviceId === 'communications') return
        list.push({ deviceId: device.deviceId, label: device.label || ('输出设备 ' + (list.length + 1)) })
      })
      app.soundDevices = list
      if (app.audioSinkId && !list.some(function (item) { return item.deviceId === app.audioSinkId })) {
        app.audioSinkId = ''
        try { localStorage.removeItem(SINK_KEY) } catch (e) {}
        applyAudioSinkId(app.audio)
      }
      renderOutputControls()
    }).catch(function () {
      app.soundDevices = []
      renderOutputControls()
    })
  }

  function reportProgress(payload) {
    if (!isPhoneBrowserActive() || !app.token) return
    var audio = app.audio
    var body = payload
    if (!body) {
      if (!audio) return
      body = {
        progress: Number(audio.currentTime) || 0,
        duration: isFinite(audio.duration) && audio.duration > 0 ? audio.duration : getState().duration || 0,
        status: audio.paused ? 'paused' : 'playing',
      }
    }
    body.clientId = app.clientId
    api('/progress', { method: 'POST', body: body }).catch(function () {})
  }

  function reportProgressBeat() {
    if (!isPhoneBrowserActive()) return
    var audio = app.audio
    if (!audio || !app.audioQueueId || audio.paused) return
    reportProgress()
  }

  // 实时播放进度时钟：记录主机下发的进度与本地接收时刻，供音频对齐与进度条显示
  function refreshPlaybackSync(data) {
    if (!data || typeof data !== 'object') return
    var queueId = typeof data.queueId === 'string' ? data.queueId : ''
    var status = data.status === 'playing' ? 'playing' : data.status === 'paused' ? 'paused' : 'stoped'
    var progress = Number(data.progress)
    if (!isFinite(progress) || progress < 0) progress = 0
    var duration = Number(data.duration)
    if (!isFinite(duration) || duration < 0) duration = 0
    // 用主机时间戳换算到本机时钟：优先使用 ping/pong 测得的时钟差（含网络延迟补偿），
    // 还未测出时退化为最小单程延迟样本，避免网络抖动造成进度回跳
    var arrivedAt = Date.now()
    var serverAt = Number(data.at)
    var offset = 0
    if (isFinite(serverAt) && serverAt > 0) {
      if (app.clockOffset != null) {
        offset = app.clockOffset
        app.playbackSyncOffset = offset
      } else {
        var sample = arrivedAt - serverAt
        if (app.playbackSyncOffset == null) app.playbackSyncOffset = sample
        else if (sample < app.playbackSyncOffset) app.playbackSyncOffset = sample
        else app.playbackSyncOffset += 0.05
        offset = app.playbackSyncOffset
      }
      app.playbackSync = {
        queueId: queueId,
        status: status,
        progress: progress,
        duration: duration,
        at: serverAt + offset,
        playbackOwner: data.playbackOwner || 'desktop',
      }
    } else {
      app.playbackSyncOffset = null
      app.playbackSync = {
        queueId: queueId,
        status: status,
        progress: progress,
        duration: duration,
        at: arrivedAt,
        playbackOwner: data.playbackOwner || 'desktop',
      }
    }
    var state = app.snapshot && app.snapshot.state
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    if (state && nowPlaying && nowPlaying.queueId === queueId) {
      state.progress = progress
      state.duration = duration || state.duration
      state.status = status
      updatePlaybackProgressUi(progress, duration || state.duration)
    }
    alignPhoneMusicAudio()
  }

  function getSyncTargetProgress() {
    var sync = app.playbackSync
    if (!sync || !sync.queueId) return null
    var progress = sync.progress
    if (sync.status === 'playing') progress += Math.max(0, Date.now() - sync.at) / 1000
    if (sync.duration > 0) progress = Math.min(sync.duration, Math.max(0, progress))
    return Math.max(0, progress)
  }

  // 当前歌曲的实时进度（无同步时钟时回退到传入值）
  function getLiveSongProgress(fallback) {
    var sync = app.playbackSync
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    if (sync && sync.queueId && nowPlaying && sync.queueId === nowPlaying.queueId) {
      var target = getSyncTargetProgress()
      if (target != null) return target
    }
    return Number(fallback) || 0
  }

  function updatePlaybackProgressUi(progress, duration) {
    var state = getState()
    if (!duration) duration = Number(state.duration) || 0
    var clamped = Math.max(0, Math.min(progress || 0, duration || Infinity))
    var percent = duration ? Math.min(100, clamped / duration * 100) : 0
    if (dom.heroProgress) dom.heroProgress.style.width = percent + '%'
    if (dom.heroCur) dom.heroCur.textContent = formatTime(clamped)
    if (dom.heroDur) dom.heroDur.textContent = formatTime(duration)
    if (dom.seekCur) dom.seekCur.textContent = formatTime(clamped)
    if (dom.seekDur) dom.seekDur.textContent = formatTime(duration)
    if (!app.seekDragging && dom.seekInput) dom.seekInput.value = duration ? String(Math.round(percent)) : '0'
  }

  function setAudioPlaybackRate(audio, rate) {
    var next = Math.round(rate * 1000) / 1000
    var current = Number(audio.playbackRate) || 1
    if (Math.abs(current - next) < 0.0005) return
    try { audio.playbackRate = next } catch (e) {}
  }

  // 把本机音乐播放进度对齐到主机实时进度：偏差大时跳转（带冷却避免频繁 seek 卡顿），
  // 偏差较小时用小幅速率修正平滑追上，并带回差避免速率反复切换
  function alignPhoneMusicAudio() {
    if (!isPhoneMusicActive()) return
    var audio = app.audio
    if (!audio || !app.audioQueueId) return
    var sync = app.playbackSync
    if (!sync || !sync.queueId || sync.queueId !== app.audioQueueId) return
    if (audio.readyState < 1) return
    var target = getSyncTargetProgress()
    if (target == null) return
    var now = Date.now()
    if (sync.status !== 'playing') {
      if (audio.paused && !audio.seeking && Math.abs((Number(audio.currentTime) || 0) - target) > 0.25 && now - app.audioLastAlignSeekAt > 600) {
        try {
          audio.currentTime = target
          app.audioLastAlignSeekAt = now
        } catch (e) {}
      }
      app.audioRateAdjusting = false
      setAudioPlaybackRate(audio, 1)
      return
    }
    if (audio.paused || audio.seeking || audio.readyState < 2) return
    if (now - app.audioLastAlignSeekAt < 1200) return
    var drift = (Number(audio.currentTime) || 0) - target
    var abs = Math.abs(drift)
    if (abs > 0.25) {
      try {
        audio.currentTime = Math.max(0, target)
        app.audioLastAlignSeekAt = now
      } catch (e) {}
      app.audioRateAdjusting = false
      setAudioPlaybackRate(audio, 1)
      return
    }
    if (abs > (app.audioRateAdjusting ? 0.02 : 0.05)) {
      app.audioRateAdjusting = true
      var rate = 1 - drift * 0.35
      if (rate > 1.04) rate = 1.04
      if (rate < 0.96) rate = 0.96
      setAudioPlaybackRate(audio, rate)
    } else if (app.audioRateAdjusting) {
      app.audioRateAdjusting = false
      setAudioPlaybackRate(audio, 1)
    }
  }

  function ensureAudio() {
    if (app.audio) return app.audio
    var audio = new Audio()
    audio.preload = 'auto'
    audio.addEventListener('loadedmetadata', function () {
      if (app.audioPendingSeek > 0) {
        var target = app.audioPendingSeek
        app.audioPendingSeek = 0
        var live = getLiveSongProgress(target)
        if (live != null) target = live
        try {
          if (isFinite(audio.duration) && audio.duration > 0) target = Math.min(target, Math.max(0, audio.duration - 0.2))
          audio.currentTime = target
          app.audioLastAlignSeekAt = Date.now()
        } catch (e) {}
      }
    })
    audio.addEventListener('ended', function () {
      reportProgress({ ended: true })
    })
    audio.addEventListener('play', function () {
      app.audioBlocked = false
    })
    audio.addEventListener('playing', function () {
      app.audioLastAlignSeekAt = 0
      app.audioRateAdjusting = false
      alignPhoneMusicAudio()
    })
    audio.addEventListener('pause', function () {
      if (!audio.ended) reportProgress()
    })
    audio.addEventListener('error', function () {
      if (isPhoneMusicActive()) toast('音频加载失败，请检查网络后重试')
    })
    app.audio = audio
    applyAudioSinkId(audio)
    return audio
  }

  function applyAudioVolume(audio, state) {
    var volume = typeof state.volume === 'number' ? state.volume : 100
    var base = Math.max(0, Math.min(1, volume / 100))
    var musicVolume = typeof app.mic.musicVolume === 'number' ? app.mic.musicVolume : 1
    var target = base * Math.max(0, Math.min(1, musicVolume))
    audio.volume = state.mute ? 0 : target
  }

  // 把主机的播放状态/进度同步到本机 <audio>（仅本机独立开启“播放歌曲音乐”时生效）
  function syncAudio() {
    renderOutputControls()
    var snapshot = app.snapshot
    if (!isPhoneMusicActive()) {
      if (app.audio && !app.audio.paused) app.audio.pause()
      if (app.audio) {
        app.audioRateAdjusting = false
        setAudioPlaybackRate(app.audio, 1)
      }
      app.audioQueueId = null
      app.audioPlayUrl = ''
      return
    }
    if (!snapshot) return
    var playUrl = snapshot.playUrl || ''
    var nowPlaying = snapshot.nowPlaying
    var queueId = (nowPlaying && nowPlaying.queueId) || ''
    if (!playUrl || !queueId) {
      if (app.audio && !app.audio.paused) app.audio.pause()
      if (app.audio) {
        app.audioRateAdjusting = false
        setAudioPlaybackRate(app.audio, 1)
      }
      app.audioQueueId = null
      app.audioPlayUrl = ''
      return
    }
    if (!app.token) return
    var audio = ensureAudio()
    var state = getState()
    applyAudioVolume(audio, state)
    if (app.audioQueueId !== queueId || app.audioPlayUrl !== playUrl) {
      var changedQueue = app.audioQueueId !== queueId
      var currentAt = Number(audio.currentTime) || 0
      app.audioQueueId = queueId
      app.audioPlayUrl = playUrl
      var fallbackProgress = Number(state.progress) > 1 ? Number(state.progress) : (changedQueue ? 0 : currentAt)
      var resumeAt = getLiveSongProgress(fallbackProgress)
      app.audioPendingSeek = resumeAt > 0 ? resumeAt : 0
      app.audioRateAdjusting = false
      setAudioPlaybackRate(audio, 1)
      audio.src = playUrl + '?k=' + encodeURIComponent(app.token)
      audio.load()
    }
    if (state.status === 'playing') {
      if (audio.paused) {
        var promise = audio.play()
        if (promise && promise.catch) {
          promise.catch(function () {
            if (!app.audioBlocked) {
              app.audioBlocked = true
              toast('浏览器拦截了播放，请点「开启本机播放歌曲」重新开启')
            }
          })
        }
      }
    } else if (!audio.paused) {
      audio.pause()
    }
    // 对齐到主机实时进度时钟（电脑端记录进度条）
    alignPhoneMusicAudio()
  }

  function handlePlaybackAction(data) {
    if (!data || !isPhoneBrowserActive()) return
    var audio = app.audio
    if (!audio) return
    if (data.action === 'play') {
      if (!audio.src) {
        syncAudio()
        return
      }
      var promise = audio.play()
      if (promise && promise.catch) promise.catch(function () {})
    } else if (data.action === 'pause') {
      audio.pause()
    } else if (data.action === 'seek') {
      var value = Math.max(0, Number(data.value) || 0)
      app.audioSeekGuardAt = Date.now()
      try { audio.currentTime = value } catch (e) {}
      reportProgress()
    } else if (data.action === 'replay') {
      app.audioSeekGuardAt = Date.now()
      try { audio.currentTime = 0 } catch (e) {}
      var replayPromise = audio.play()
      if (replayPromise && replayPromise.catch) replayPromise.catch(function () {})
      reportProgress()
    }
  }

  function setOutputChannel(owner) {
    if (!app.token || !app.snapshot) return
    if (owner === 'desktop') {
      if (app.playbackOwner === 'desktop') return
      app.playbackOwner = 'desktop'
      app.playbackClientId = ''
      app.snapshot.playbackOwner = 'desktop'
      app.snapshot.browserClientId = ''
      app.snapshot.playUrl = ''
      syncAudio()
      renderRecordControl()
      api('/playback', { method: 'POST', body: { owner: 'desktop' } }).then(function () {
        toast('已切换为电脑发声')
      }).catch(function (err) {
        toast(err.message || '切换失败')
        refreshSession().catch(function () {})
      })
      return
    }
    // 电脑 + 大屏同时发声：本机不出声，只负责下发切换
    if (owner === 'both') {
      if (app.playbackOwner === 'both') return
      if (app.audio && !app.audio.paused) app.audio.pause()
      app.audioQueueId = null
      app.playbackOwner = 'both'
      app.playbackClientId = ''
      app.snapshot.playbackOwner = 'both'
      app.snapshot.browserClientId = ''
      app.snapshot.playUrl = ''
      syncAudio()
      renderRecordControl()
      api('/playback', { method: 'POST', body: { owner: 'both' } }).then(function () {
        toast('已切换为电脑 + 大屏同时发声')
      }).catch(function (err) {
        toast(err.message || '切换失败')
        refreshSession().catch(function () {})
      })
      return
    }
    // 仅大屏浏览器发声：手机不出声，只负责下发切换
    if (owner === 'browser') {
      if (app.playbackOwner === 'browser') return
      var prevOwner = app.playbackOwner
      if (app.audio && !app.audio.paused) app.audio.pause()
      app.audioQueueId = null
      app.playbackOwner = 'browser'
      app.playbackClientId = ''
      app.snapshot.playbackOwner = 'browser'
      app.snapshot.browserClientId = ''
      app.snapshot.playUrl = ''
      renderOutputControls()
      renderRecordControl()
      api('/playback', { method: 'POST', body: { owner: 'browser' } }).then(function () {
        toast('已切换为仅大屏浏览器发声')
      }).catch(function (err) {
        app.playbackOwner = prevOwner
        app.snapshot.playbackOwner = prevOwner
        renderOutputControls()
        renderRecordControl()
        toast(err.message || '切换失败')
        refreshSession().catch(function () {})
      })
      return
    }
  }

  /* ---------- 录音（只存在电脑上；仅桌面发声模式可用） ---------- */

  function renderRecordControl() {
    if (!dom.btnRecord) return
    dom.btnRecord.textContent = app.recording ? '停止录音' : '开始录音'
    dom.btnRecord.classList.toggle('is-active', app.recording)
    // 始终允许点击，仅大屏发声时点击后提示切换发声渠道，避免按钮禁用无反馈
    dom.btnRecord.disabled = false
    dom.btnRecord.title = ''
    if (dom.recordHint) {
      if (app.recordSource === 'phone') {
        dom.recordHint.textContent = '当前使用手机麦克风录音：手机本地录制人声并上传到电脑，电脑同步录制伴奏轨；未开唱时点击开始录音会在开唱后自动开始，请保持本页在前台。'
      } else {
        dom.recordHint.textContent = '当前使用电脑麦克风录音：电脑录制人声轨并同步录制伴奏轨；未开唱时点击开始录音会在开唱后自动开始，回放时可只听录音或叠加伴奏。'
      }
    }
    renderPhoneAudioControl()
  }

  function loadRecordings(silent) {
    if (app.recordingsLoading) return
    app.recordingsLoading = true
    if (!silent) dom.recordCount.textContent = '读取中…'
    api('/recordings').then(function (list) {
      app.recordings = list || []
      app.recordingsLoaded = true
      renderRecordings()
    }).catch(function (err) {
      if (!silent) {
        dom.recordCount.textContent = '读取失败'
        toast(err.message)
      }
    }).finally(function () {
      app.recordingsLoading = false
    })
  }

  function formatSize(bytes) {
    var size = Number(bytes) || 0
    if (size < 1024) return size + ' B'
    if (size < 1024 * 1024) return (size / 1024).toFixed(0) + ' KB'
    return (size / 1024 / 1024).toFixed(1) + ' MB'
  }

  function renderRecordings() {
    if (!dom.recordings) return
    if (recordingAudioId) stopRecordingPlayback()
    dom.recordCount.textContent = app.recordings.length + ' 首'
    dom.recordings.innerHTML = ''
    if (!app.recordings.length) {
      dom.recordings.appendChild(emptyBlock('🎙', '还没有录音，点上面的「开始录音」再唱一首吧'))
      return
    }
    app.recordings.forEach(function (item) {
      var musicInfo = item.musicInfo || {}
      var row = el('div', 'row')
      row.appendChild(el('span', 'row__cover', SOURCE_LABEL[musicInfo.source] || '♪'))

      var meta = el('div', 'row__meta')
      meta.appendChild(el('p', 'row__name', musicInfo.name || '未知歌曲'))
      meta.appendChild(el('p', 'row__sub', [
        musicInfo.singer || '未知歌手',
        formatTime(item.duration),
        formatSize(item.size),
      ].join(' · ')))
      row.appendChild(meta)

      var actions = el('div', 'row__actions')

      var playBtn = el('button', 'mini-btn mini-btn--text')
      playBtn.type = 'button'
      playBtn.setAttribute('aria-label', '回放录音')
      playBtn.dataset.mode = 'voice'
      playBtn.textContent = '回放'
      playBtn.addEventListener('click', function () {
        playRecording(item, playBtn, false)
      })
      actions.appendChild(playBtn)

      if (item.accompanimentUrl) {
        var accompBtn = el('button', 'mini-btn mini-btn--text')
        accompBtn.type = 'button'
        accompBtn.setAttribute('aria-label', '录音加伴奏回放')
        accompBtn.dataset.mode = 'accompaniment'
        accompBtn.textContent = '加伴奏'
        accompBtn.addEventListener('click', function () {
          playRecording(item, accompBtn, true)
        })
        actions.appendChild(accompBtn)
      }

      var downloadBtn = el('button', 'mini-btn mini-btn--text')
      downloadBtn.type = 'button'
      downloadBtn.setAttribute('aria-label', '下载录音')
      downloadBtn.textContent = '下载'
      downloadBtn.addEventListener('click', function () {
        downloadRecording(item)
      })
      actions.appendChild(downloadBtn)

      var delBtn = el('button', 'mini-btn')
      delBtn.type = 'button'
      delBtn.setAttribute('aria-label', '删除')
      delBtn.innerHTML = ICON_DEL
      delBtn.addEventListener('click', function () {
        if (!window.confirm('删除这段录音？删掉后无法恢复。')) return
        api('/recordings/' + encodeURIComponent(item.id), { method: 'DELETE' })
          .then(function (data) { toast(data.message || '已删除'); loadRecordings(true) })
          .catch(function (err) { toast(err.message) })
      })
      actions.appendChild(delBtn)

      row.appendChild(actions)
      dom.recordings.appendChild(row)
    })
  }

  // 下载录音到手机（通过浏览器下载）
  function downloadRecording(item) {
    var url = '/ktv/recording/' + encodeURIComponent(item.id) + '?k=' + encodeURIComponent(app.token) + '&download=1'
    var info = item.musicInfo || {}
    var name = info.name || '录音'
    if (info.singer) name += '-' + info.singer
    var link = document.createElement('a')
    link.href = url
    link.download = name + '.webm'
    link.rel = 'noopener'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    setTimeout(function () {
      if (link.parentNode) link.parentNode.removeChild(link)
    }, 200)
    toast('已开始下载：' + name + '.webm')
  }

  // 用内置浏览器播放录音：再次点击可停止；点另一条/另一种模式会先停掉当前播放，支持拖动进度
  var recordingAudio = null
  var recordingAccompAudio = null
  var recordingAudioId = ''
  var recordingMode = ''
  var recordingButton = null
  var recordingUseAccomp = false
  var recordingPlayerNode = null
  var recordingSlider = null
  var recordingCurEl = null
  var recordingDurEl = null
  var recordingSliderDragging = false
  function resetRecordingButtonText() {
    if (recordingButton) {
      recordingButton.textContent = recordingButton.dataset.mode === 'accompaniment' ? '加伴奏' : '回放'
    }
    recordingButton = null
  }
  function updateRecordingProgress() {
    if (!recordingAudio) return
    var cur = recordingAudio.currentTime || 0
    var dur = recordingAudio.duration
    if (!isFinite(dur) || dur <= 0) dur = 0
    if (recordingDurEl) recordingDurEl.textContent = formatTime(dur)
    if (recordingCurEl) recordingCurEl.textContent = formatTime(cur)
    if (recordingSlider) {
      if (dur > 0) recordingSlider.max = String(dur)
      if (!recordingSliderDragging) recordingSlider.value = String(Math.min(cur, dur || cur))
    }
  }
  function bindRecordingAudio(audio) {
    audio.addEventListener('loadedmetadata', updateRecordingProgress)
    audio.addEventListener('durationchange', updateRecordingProgress)
    audio.addEventListener('timeupdate', updateRecordingProgress)
    audio.addEventListener('ended', function () {
      if (recordingAudioId) stopRecordingPlayback()
    })
    audio.addEventListener('error', function () {
      if (recordingAudioId) stopRecordingPlayback()
    })
  }
  function removeRecordingPlayer() {
    if (recordingPlayerNode && recordingPlayerNode.parentNode) {
      recordingPlayerNode.parentNode.removeChild(recordingPlayerNode)
    }
    recordingPlayerNode = null
    recordingSlider = null
    recordingCurEl = null
    recordingDurEl = null
    recordingSliderDragging = false
  }
  function createRecordingPlayer(row, item) {
    removeRecordingPlayer()
    var box = el('div', 'recording-player')
    var cur = el('span', 'recording-player__time', '00:00')
    var slider = document.createElement('input')
    slider.type = 'range'
    slider.className = 'range recording-player__range'
    slider.min = '0'
    slider.max = String(Number(item.duration) || 0)
    slider.step = '0.1'
    slider.value = '0'
    slider.setAttribute('aria-label', '录音播放进度')
    slider.addEventListener('input', function () {
      var value = Number(slider.value) || 0
      if (recordingAudio) {
        try { recordingAudio.currentTime = value } catch (e) {}
      }
      if (recordingAccompAudio && recordingUseAccomp) {
        try { recordingAccompAudio.currentTime = value } catch (e) {}
      }
      if (recordingCurEl) recordingCurEl.textContent = formatTime(value)
    })
    var startDrag = function () { recordingSliderDragging = true }
    var endDrag = function () { recordingSliderDragging = false }
    slider.addEventListener('pointerdown', startDrag)
    slider.addEventListener('pointerup', endDrag)
    slider.addEventListener('pointercancel', endDrag)
    slider.addEventListener('touchstart', startDrag, { passive: true })
    slider.addEventListener('touchend', endDrag)
    slider.addEventListener('mousedown', startDrag)
    slider.addEventListener('mouseup', endDrag)
    var dur = el('span', 'recording-player__time', formatTime(Number(item.duration) || 0))
    box.appendChild(cur)
    box.appendChild(slider)
    box.appendChild(dur)
    if (row && row.parentNode) row.parentNode.insertBefore(box, row.nextSibling)
    else dom.recordings.appendChild(box)
    recordingPlayerNode = box
    recordingSlider = slider
    recordingCurEl = cur
    recordingDurEl = dur
  }
  function stopRecordingPlayback() {
    recordingAudioId = ''
    recordingMode = ''
    recordingUseAccomp = false
    if (recordingAudio && !recordingAudio.paused) recordingAudio.pause()
    if (recordingAccompAudio && !recordingAccompAudio.paused) recordingAccompAudio.pause()
    removeRecordingPlayer()
    resetRecordingButtonText()
  }
  function playRecording(item, button, withAccompaniment) {
    var mode = withAccompaniment && item.accompanimentUrl ? 'accompaniment' : 'voice'
    var playingSame = recordingAudioId === item.id && recordingMode === mode && recordingAudio && !recordingAudio.paused
    var row = button && button.parentNode ? button.parentNode.parentNode : null
    stopRecordingPlayback()
    if (playingSame) return
    if (!recordingAudio) {
      recordingAudio = new Audio()
      bindRecordingAudio(recordingAudio)
    }
    if (!recordingAccompAudio) {
      recordingAccompAudio = new Audio()
    }
    recordingAudioId = item.id
    recordingMode = mode
    recordingButton = button || null
    if (button) button.textContent = '停止'
    var tokenQuery = '?k=' + encodeURIComponent(app.token)
    var useAccomp = mode === 'accompaniment' && !!item.accompanimentUrl
    recordingUseAccomp = useAccomp
    recordingAudio.src = '/ktv/recording/' + encodeURIComponent(item.id) + tokenQuery
    if (useAccomp) {
      recordingAccompAudio.src = item.accompanimentUrl + tokenQuery
      recordingAccompAudio.currentTime = 0
    } else {
      recordingAccompAudio.pause()
      recordingAccompAudio.removeAttribute('src')
    }
    createRecordingPlayer(row, item)
    var playPromise = recordingAudio.play()
    if (useAccomp) {
      var accompPromise = recordingAccompAudio.play()
      if (accompPromise && accompPromise.catch) accompPromise.catch(function () {})
    }
    playPromise.then(function () {
      if (useAccomp) {
        try {
          if (Math.abs(recordingAccompAudio.currentTime - recordingAudio.currentTime) > 0.25) {
            recordingAccompAudio.currentTime = recordingAudio.currentTime
          }
        } catch (e) {}
      }
      updateRecordingProgress()
      toast('正在回放：' + ((item.musicInfo && item.musicInfo.name) || '录音') + (useAccomp ? '（含伴奏）' : ''))
    }).catch(function () {
      stopRecordingPlayback()
      toast('回放失败，请稍后重试')
    })
  }

  function toggleRecord() {
    var cap = app.capture
    if (app.recording) {
      // 手机本地录音先收尾并上传人声轨，再通知主机停止伴奏录制
      if (cap.recording || cap.recordRecorder || cap.recordTimer) void stopPhoneLocalRecorder(false)
      control('recording', { start: false })
      return
    }
    var source = app.recordSource === 'phone' ? 'phone' : 'desktop'
    if (source === 'phone') {
      if (window.isSecureContext === false || !phoneMonitorSupported()) {
        toast('当前环境无法使用手机麦克风录音，请通过 HTTPS 打开并允许麦克风权限')
        return
      }
      if (!phoneRecorderSupported()) {
        toast('当前浏览器不支持手机本地录音，请改用电脑麦克风')
        return
      }
      if (!app.wsConnected || !app.ws || app.ws.readyState !== 1) {
        toast('还没有连接上电脑，请稍候再试')
        return
      }
      if (dom.btnRecord) dom.btnRecord.disabled = true
      app.capture.pendingStart = true
      // 在用户点击手势内先申请麦克风权限并恢复 AudioContext，避免收到主机广播后再申请被浏览器拦截
      preparePhoneMicCapture().then(function () {
        return control('recording', { start: true, source: 'phone', clientId: app.clientId })
      }).then(function () {
        // 主机拒绝启动（未点歌/仅大屏发声等）时释放刚申请的麦克风
        setTimeout(function () {
          if (app.recording || app.capture.recording || app.capture.monitorEnabled || app.capture.monitorStarting) return
          destroyPhoneAudioSession()
          releasePhoneWakeLock()
          renderPhoneAudioControl()
        }, 1200)
      }).catch(function (err) {
        app.capture.pendingStart = false
        var message = '手机麦克风启动失败'
        if (err && err.name === 'NotAllowedError') message = '麦克风权限被拒绝：请在浏览器设置中允许本页面使用麦克风'
        else if (err && err.name === 'NotFoundError') message = '这台手机上没有找到可用的麦克风'
        else if (err && err.message) message = '手机麦克风启动失败：' + err.message
        toast(message)
        setMonitorTip(message, true)
      }).finally(function () {
        renderRecordControl()
      })
      return
    }
    app.capture.pendingStart = true
    control('recording', { start: true, source: 'desktop', clientId: app.clientId })
  }

  // 播放状态提示：优先展示播放器下发的加载/缓存/出错原因，避免只显示「准备中」让人误以为卡住
  function getPlaybackStatusLabel(state, media, playing, paused) {
    if (playing) return '演唱中'
    var hint = state && typeof state.statusText === 'string' ? state.statusText.trim() : ''
    if (state && state.status === 'error') return '播放失败' + (hint ? '：' + hint : '')
    if (hint) return hint
    if (paused) return '已暂停'
    if (media) return '正在加载/缓存歌曲…'
    return '等待点歌'
  }

  function renderNowPlaying() {
    var state = getState()
    syncPending(state)
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    var media = nowPlaying ? nowPlaying.musicInfo : state.media
    var effectiveStatus = getEffectiveStatus()
    var playing = effectiveStatus === 'playing'
    var paused = effectiveStatus === 'paused'
    var title = media ? (media.name || '未知歌曲') : '还没有人唱歌'
    var singer = media && media.singer ? media.singer : ''
    var requester = nowPlaying && nowPlaying.requestedBy ? nowPlaying.requestedBy + ' 点的' : ''
    var statusLabel = getPlaybackStatusLabel(state, media, playing, paused)
    var meta

    if (media) {
      meta = [singer, requester].filter(Boolean).join(' · ')
      if (!meta) meta = '正在演唱'
    } else {
      meta = '点一首歌，热热场子'
    }

    renderPlayState(playing)
    dom.heroState.textContent = statusLabel
    dom.heroSong.textContent = title
    dom.heroMeta.textContent = meta
    setCover(dom.heroCover, media, app.snapshot && app.snapshot.coverUrl)

    var next = app.snapshot && app.snapshot.queue && app.snapshot.queue[0]
    if (next && next.musicInfo) {
      dom.heroNext.textContent = '下一首：' + (next.musicInfo.name || '未知歌曲') + (next.musicInfo.singer ? ' · ' + next.musicInfo.singer : '')
      dom.heroNext.hidden = false
    } else {
      dom.heroNext.hidden = true
    }

    dom.miniTitle.textContent = title
    dom.miniSub.textContent = media
      ? statusLabel + (requester ? ' · ' + requester : '')
      : '等待点歌'
    setCover(dom.miniCover, media, app.snapshot && app.snapshot.coverUrl)

    dom.sheetSong.textContent = title
    dom.sheetSinger.textContent = [singer, requester].filter(Boolean).join(' · ') || '等待点歌'
    renderStemProgress()

    var duration = state.duration || 0
    var progress = Math.min(state.progress || 0, duration || Infinity)
    var percent = duration ? Math.min(100, progress / duration * 100) : 0
    dom.heroProgress.style.width = percent + '%'
    dom.heroCur.textContent = formatTime(progress)
    dom.heroDur.textContent = formatTime(duration)
    dom.seekCur.textContent = formatTime(progress)
    dom.seekDur.textContent = formatTime(duration)
    if (!app.seekDragging) {
      dom.seekInput.value = duration ? String(Math.round(percent)) : '0'
    }
    if (!app.volumeDragging) {
      var volume = state.mute ? 0 : (state.volume || 0)
      if (app.pendingVolume) volume = app.pendingVolume.target
      dom.volumeInput.value = String(volume)
      dom.volumeVal.textContent = String(volume)
    }
    syncAudio()
  }

  function emptyBlock(icon, text) {
    var box = el('div', 'empty')
    box.appendChild(el('span', 'empty__icon', icon))
    box.appendChild(el('p', 'empty__text', text))
    return box
  }

  function renderQueue() {
    var queue = (app.snapshot && app.snapshot.queue) || []
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying

    dom.queueCount.textContent = queue.length + ' 首'
    dom.queueBadge.textContent = String(queue.length)
    dom.queueBadge.hidden = !queue.length
    dom.btnShuffleQueue.hidden = queue.length < 2
    dom.btnClearQueue.hidden = !queue.length
    var onePerMember = Number(app.snapshot && app.snapshot.maxPerMember) === 1
    if (dom.btnOnePerMember) {
      dom.btnOnePerMember.classList.toggle('is-active', onePerMember)
      dom.btnOnePerMember.setAttribute('aria-pressed', onePerMember ? 'true' : 'false')
      dom.btnOnePerMember.textContent = onePerMember ? '一人一首 · 开' : '一人一首'
    }
    if (app.lastQueueLength !== -1 && app.lastQueueLength !== queue.length) {
      dom.queueBadge.classList.remove('pop')
      void dom.queueBadge.offsetWidth
      dom.queueBadge.classList.add('pop')
    }
    app.lastQueueLength = queue.length

    dom.queue.innerHTML = ''
    if (!queue.length) {
      dom.queue.appendChild(emptyBlock('♪', '还没有人点歌，去「点歌」里挑一首吧'))
      return
    }

    queue.forEach(function (item, index) {
      var musicInfo = item.musicInfo || {}
      var isCurrent = !!(nowPlaying && nowPlaying.queueId === item.queueId)
      var row = el('div', 'row' + (isCurrent ? ' is-playing' : ''))

      var rank = el('span', 'row__rank' + (index < 3 ? ' row__rank--top' : ''), String(index + 1))
      row.appendChild(rank)

      var meta = el('div', 'row__meta')
      var name = el('p', 'row__name')
      name.appendChild(el('span', '', musicInfo.name || '未知歌曲'))
      if (isCurrent) name.appendChild(el('em', 'tag', '演唱中'))
      if (item.unavailable) name.appendChild(el('em', 'tag', '暂不可播'))
      appendStemTag(name, musicInfo)
      meta.appendChild(name)
      meta.appendChild(el('p', 'row__sub', [musicInfo.singer || '未知歌手', (item.requestedBy || '家人') + ' 点的'].join(' · ')))
      var stemView = getQueueStemView(musicInfo)
      if (stemView) {
        var stemBox = el('div', 'row__stem' + (stemView.error ? ' is-error' : ''))
        stemBox.appendChild(el('span', 'row__stem-text', stemView.text))
        var stemBar = el('span', 'row__stem-bar')
        var stemFill = el('i')
        stemFill.style.width = (stemView.error ? 100 : stemView.percent) + '%'
        stemBar.appendChild(stemFill)
        stemBox.appendChild(stemBar)
        meta.appendChild(stemBox)
      }
      row.appendChild(meta)

      var actions = el('div', 'row__actions')
      if (index > 0) {
        var topBtn = el('button', 'mini-btn')
        topBtn.type = 'button'
        topBtn.setAttribute('aria-label', '置顶')
        topBtn.innerHTML = ICON_TOP
        topBtn.addEventListener('click', function () {
          api('/queue/reorder', { method: 'POST', body: { queueId: item.queueId } })
            .then(function (data) { toast(data.message || '已置顶') })
            .catch(function (err) { toast(err.message) })
        })
        actions.appendChild(topBtn)
      }
      var removeBtn = el('button', 'mini-btn')
      removeBtn.type = 'button'
      removeBtn.setAttribute('aria-label', '删除')
      removeBtn.innerHTML = ICON_DEL
      removeBtn.addEventListener('click', function () {
        api('/queue/' + encodeURIComponent(item.queueId), { method: 'DELETE' })
          .then(function (data) { toast(data.message || '已删除') })
          .catch(function (err) { toast(err.message) })
      })
      actions.appendChild(removeBtn)
      row.appendChild(actions)

      dom.queue.appendChild(row)
    })
  }

  function renderHistory() {
    if (!dom.history) return
    var history = (app.snapshot && app.snapshot.history) || []
    if (dom.historyCount) dom.historyCount.textContent = history.length + ' 首'
    if (dom.btnClearHistory) dom.btnClearHistory.hidden = !history.length
    dom.history.innerHTML = ''
    if (!history.length) {
      dom.history.appendChild(emptyBlock('♪', '还没有唱过的歌，点一首开唱吧'))
      return
    }
    history.forEach(function (item) {
      var musicInfo = item.musicInfo || {}
      var row = el('div', 'row')
      row.appendChild(el('span', 'row__cover', SOURCE_LABEL[musicInfo.source] || '♪'))

      var meta = el('div', 'row__meta')
      var historyName = el('p', 'row__name')
      historyName.appendChild(el('span', '', musicInfo.name || '未知歌曲'))
      appendStemTag(historyName, musicInfo)
      meta.appendChild(historyName)
      meta.appendChild(el('p', 'row__sub', [musicInfo.singer || '未知歌手', (item.requestedBy || '家人') + ' 唱的'].join(' · ')))
      row.appendChild(meta)

      var removeBtn = el('button', 'mini-btn')
      removeBtn.type = 'button'
      removeBtn.setAttribute('aria-label', '删除历史')
      removeBtn.innerHTML = ICON_DEL
      removeBtn.addEventListener('click', function () {
        api('/history/' + encodeURIComponent(item.historyId), { method: 'DELETE' })
          .then(function (data) { toast(data.message || '已删除历史') })
          .catch(function (err) { toast(err.message) })
      })
      row.appendChild(removeBtn)

      row.appendChild(renderFavoriteButton(musicInfo))

      var again = el('button', 'row__again', '再来一次')
      again.type = 'button'
      again.addEventListener('click', function () {
        queueMusic(musicInfo, again)
      })
      row.appendChild(again)

      dom.history.appendChild(row)
    })
  }

  function renderFavorites() {
    if (!dom.favorites) return
    dom.favoriteCount.textContent = app.favorites.length + ' 首'
    dom.favorites.innerHTML = ''
    if (!app.favorites.length) {
      dom.favorites.appendChild(emptyBlock('★', '还没有收藏，点歌时点一下星标就能收藏'))
      return
    }
    app.favorites.forEach(function (musicInfo) {
      var row = el('div', 'row')
      row.appendChild(el('span', 'row__cover', SOURCE_LABEL[musicInfo.source] || '♪'))

      var meta = el('div', 'row__meta')
      var favName = el('p', 'row__name')
      favName.appendChild(el('span', '', musicInfo.name || '未知歌曲'))
      appendStemTag(favName, musicInfo)
      meta.appendChild(favName)
      meta.appendChild(el('p', 'row__sub', [musicInfo.singer, musicInfo.interval].filter(Boolean).join(' · ') || '未知歌手'))
      row.appendChild(meta)

      row.appendChild(renderFavoriteButton(musicInfo))

      var add = el('button', 'row__add')
      add.type = 'button'
      add.innerHTML = ICON_PLUS
      add.appendChild(el('span', '', '点歌'))
      add.addEventListener('click', function () {
        queueMusic(musicInfo, add)
      })
      row.appendChild(add)

      dom.favorites.appendChild(row)
    })
  }

  /* ---------- 首字母 + 字数点歌 ---------- */

  var AZ_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#'.split('')

  function buildAzBar() {
    dom.azBar.innerHTML = ''
    AZ_LETTERS.forEach(function (letter) {
      var btn = el('button', 'az__key')
      btn.type = 'button'
      btn.textContent = letter
      btn.dataset.letter = letter
      btn.addEventListener('click', function () {
        loadIndex(letter)
      })
      dom.azBar.appendChild(btn)
    })
  }

  function azKeys() {
    return dom.azBar.querySelectorAll('.az__key')
  }

  function applyAzCounts() {
    var keys = azKeys()
    for (var i = 0; i < keys.length; i++) {
      keys[i].classList.toggle('is-empty', !(app.indexCounts[keys[i].dataset.letter] > 0))
    }
  }

  function refreshIndexCounts() {
    api('/songs?counts=1').then(function (data) {
      app.indexCounts = (data && data.counts) || {}
      applyAzCounts()
    }).catch(function () {})
  }

  // 歌名字数：去掉空白后计字；「5 字以上」用 >=5 匹配
  function rowMusicInfo(entry) {
    return entry && entry.musicInfo ? entry.musicInfo : entry
  }

  function matchCharFilter(entry) {
    if (!app.charFilter) return true
    var count = String(rowMusicInfo(entry).name || '').replace(/\s+/g, '').length
    return app.charFilter >= 5 ? count >= 5 : count === app.charFilter
  }

  function loadIndex(letter) {
    app.listMode = 'index'
    app.indexLetter = letter
    clearBoardActive()
    dom.searchIntro.hidden = true
    dom.searchBtn.disabled = true
    var keys = azKeys()
    for (var i = 0; i < keys.length; i++) keys[i].classList.toggle('is-active', keys[i].dataset.letter === letter)
    dom.searchStatus.textContent = '正在找「' + (letter === '#' ? '其它' : letter) + '」开头的歌…'
    dom.searchStatus.classList.remove('is-error')
    api('/songs?initial=' + encodeURIComponent(letter)).then(function (data) {
      app.indexList = (data && data.items) || []
      app.indexCounts = (data && data.counts) || {}
      mergeStemReady(data && data.stems)
      applyAzCounts()
      renderResults()
      updateIndexStatus()
    }).catch(function (err) {
      dom.searchStatus.textContent = err.message
      dom.searchStatus.classList.add('is-error')
    }).finally(function () {
      dom.searchBtn.disabled = false
    })
  }

  function updateIndexStatus() {
    var label = app.indexLetter === '#' ? '其它' : app.indexLetter
    if (!app.indexList.length) {
      dom.searchStatus.textContent = '还没有「' + label + '」开头的歌，点过或收藏后会出现在这里'
      return
    }
    dom.searchStatus.textContent = '「' + label + '」开头 ' + app.indexList.filter(matchCharFilter).length + ' 首，点右侧「点歌」'
  }

  function updateSearchStatus() {
    if (!app.searchList.length) return
    dom.searchStatus.textContent = '找到 ' + app.searchList.filter(matchCharFilter).length + ' 首，点击右侧「点歌」'
  }

  function clearAzActive() {
    var keys = azKeys()
    for (var i = 0; i < keys.length; i++) keys[i].classList.remove('is-active')
  }

  function songRow(musicInfo, index) {
    var row = el('div', 'row')

    row.appendChild(el('span', 'row__cover' + (index % 3 === 1 ? ' row__cover--alt' : ''), SOURCE_LABEL[musicInfo.source] || '♪'))

    var meta = el('div', 'row__meta')
    var nameEl = el('p', 'row__name')
    nameEl.appendChild(el('span', '', musicInfo.name || '未知歌曲'))
    appendStemTag(nameEl, musicInfo)
    meta.appendChild(nameEl)
    meta.appendChild(el('p', 'row__sub', [musicInfo.singer, musicInfo.interval].filter(Boolean).join(' · ') || '未知歌手'))
    row.appendChild(meta)

    row.appendChild(renderFavoriteButton(musicInfo))

    var btn = el('button', 'row__add')
    btn.type = 'button'
    btn.innerHTML = ICON_PLUS
    btn.appendChild(el('span', '', '点歌'))
    btn.addEventListener('click', function () {
      queueMusic(musicInfo, btn)
    })
    row.appendChild(btn)

    return row
  }

  /* ---------- 榜单点歌（热门 / K歌 / 新歌 / 飙升 / 抖音热歌） ---------- */

  var BOARD_META = {
    hot: { label: '热门榜', loading: '正在整理各平台热歌…', empty: '热门榜暂时不可用，换个网络或稍后再试' },
    ktv: { label: 'K歌榜', loading: '正在整理各平台K歌榜…', empty: 'K歌榜暂时不可用，换个网络或稍后再试' },
    new: { label: '新歌榜', loading: '正在整理各平台新歌榜…', empty: '新歌榜暂时不可用，换个网络或稍后再试' },
    rising: { label: '飙升榜', loading: '正在整理各平台飙升榜…', empty: '飙升榜暂时不可用，换个网络或稍后再试' },
    douyin: { label: '抖音热歌', loading: '正在整理各平台抖音热歌…', empty: '抖音热歌暂时不可用，换个网络或稍后再试' },
  }
  var BOARD_TYPES = ['hot', 'ktv', 'new', 'rising', 'douyin']
  var boardPrefetchRunning = false

  function getBoard(type) {
    if (!app.boards[type]) app.boards[type] = { list: [], loaded: false, loading: false }
    return app.boards[type]
  }

  function clearBoardActive() {
    app.boardType = ''
    for (var i = 0; i < dom.boardBtns.length; i++) {
      dom.boardBtns[i].classList.remove('is-active')
      dom.boardBtns[i].setAttribute('aria-pressed', 'false')
    }
  }

  function setBoardActive(type) {
    app.boardType = type
    for (var i = 0; i < dom.boardBtns.length; i++) {
      var active = dom.boardBtns[i].dataset.board === type
      dom.boardBtns[i].classList.toggle('is-active', active)
      dom.boardBtns[i].setAttribute('aria-pressed', active ? 'true' : 'false')
    }
  }

  function updateBoardStatus() {
    var meta = BOARD_META[app.boardType]
    var board = app.boards[app.boardType]
    if (!meta || !board) return
    dom.searchStatus.classList.remove('is-error')
    if (board.loading) {
      dom.searchStatus.textContent = meta.loading
      return
    }
    if (!board.loaded) return
    if (!board.list.length) {
      dom.searchStatus.textContent = '暂时没取到' + meta.label + '，先用搜索找歌吧'
      return
    }
    var count = board.list.filter(matchCharFilter).length
    dom.searchStatus.textContent = '各平台' + meta.label + ' ' + count + ' 首，点右侧「点歌」'
  }

  function renderResults() {
    dom.results.innerHTML = ''
    var source = app.listMode === 'index'
      ? app.indexList
      : app.listMode === 'chart'
        ? (app.boards[app.boardType] && app.boards[app.boardType].list) || []
        : app.searchList
    if (!source.length) return
    var list = source.filter(matchCharFilter)
    if (!list.length) {
      dom.results.appendChild(emptyBlock('🔍', '当前字数下没有歌曲，换个字数试试'))
      return
    }
    list.forEach(function (entry, index) {
      dom.results.appendChild(songRow(rowMusicInfo(entry), index))
    })
  }

  function resetCharFilter() {
    if (!app.charFilter) return
    app.charFilter = 0
    var chips = dom.charFilter.querySelectorAll('.chip--filter')
    for (var i = 0; i < chips.length; i++) chips[i].classList.toggle('is-active', Number(chips[i].dataset.chars) === 0)
  }

  function selectBoard(type) {
    if (!BOARD_META[type]) return
    app.listMode = 'chart'
    setBoardActive(type)
    clearAzActive()
    resetCharFilter()
    dom.searchIntro.hidden = true
    var board = getBoard(type)
    if (board.loaded && !board.loading) {
      renderResults()
      updateBoardStatus()
      if (!board.list.length) dom.results.appendChild(emptyBlock('♪', BOARD_META[type].empty))
      return
    }
    if (board.loading) {
      dom.searchStatus.classList.remove('is-error')
      dom.searchStatus.textContent = BOARD_META[type].loading
      renderResults()
      return
    }
    loadBoard(type)
  }

  function loadBoard(type) {
    var meta = BOARD_META[type]
    if (!meta) return Promise.resolve()
    var board = getBoard(type)
    if (board.loading) return Promise.resolve()
    board.loading = true
    if (app.listMode === 'chart' && app.boardType === type) {
      dom.searchStatus.classList.remove('is-error')
      dom.searchStatus.textContent = meta.loading
      renderResults()
    }
    return api('/board?type=' + encodeURIComponent(type)).then(function (res) {
      var list = Array.isArray(res) ? res : (res && res.list) || []
      mergeStemReady(res && !Array.isArray(res) ? res.stems : null)
      board.list = list || []
      board.loaded = true
      board.loading = false
      if (app.listMode === 'chart' && app.boardType === type) {
        renderResults()
        updateBoardStatus()
        if (board.list.length) refreshIndexCounts()
        else dom.results.appendChild(emptyBlock('♪', meta.empty))
      }
    }).catch(function (err) {
      board.loaded = false
      board.loading = false
      if (app.listMode === 'chart' && app.boardType === type) {
        renderResults()
        dom.searchStatus.textContent = err.message
        dom.searchStatus.classList.add('is-error')
        if (!board.list.length) dom.results.appendChild(emptyBlock('♪', meta.empty))
      }
    })
  }

  // 进房后在后台逐个预取全部榜单，点开哪个榜单都能直接显示
  function prefetchBoards() {
    if (boardPrefetchRunning || !app.token) return
    boardPrefetchRunning = true
    var index = 0
    var next = function () {
      if (!app.token) {
        boardPrefetchRunning = false
        return
      }
      while (index < BOARD_TYPES.length) {
        var type = BOARD_TYPES[index++]
        var board = getBoard(type)
        if (board.loaded || board.loading) continue
        loadBoard(type).then(function () {
          setTimeout(next, 150)
        })
        return
      }
      boardPrefetchRunning = false
    }
    setTimeout(next, 300)
  }

  // ---------- 手机音频采集：本地监听 + 手机麦克风录音（getUserMedia，本地 MediaRecorder） ----------

  var PHONE_MONITOR_VOLUME_KEY = 'lx_ktv_phone_monitor_volume'
  var RECORD_SOURCE_KEY = 'lx_ktv_record_source'
  var PHONE_MUSIC_KEY = 'lx_ktv_phone_music'

  function phoneMonitorSupported() {
    return !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (window.AudioContext || window.webkitAudioContext))
  }

  function phoneRecorderSupported() {
    return phoneMonitorSupported() && typeof MediaRecorder !== 'undefined'
  }

  function phoneMusicSupported() {
    return typeof Audio !== 'undefined'
  }

  function setMonitorTip(text, isError) {
    if (!dom.phoneMonitorTip) return
    dom.phoneMonitorTip.textContent = text || ''
    dom.phoneMonitorTip.classList.toggle('is-error', !!isError)
  }

  function loadPhoneMonitorPrefs() {
    try {
      var savedVolume = Number(localStorage.getItem(PHONE_MONITOR_VOLUME_KEY))
      if (isFinite(savedVolume) && savedVolume >= 0) {
        app.capture.monitorVolume = Math.min(1, Math.max(0, savedVolume / 100))
      }
      app.recordSource = localStorage.getItem(RECORD_SOURCE_KEY) === 'phone' ? 'phone' : 'desktop'
    } catch (e) {}
    var percent = Math.round(app.capture.monitorVolume * 100)
    if (dom.phoneMonitorVolume) dom.phoneMonitorVolume.value = String(percent)
    if (dom.phoneMonitorVolumeVal) dom.phoneMonitorVolumeVal.textContent = String(percent)
  }

  function loadPhoneMusicPref() {
    try {
      app.phoneMusicEnabled = localStorage.getItem(PHONE_MUSIC_KEY) === '1'
    } catch (e) {}
  }

  function applyPhoneMonitorGain() {
    var mic = app.capture
    if (!mic.monitorGain || !mic.ctx) return
    var target = mic.monitorEnabled ? Math.min(1, Math.max(0, mic.monitorVolume)) : 0
    var now = mic.ctx.currentTime || 0
    try {
      mic.monitorGain.gain.cancelScheduledValues(now)
      mic.monitorGain.gain.setValueAtTime(mic.monitorGain.gain.value, now)
      mic.monitorGain.gain.linearRampToValueAtTime(target, now + 0.03)
    } catch (e) {
      mic.monitorGain.gain.value = target
    }
  }

  function togglePhoneMonitor() {
    var mic = app.capture
    if (mic.monitorEnabled || mic.monitorStarting) {
      stopPhoneMonitor()
      setMonitorTip('已关闭本地监听', false)
      return
    }
    void startPhoneMonitor()
  }

  function syncMonitorVolumeUi(persist) {
    var percent = Math.round(Math.min(1, Math.max(0, Number(app.capture.monitorVolume) || 0)) * 100)
    if (dom.phoneMonitorVolume) dom.phoneMonitorVolume.value = String(percent)
    if (dom.phoneMonitorVolumeVal) dom.phoneMonitorVolumeVal.textContent = String(percent)
    if (persist) {
      try { localStorage.setItem(PHONE_MONITOR_VOLUME_KEY, String(percent)) } catch (e) {}
    }
  }

  function handlePhoneMonitorVolume(value) {
    var percent = Math.max(0, Math.min(100, Math.round(Number(value) || 0)))
    app.capture.monitorVolume = percent / 100
    syncMonitorVolumeUi(true)
    applyPhoneMonitorGain()
    renderPhoneAudioControl()
  }

  function togglePhoneMusic() {
    if (!phoneMusicSupported()) return
    app.phoneMusicEnabled = !app.phoneMusicEnabled
    try { localStorage.setItem(PHONE_MUSIC_KEY, app.phoneMusicEnabled ? '1' : '0') } catch (e) {}
    renderPhoneAudioControl()
    syncAudio()
  }

  function renderPhoneAudioControl() {
    var mic = app.capture
    var monitorSupported = phoneMonitorSupported()
    var insecure = window.isSecureContext === false
    var monitorActive = !!mic.monitorEnabled
    var monitorStarting = !!mic.monitorStarting
    if (dom.phoneMonitorState) {
      dom.phoneMonitorState.textContent = monitorStarting ? '监听启动中…' : (monitorActive ? '本地监听中' : '未开启')
    }
    if (dom.btnPhoneMonitor) {
      dom.btnPhoneMonitor.disabled = monitorStarting || (!monitorActive && (!monitorSupported || insecure))
      dom.btnPhoneMonitor.classList.toggle('is-active', monitorActive)
      dom.btnPhoneMonitor.textContent = monitorStarting ? '正在启动监听…' : (monitorActive ? '关闭手机本地监听' : '开启手机本地监听')
    }
    if (dom.btnPhoneMusic) {
      dom.btnPhoneMusic.disabled = !phoneMusicSupported()
      dom.btnPhoneMusic.classList.toggle('is-active', !!app.phoneMusicEnabled)
      dom.btnPhoneMusic.textContent = app.phoneMusicEnabled ? '关闭本机播放歌曲' : '开启本机播放歌曲'
    }
    if (dom.phoneMusicTip) {
      dom.phoneMusicTip.textContent = app.phoneMusicEnabled
        ? '本机正在跟随演唱歌曲播放，只影响这台手机；可随时关闭。'
        : '开启后仅这台手机同步播放当前歌曲，其他手机不受影响；与本地监听互不影响。'
    }
    if (dom.recordSourceBtns) {
      var source = app.recordSource === 'phone' ? 'phone' : 'desktop'
      for (var i = 0; i < dom.recordSourceBtns.length; i++) {
        var btn = dom.recordSourceBtns[i]
        btn.classList.toggle('is-active', btn.getAttribute('data-record-source') === source)
        btn.disabled = !!app.recording
      }
    }
    if (!monitorActive && !monitorStarting) {
      if (insecure) {
        setMonitorTip('当前不是 HTTPS 安全连接，无法使用本地监听与手机麦克风录音。请先安装并信任电脑端提供的 HTTPS 证书。', true)
      } else if (!monitorSupported) {
        setMonitorTip('当前浏览器不支持麦克风采集（需要 HTTPS 与麦克风权限）', true)
      } else if (!app.wsConnected && app.recordSource === 'phone') {
        setMonitorTip('本地监听可独立使用；录音需先连接电脑', false)
      } else {
        setMonitorTip('本地监听仅在本机实时播放手机麦克风声音，建议佩戴耳机', false)
      }
    }
  }

  function setRecordSource(source) {
    if (app.recording || app.capture.recording) return
    app.recordSource = source === 'phone' ? 'phone' : 'desktop'
    try { localStorage.setItem(RECORD_SOURCE_KEY, app.recordSource) } catch (e) {}
    renderRecordControl()
  }

  function stopStreamTracks(stream) {
    if (!stream) return
    try {
      var tracks = stream.getTracks()
      for (var i = 0; i < tracks.length; i++) tracks[i].stop()
    } catch (e) {}
  }

  function isCaptureBusy() {
    var mic = app.capture
    return !!(mic.monitorEnabled || mic.monitorStarting || mic.recording || mic.recordRecorder || mic.recordTimer || mic.recordStopping)
  }

  function destroyPhoneAudioSession() {
    var mic = app.capture
    if (mic.monitorGain) {
      try {
        if (mic.source && mic.source.disconnect) mic.source.disconnect(mic.monitorGain)
      } catch (e) {}
      try { mic.monitorGain.disconnect() } catch (e) {}
      mic.monitorGain = null
    }
    if (mic.source) {
      try { mic.source.disconnect() } catch (e) {}
      mic.source = null
    }
    if (mic.stream) {
      stopStreamTracks(mic.stream)
      mic.stream = null
    }
    if (mic.ctx) {
      var ctx = mic.ctx
      mic.ctx = null
      try { ctx.close().catch(function () {}) } catch (e) {}
    }
    mic.sessionPromise = null
  }

  function ensurePhoneWakeLock() {
    var mic = app.capture
    if (mic.wakeLock || !navigator.wakeLock || !navigator.wakeLock.request) return
    navigator.wakeLock.request('screen').then(function (sentinel) {
      if (app.capture.monitorEnabled || app.capture.recording || app.capture.recordRecorder) app.capture.wakeLock = sentinel
      else sentinel.release().catch(function () {})
    }).catch(function () {})
  }

  function releasePhoneWakeLock() {
    var mic = app.capture
    if (mic.monitorEnabled || mic.monitorStarting || mic.recording || mic.recordRecorder || mic.recordTimer || mic.recordStopping) return
    if (!mic.wakeLock) return
    try { mic.wakeLock.release().catch(function () {}) } catch (e) {}
    mic.wakeLock = null
  }

  // 本地监听与手机麦克风录音共用同一路麦克风采集与 AudioContext；都不需要时统一释放
  function ensurePhoneAudioSession() {
    var mic = app.capture
    if (mic.ctx && mic.stream && mic.source) {
      if (mic.ctx.state === 'suspended') {
        try { mic.ctx.resume().catch(function () {}) } catch (e) {}
      }
      return Promise.resolve(mic)
    }
    if (mic.sessionPromise) return mic.sessionPromise
    var AudioCtx = window.AudioContext || window.webkitAudioContext
    if (!AudioCtx || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.reject(new Error('当前浏览器不支持麦克风采集'))
    }
    var ctx = null
    try {
      // 在用户点击的同步调用栈里先创建并恢复 AudioContext，兼容 iOS Safari 的自动播放/手势限制
      ctx = new AudioCtx({ latencyHint: 'interactive' })
    } catch (e) {
      try {
        ctx = new AudioCtx()
      } catch (e2) {
        return Promise.reject(e2)
      }
    }
    mic.ctx = ctx
    if (ctx.state === 'suspended') {
      try { ctx.resume().catch(function () {}) } catch (e) {}
    }
    var promise = navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    }).then(function (stream) {
      if (mic.ctx !== ctx) {
        stopStreamTracks(stream)
        throw new Error('cancelled')
      }
      if (ctx.state === 'suspended') {
        return ctx.resume().catch(function () {}).then(function () { return stream })
      }
      return stream
    }).then(function (stream) {
      if (mic.ctx !== ctx) {
        stopStreamTracks(stream)
        throw new Error('cancelled')
      }
      mic.stream = stream
      mic.source = ctx.createMediaStreamSource(stream)
      if (mic.sessionPromise === promise) mic.sessionPromise = null
      return mic
    }).catch(function (err) {
      if (mic.sessionPromise === promise) mic.sessionPromise = null
      if (mic.ctx === ctx && !mic.stream && !mic.source) {
        mic.ctx = null
        try { ctx.close().catch(function () {}) } catch (e) {}
      }
      throw err
    })
    mic.sessionPromise = promise
    return promise
  }

  // 在用户点击手势内先申请麦克风权限并恢复 AudioContext，避免收到主机广播后再申请被浏览器拦截
  async function preparePhoneMicCapture() {
    var session = await ensurePhoneAudioSession()
    if (session.ctx && session.ctx.state === 'suspended') {
      try { await session.ctx.resume() } catch (e) {}
    }
    return session
  }

  // 停止手机本地监听（若手机录音仍在进行则保留采集会话）
  function stopPhoneMonitor() {
    var mic = app.capture
    mic.monitorSeq = (mic.monitorSeq || 0) + 1
    mic.monitorEnabled = false
    mic.monitorStarting = false
    if (mic.monitorGain) {
      try {
        if (mic.source && mic.source.disconnect) mic.source.disconnect(mic.monitorGain)
      } catch (e) {}
      try { mic.monitorGain.disconnect() } catch (e) {}
      mic.monitorGain = null
    }
    if (!isCaptureBusy()) destroyPhoneAudioSession()
    releasePhoneWakeLock()
    renderPhoneAudioControl()
  }

  // 主机通知开始/结束录音时的手机端处理
  function handleRecordingBroadcast(recording, info, wasRecording) {
    var cap = app.capture
    if (recording) {
      cap.pendingStart = false
      if (info && info.source === 'phone' && info.clientId === app.clientId) {
        if (!cap.recording || !cap.recordInfo || cap.recordInfo.id !== info.id) {
          void startPhoneLocalRecording(info)
        }
      } else if (cap.recording || cap.recordRecorder || cap.recordTimer) {
        // 其他来源接管录音：本机停止并丢弃旧的本地录音
        void stopPhoneLocalRecorder(true)
      }
      return
    }
    cap.pendingStart = false
    // 录音结束（主机/其他设备停止或歌曲结束）：若本机仍在本地录制则收尾并上传人声轨
    if (cap.recording || cap.recordRecorder || cap.recordTimer) {
      void stopPhoneLocalRecorder(false)
    } else if (!app.recording && !cap.monitorEnabled && !cap.monitorStarting) {
      // 待录状态取消后释放预申请的麦克风
      destroyPhoneAudioSession()
      releasePhoneWakeLock()
      renderPhoneAudioControl()
    }
    void wasRecording
  }

  async function startPhoneLocalRecording(info) {
    var cap = app.capture
    var seq = cap.recordSeq = (cap.recordSeq || 0) + 1
    cap.recordInfo = info
    cap.recordStartedAt = 0
    cap.recording = true
    try {
      var session = await ensurePhoneAudioSession()
      if (seq !== cap.recordSeq || !cap.recording || !cap.recordInfo || cap.recordInfo.id !== info.id) return
      if (typeof MediaRecorder === 'undefined') throw new Error('当前浏览器不支持录音')
      var mime = ''
      try {
        if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) mime = 'audio/webm;codecs=opus'
        else if (MediaRecorder.isTypeSupported('audio/webm')) mime = 'audio/webm'
      } catch (e) {}
      cap.recordChunks = []
      cap.recordMime = mime || 'audio/webm'
      var recorder
      try {
        recorder = mime
          ? new MediaRecorder(session.stream, { mimeType: mime, audioBitsPerSecond: 128000 })
          : new MediaRecorder(session.stream)
      } catch (e) {
        recorder = new MediaRecorder(session.stream)
      }
      recorder.ondataavailable = function (event) {
        if (event.data && event.data.size) cap.recordChunks.push(event.data)
      }
      cap.recordRecorder = recorder
      ensurePhoneWakeLock()
      schedulePhoneRecorderStart(info)
      renderPhoneAudioControl()
    } catch (err) {
      if (seq !== cap.recordSeq) return
      cap.recording = false
      cap.recordInfo = null
      cap.recordRecorder = null
      cap.recordChunks = []
      var message = '手机麦克风录音启动失败'
      if (err && err.name === 'NotAllowedError') message = '麦克风权限被拒绝：请在浏览器设置中允许本页面使用麦克风'
      else if (err && err.name === 'NotFoundError') message = '这台手机上没有找到可用的麦克风'
      else if (err && err.message) message = '手机麦克风录音启动失败：' + err.message
      toast(message)
      setMonitorTip(message, true)
      control('recording', { start: false })
    }
  }

  function schedulePhoneRecorderStart(info) {
    var cap = app.capture
    if (cap.recordTimer) {
      clearTimeout(cap.recordTimer)
      cap.recordTimer = null
    }
    var offset = typeof app.clockOffset === 'number' && isFinite(app.clockOffset) ? app.clockOffset : 0
    var delay = (Number(info.startAt) || 0) + offset - Date.now()
    // 略提前启动采集，抵消 MediaRecorder 启动延迟，让两轨更对齐
    var wait = Math.max(0, delay - 40)
    cap.recordTimer = setTimeout(function () {
      cap.recordTimer = null
      var recorder = cap.recordRecorder
      if (!cap.recording || !recorder || !cap.recordInfo || cap.recordInfo.id !== info.id) return
      try {
        if (recorder.state === 'inactive') {
          recorder.start(1000)
          cap.recordStartedAt = Date.now()
        }
      } catch (e) {
        toast('手机麦克风录音启动失败')
        void stopPhoneLocalRecorder(false)
      }
    }, wait)
  }

  function uploadPhoneRecordingVoice(id, blob, duration) {
    var headers = { 'Content-Type': 'audio/webm' }
    if (app.token) headers.Authorization = 'Bearer ' + app.token
    var url = '/ktv/api/recordings/' + encodeURIComponent(id) + '/voice'
    if (duration > 0) url += '?duration=' + encodeURIComponent(String(duration))
    return fetch(url, {
      method: 'POST',
      headers: headers,
      body: blob,
      cache: 'no-store',
    }).then(function (res) {
      return res.json().catch(function () { return {} }).then(function (data) {
        if (!res.ok || (data && data.ok === false)) {
          throw new Error((data && data.message) || '录音上传失败')
        }
        toast('录音已保存，可在下方回放')
        if (app.recordingsLoaded) loadRecordings(true)
      })
    }).catch(function (err) {
      if (err && err.name === 'TypeError') throw new Error('录音上传失败，请检查网络连接')
      throw err
    })
  }

  // 停止手机本地录音；discard=true 时丢弃不上传
  function stopPhoneLocalRecorder(discard) {
    var cap = app.capture
    var recorder = cap.recordRecorder
    var info = cap.recordInfo
    var duration = cap.recordStartedAt ? Math.max(0, (Date.now() - cap.recordStartedAt) / 1000) : 0
    cap.recordSeq = (cap.recordSeq || 0) + 1
    if (cap.recordTimer) {
      clearTimeout(cap.recordTimer)
      cap.recordTimer = null
    }
    cap.recording = false
    cap.recordRecorder = null
    cap.recordInfo = null
    cap.recordStartedAt = 0
    if (!recorder) {
      if (!isCaptureBusy()) destroyPhoneAudioSession()
      releasePhoneWakeLock()
      renderPhoneAudioControl()
      return Promise.resolve()
    }
    cap.recordStopping = true
    return new Promise(function (resolve) {
      var done = false
      var finish = function () {
        if (done) return
        done = true
        cap.recordStopping = false
        var chunks = cap.recordChunks
        cap.recordChunks = []
        var mime = cap.recordMime || 'audio/webm'
        if (!isCaptureBusy()) destroyPhoneAudioSession()
        releasePhoneWakeLock()
        renderPhoneAudioControl()
        if (discard || !info || !chunks.length) {
          resolve()
          return
        }
        var blob = new Blob(chunks, { type: mime })
        uploadPhoneRecordingVoice(info.id, blob, duration).catch(function (err) {
          toast((err && err.message) || '录音上传失败')
        }).then(resolve)
      }
      if (recorder.state === 'inactive') {
        finish()
        return
      }
      recorder.addEventListener('stop', finish, { once: true })
      // 兜底：个别浏览器停止事件异常时避免界面卡住
      setTimeout(finish, 4000)
      try {
        recorder.stop()
      } catch (e) {
        finish()
      }
    })
  }

  function stopPhoneCaptureAll(discardRecording, notifyHost) {
    var cap = app.capture
    var hadLocal = cap.recording || cap.recordRecorder || cap.recordTimer
    var shouldNotify = notifyHost && (hadLocal || cap.pendingStart)
    if (hadLocal) void stopPhoneLocalRecorder(!!discardRecording)
    stopPhoneMonitor()
    if (shouldNotify) {
      cap.pendingStart = false
      control('recording', { start: false })
    }
    releasePhoneWakeLock()
    renderPhoneAudioControl()
  }

  async function startPhoneMonitor() {
    var mic = app.capture
    if (mic.monitorStarting || mic.monitorGain) return
    if (!phoneMonitorSupported()) {
      renderPhoneAudioControl()
      return
    }
    var seq = mic.monitorSeq = (mic.monitorSeq || 0) + 1
    mic.monitorStarting = true
    mic.monitorEnabled = true
    renderPhoneAudioControl()
    try {
      var session = await ensurePhoneAudioSession()
      if (seq !== mic.monitorSeq || !mic.monitorStarting) throw new Error('cancelled')
      var ctx = session.ctx
      var source = session.source
      if (!ctx || !source) throw new Error('audio context lost')
      var gain = ctx.createGain()
      gain.gain.value = 0
      source.connect(gain)
      gain.connect(ctx.destination)
      mic.monitorGain = gain
      mic.monitorStarting = false
      applyPhoneMonitorGain()
      ensurePhoneWakeLock()
      setMonitorTip('已开启本地监听：仅在本机实时播放麦克风声音，不会发送到电脑', false)
      renderPhoneAudioControl()
    } catch (err) {
      if (seq !== mic.monitorSeq) return
      mic.monitorStarting = false
      mic.monitorEnabled = false
      if (mic.monitorGain) {
        try {
          if (mic.source && mic.source.disconnect) mic.source.disconnect(mic.monitorGain)
        } catch (e) {}
        try { mic.monitorGain.disconnect() } catch (e) {}
        mic.monitorGain = null
      }
      if (!isCaptureBusy()) destroyPhoneAudioSession()
      releasePhoneWakeLock()
      renderPhoneAudioControl()
      if (err && err.message !== 'cancelled') {
        var message = '开启本地监听失败'
        if (err.name === 'NotAllowedError') message = '麦克风权限被拒绝：请在浏览器设置中允许本页面使用麦克风'
        else if (err.name === 'NotFoundError') message = '这台手机上没有找到可用的麦克风'
        else if (err.message) message = '开启本地监听失败：' + err.message
        setMonitorTip(message, true)
      }
    }
  }

  function setTab(tab) {
    app.tab = tab
    var tabs = [
      { key: 'search', tab: dom.tabSearch, panel: dom.panelSearch },
      { key: 'lyrics', tab: dom.tabLyrics, panel: dom.panelLyrics },
      { key: 'queue', tab: dom.tabQueue, panel: dom.panelQueue },
      { key: 'history', tab: dom.tabHistory, panel: dom.panelHistory },
      { key: 'favorite', tab: dom.tabFav, panel: dom.panelFavorite },
      { key: 'record', tab: dom.tabRecord, panel: dom.panelRecord },
    ]
    tabs.forEach(function (entry) {
      var active = entry.key === tab
      entry.tab.classList.toggle('is-active', active)
      entry.panel.hidden = !active
    })
    if (tab === 'record') {
      renderRecordControl()
      loadRecordings()
    }
    if (tab === 'lyrics') {
      syncLyricsForCurrent()
      requestAnimationFrame(function () {
        if (app.tab !== 'lyrics') return
        updateLyricHighlight(true)
        if (app.lyricsView.activeLine >= 0) scrollLyricToLine(app.lyricsView.activeLine, false)
      })
    }
  }

  function runSearch(keyword) {
    keyword = (keyword || '').trim()
    if (!keyword) return
    app.listMode = 'search'
    clearAzActive()
    clearBoardActive()
    dom.searchInput.value = keyword
    dom.searchStatus.textContent = '搜索中…'
    dom.searchStatus.classList.remove('is-error')
    dom.searchBtn.disabled = true
    dom.searchIntro.hidden = true
    app.searchList = []
    dom.results.innerHTML = ''
    api('/search', { method: 'POST', body: { keyword: keyword } }).then(function (res) {
      var list = Array.isArray(res) ? res : (res && res.list) || []
      mergeStemReady(res && !Array.isArray(res) ? res.stems : null)
      app.searchList = list || []
      if (app.searchList.length) {
        renderResults()
        updateSearchStatus()
        refreshIndexCounts()
      } else {
        dom.searchStatus.textContent = '没有找到「' + keyword + '」，换个关键词试试'
        dom.results.appendChild(emptyBlock('🔍', '试试歌名加歌手，或者换一首'))
      }
    }).catch(function (err) {
      dom.searchStatus.textContent = err.message
      dom.searchStatus.classList.add('is-error')
    }).finally(function () {
      dom.searchBtn.disabled = false
    })
  }

  function control(action, value) {
    return api('/control', { method: 'POST', body: { action: action, value: value } })
      .then(function (data) { if (data && data.message && data.message !== 'ok') toast(data.message) })
      .catch(function (err) { toast(err.message) })
  }

  // 音量类滑块的发送队列：同一 action 串行发送且只保留最新值
  // 快速连拖时不会因并发请求乱序把旧值落到主机，也不会把写配额打爆
  var latestSenders = {}
  function controlLatest(action, value) {
    var slot = latestSenders[action]
    if (!slot) slot = latestSenders[action] = { busy: false, pending: null }
    slot.pending = { value: value }
    if (slot.busy) return
    slot.busy = true
    var pump = function () {
      if (!slot.pending) {
        slot.busy = false
        return
      }
      var next = slot.pending
      slot.pending = null
      control(action, next.value).then(pump)
    }
    pump()
  }

  function openSheet() {
    dom.sheet.hidden = false
    dom.sheetMask.hidden = false
    document.body.classList.add('sheet-open')
    renderNowPlaying()
    renderPhoneAudioControl()
    requestAnimationFrame(function () {
      dom.sheet.classList.add('is-open')
      dom.sheetMask.classList.add('is-open')
    })
  }

  function closeSheet(immediate) {
    dom.sheet.classList.remove('is-open')
    dom.sheetMask.classList.remove('is-open')
    document.body.classList.remove('sheet-open')
    if (immediate) {
      dom.sheet.hidden = true
      dom.sheetMask.hidden = true
      return
    }
    setTimeout(function () {
      if (dom.sheet.classList.contains('is-open')) return
      dom.sheet.hidden = true
      dom.sheetMask.hidden = true
    }, 240)
  }

  function bindEvents() {
    // 最近一次拖动音量滑块的输入时间（用于抬起后收尾拖动状态）
    var volumeDragInputAt = 0
    var micDragInputAt = 0
    dom.joinForm.addEventListener('submit', function (event) {
      event.preventDefault()
      join()
    })
    dom.leaveBtn.addEventListener('click', function () {
      stopPhoneCaptureAll(true, true)
      localStorage.removeItem(TOKEN_KEY)
      app.token = ''
      app.autoJoin = false
      if (app.joinRetryTimer) {
        clearTimeout(app.joinRetryTimer)
        app.joinRetryTimer = null
      }
      closeWs()
      setConnectionState('')
      // 主动退出：保留记住的昵称，直接点「进入」即可（不影响固定网址）
      showJoin('')
    })

    dom.tabSearch.addEventListener('click', function () { setTab('search') })
    dom.tabLyrics.addEventListener('click', function () { setTab('lyrics') })
    dom.tabQueue.addEventListener('click', function () { setTab('queue') })
    dom.tabHistory.addEventListener('click', function () { setTab('history') })
    dom.tabFav.addEventListener('click', function () { setTab('favorite') })
    dom.tabRecord.addEventListener('click', function () { setTab('record') })
    dom.btnRecord.addEventListener('click', toggleRecord)
    if (dom.recordSourceSeg) {
      dom.recordSourceSeg.addEventListener('click', function (event) {
        var target = event.target
        while (target && target !== dom.recordSourceSeg && !target.getAttribute('data-record-source')) target = target.parentNode
        if (!target || target === dom.recordSourceSeg) return
        setRecordSource(target.getAttribute('data-record-source'))
      })
    }
    if (dom.btnPhoneMonitor) dom.btnPhoneMonitor.addEventListener('click', togglePhoneMonitor)
    if (dom.phoneMonitorVolume) {
      dom.phoneMonitorVolume.addEventListener('input', function () {
        handlePhoneMonitorVolume(dom.phoneMonitorVolume.value)
      })
    }
    if (dom.btnPhoneMusic) dom.btnPhoneMusic.addEventListener('click', togglePhoneMusic)
    if (dom.lyricsView) {
      dom.lyricsView.addEventListener('scroll', function () {
        if (Date.now() - app.lyricsView.programmaticScrollAt < 600) return
        app.lyricsView.userScrollAt = Date.now()
      }, { passive: true })
    }

    for (var e = 0; e < dom.effectBtns.length; e++) {
      dom.effectBtns[e].addEventListener('click', function () {
        var kind = this.getAttribute('data-effect')
        api('/effect', { method: 'POST', body: { kind: kind } })
          .then(function () { toast({ applause: '掌声来啦', cheer: '全场喝彩', boo: '嘘声一片' }[kind] || '已播放') })
          .catch(function (err) { toast(err.message) })
      })
    }

    if (dom.btnShuffleQueue) dom.btnShuffleQueue.addEventListener('click', function () {
      var queue = (app.snapshot && app.snapshot.queue) || []
      if (queue.length < 2) return
      api('/queue/shuffle', { method: 'POST' })
        .then(function (data) { toast((data && data.message) || '已打乱队列') })
        .catch(function (err) { toast(err.message) })
    })
    if (dom.btnOnePerMember) dom.btnOnePerMember.addEventListener('click', function () {
      var enabled = Number(app.snapshot && app.snapshot.maxPerMember) !== 1
      api('/queue/one-per-member', { method: 'POST', body: { enabled: enabled } })
        .then(function (data) {
          if (app.snapshot) app.snapshot.maxPerMember = Number(data && data.maxPerMember) || (enabled ? 1 : 0)
          renderQueue()
          toast((data && data.message) || (enabled ? '已开启一人一首' : '已关闭一人一首'))
        })
        .catch(function (err) { toast(err.message) })
    })
    dom.btnClearQueue.addEventListener('click', function () {
      var queue = (app.snapshot && app.snapshot.queue) || []
      if (!queue.length) return
      if (!window.confirm('确定清空已点队列吗？正在演唱的歌曲会保留。')) return
      api('/queue/clear', { method: 'POST' })
        .then(function (data) { toast(data.message || '已清空') })
        .catch(function (err) { toast(err.message) })
    })
    if (dom.btnClearHistory) dom.btnClearHistory.addEventListener('click', function () {
      var history = (app.snapshot && app.snapshot.history) || []
      if (!history.length) return
      if (!window.confirm('确定清空所有已唱历史吗？')) return
      api('/history/clear', { method: 'POST' })
        .then(function (data) { toast(data.message || '已清空历史') })
        .catch(function (err) { toast(err.message) })
    })

    dom.searchForm.addEventListener('submit', function (event) {
      event.preventDefault()
      runSearch(dom.searchInput.value)
    })
    if (dom.boardBar) {
      dom.boardBar.addEventListener('click', function (event) {
        var target = event.target
        while (target && target !== dom.boardBar && !target.dataset.board) target = target.parentNode
        if (target && target.dataset && target.dataset.board) selectBoard(target.dataset.board)
      })
    }
    dom.quickKeywords.addEventListener('click', function (event) {
      var target = event.target
      while (target && target !== dom.quickKeywords && !target.dataset.keyword) target = target.parentNode
      if (target && target.dataset && target.dataset.keyword) runSearch(target.dataset.keyword)
    })

    dom.charFilter.addEventListener('click', function (event) {
      var target = event.target
      while (target && target !== dom.charFilter && target.dataset.chars === undefined) target = target.parentNode
      if (!target || target.dataset.chars === undefined) return
      app.charFilter = Number(target.dataset.chars) || 0
      var chips = dom.charFilter.querySelectorAll('.chip--filter')
      for (var i = 0; i < chips.length; i++) chips[i].classList.toggle('is-active', Number(chips[i].dataset.chars) === app.charFilter)
      renderResults()
      if (app.listMode === 'index') updateIndexStatus()
      else if (app.listMode === 'chart') updateBoardStatus()
      else updateSearchStatus()
    })

    if (dom.outputSeg) {
      dom.outputSeg.addEventListener('click', function (event) {
        var target = event.target
        while (target && target !== dom.outputSeg && !target.dataset.output) target = target.parentNode
        if (!target || !target.dataset || !target.dataset.output) return
        setOutputChannel(target.dataset.output)
      })
    }
    if (dom.outputDevice) {
      dom.outputDevice.addEventListener('change', function () {
        app.audioSinkId = dom.outputDevice.value || ''
        try {
          if (app.audioSinkId) localStorage.setItem(SINK_KEY, app.audioSinkId)
          else localStorage.removeItem(SINK_KEY)
        } catch (e) {}
        applyAudioSinkId(app.audio)
      })
    }

    dom.btnRemote.addEventListener('click', openSheet)
    dom.sheetClose.addEventListener('click', function () { closeSheet() })
    dom.sheetMask.addEventListener('click', function () { closeSheet() })
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && dom.sheet.classList.contains('is-open')) closeSheet()
    })

    var controlButtons = document.querySelectorAll('[data-control]')
    for (var i = 0; i < controlButtons.length; i++) {
      controlButtons[i].addEventListener('click', function () {
        var action = this.dataset.control
        var state = getState()
        if (action === 'toggle') {
          // 以「含本地待确认操作」的状态取反，快速连点也不会发出重复指令
          var target = getEffectiveStatus() === 'playing' ? 'paused' : 'playing'
          var hasMedia = !!(app.snapshot && app.snapshot.nowPlaying) || !!state.media
          if (hasMedia) {
            app.pendingPlay = {
              target: target,
              at: Date.now(),
              baseRev: typeof state.revision === 'number' ? state.revision : 0,
            }
            renderNowPlaying()
          }
          control(target === 'playing' ? 'play' : 'pause')
        } else if (action === 'next') control('next')
        else if (action === 'replay') control('replay')
        else if (action === 'seek-back') control('seek', Math.max(0, (state.progress || 0) - 10))
      })
    }

    var lyricButtons = document.querySelectorAll('[data-lyric]')
    for (var k = 0; k < lyricButtons.length; k++) {
      lyricButtons[k].addEventListener('click', function () {
        var font = Math.min(2, Math.max(0, Math.floor(Number(app.lyric.font) || 0)))
        var offset = Number(app.lyric.offset) || 0
        var action = this.dataset.lyric
        if (action === 'font-down') control('lyricFont', Math.max(0, font - 1))
        else if (action === 'font-up') control('lyricFont', Math.min(2, font + 1))
        else if (action === 'offset-down') control('lyricOffset', offset - 0.5)
        else if (action === 'offset-up') control('lyricOffset', offset + 0.5)
      })
    }

    var vocalButtons = document.querySelectorAll('[data-vocal]')
    for (var v = 0; v < vocalButtons.length; v++) {
      vocalButtons[v].addEventListener('click', function () {
        app.vocal.mode = this.dataset.vocal
        renderVocalControls()
        control('vocalMode', this.dataset.vocal)
      })
    }

    var guideButtons = document.querySelectorAll('[data-guide]')
    for (var g = 0; g < guideButtons.length; g++) {
      guideButtons[g].addEventListener('click', function () {
        var level = Number(app.vocal.guideLevel)
        if (!isFinite(level)) level = 0.3
        var index = nearestGuideIndex(level)
        index += this.dataset.guide === 'down' ? -1 : 1
        index = Math.min(GUIDE_LEVELS.length - 1, Math.max(0, index))
        app.vocal.guideLevel = GUIDE_LEVELS[index]
        renderVocalControls()
        control('guide', GUIDE_LEVELS[index])
      })
    }

    var pitchButtons = document.querySelectorAll('[data-pitch]')
    for (var p = 0; p < pitchButtons.length; p++) {
      pitchButtons[p].addEventListener('click', function () {
        var semitones = Math.round(Number(app.pitch) || 0)
        semitones += this.dataset.pitch === 'down' ? -1 : 1
        semitones = Math.min(6, Math.max(-6, semitones))
        app.pitch = semitones
        renderPitchControl()
        control('pitch', semitones)
      })
    }

    // 混响预设：关闭 / 明亮 / 温暖 / 空旷
    for (var rb = 0; rb < dom.reverbBtns.length; rb++) {
      dom.reverbBtns[rb].addEventListener('click', function () {
        var preset = this.getAttribute('data-reverb')
        if (!preset || preset === app.reverb) return
        app.reverb = preset
        renderReverbControl()
        control('reverb', preset)
      })
    }

    // 提交音量目标：记下待确认目标并按最新值串行发送给主机
    var commitVolume = function (target) {
      var state = getState()
      app.pendingVolume = {
        target: target,
        at: Date.now(),
        baseRev: typeof state.revision === 'number' ? state.revision : 0,
      }
      dom.volumeVal.textContent = String(target)
      controlLatest('volume', target / 100)
    }

    var commitMic = function (kind) {
      // kind: 'musicVolume' 伴奏 / 'volume' 人声
      var input = kind === 'musicVolume' ? dom.musicVolume : dom.micVolume
      var target = Number(input.value)
      app.mic[kind] = target / 100
      app.pendingMic[kind] = { target: target, at: Date.now() }
      if (kind === 'musicVolume') {
        dom.musicVolumeVal.textContent = String(target)
        controlLatest('musicVolume', target / 100)
      } else {
        dom.micVolumeVal.textContent = String(target)
        controlLatest('micVolume', target / 100)
      }
    }

    dom.musicVolume.addEventListener('input', function () {
      app.micDragging.musicVolume = true
      // 拖动期间以手指位置为准，丢弃尚未落地的主机回包
      app.pendingMic.musicVolume = null
      micDragInputAt = Date.now()
      dom.musicVolumeVal.textContent = dom.musicVolume.value
    })
    dom.musicVolume.addEventListener('change', function () {
      app.micDragging.musicVolume = false
      commitMic('musicVolume')
    })

    dom.micVolume.addEventListener('input', function () {
      app.micDragging.volume = true
      app.pendingMic.volume = null
      micDragInputAt = Date.now()
      dom.micVolumeVal.textContent = dom.micVolume.value
    })
    dom.micVolume.addEventListener('change', function () {
      app.micDragging.volume = false
      commitMic('volume')
    })

    dom.micMute.addEventListener('click', function () {
      app.mic.muted = !app.mic.muted
      renderMicControls()
      control('micMute', app.mic.muted)
    })

    dom.seekInput.addEventListener('input', function () {
      app.seekDragging = true
      var duration = getState().duration || 0
      if (duration) dom.seekCur.textContent = formatTime(duration * Number(dom.seekInput.value) / 100)
    })
    dom.seekInput.addEventListener('change', function () {
      app.seekDragging = false
      var duration = getState().duration || 0
      if (!duration) return
      control('seek', duration * Number(dom.seekInput.value) / 100)
    })

    dom.volumeInput.addEventListener('input', function () {
      app.volumeDragging = true
      // 拖动期间以手指位置为准，丢弃尚未落地的主机回包
      app.pendingVolume = null
      volumeDragInputAt = Date.now()
      dom.volumeVal.textContent = dom.volumeInput.value
    })
    dom.volumeInput.addEventListener('change', function () {
      app.volumeDragging = false
      commitVolume(Number(dom.volumeInput.value))
    })

    // range 拖回原位等场景浏览器不触发 change，抬起后兜底结束「拖动中」并补发漏掉的目标值
    var settleSliderDrag = function () {
      setTimeout(function () {
        var now = Date.now()
        if (app.volumeDragging && now - volumeDragInputAt >= 60) {
          app.volumeDragging = false
          var target = Number(dom.volumeInput.value)
          var state = getState()
          var expected = app.pendingVolume ? app.pendingVolume.target : (state.mute ? 0 : (state.volume || 0))
          if (target !== expected) commitVolume(target)
          renderNowPlaying()
        }
        if (app.micDragging.musicVolume && now - micDragInputAt >= 60) {
          app.micDragging.musicVolume = false
          var musicTarget = Number(dom.musicVolume.value)
          var hostMusic = Math.round(Math.min(1, Math.max(0, Number(app.mic.musicVolume) || 0)) * 100)
          var expectedMusic = app.pendingMic.musicVolume ? app.pendingMic.musicVolume.target : hostMusic
          if (musicTarget !== expectedMusic) commitMic('musicVolume')
          renderMicControls()
        }
        if (app.micDragging.volume && now - micDragInputAt >= 60) {
          app.micDragging.volume = false
          var micTarget = Number(dom.micVolume.value)
          var hostMic = Math.round(Math.min(1, Math.max(0, Number(app.mic.volume) || 0)) * 100)
          var expectedMic = app.pendingMic.volume ? app.pendingMic.volume.target : hostMic
          if (micTarget !== expectedMic) commitMic('volume')
          renderMicControls()
        }
      }, 80)
    }
    window.addEventListener('pointerup', settleSliderDrag)
    window.addEventListener('pointercancel', settleSliderDrag)
    window.addEventListener('touchend', settleSliderDrag)
    window.addEventListener('mouseup', settleSliderDrag)
    // 本机此前已开启歌曲播放但被浏览器自动播放策略拦截时，任意手势后重试
    document.addEventListener('pointerdown', function () {
      if (app.phoneMusicEnabled && app.audioBlocked) syncAudio()
    }, true)

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        // 切到后台时浏览器会挂起麦克风，主动停止本地监听与手机麦克风录音并通知主机
        if (isCaptureBusy()) {
          stopPhoneCaptureAll(false, true)
          setMonitorTip('已切到后台，本地监听和手机麦克风录音已自动停止', false)
        }
        return
      }
      if (!app.token) return
      refreshSession()
      if (!app.wsConnected && !app.ws) scheduleReconnect(0)
    })
    window.addEventListener('pagehide', function () {
      if (isCaptureBusy()) {
        stopPhoneCaptureAll(false, true)
      }
    })

    window.addEventListener('offline', function () {
      app.online = false
      app.wsConnected = false
      closeWs()
      if (app.token) {
        setConnectionState('offline')
        scheduleReconnect(4000)
      } else if (app.autoJoin) {
        setConnectionState('offline')
      }
    })

    window.addEventListener('online', function () {
      app.online = true
      if (app.retryTimer) {
        clearTimeout(app.retryTimer)
        app.retryTimer = null
      }
      if (app.token) {
        if (app.wsConnected) {
          setConnectionState('online')
          return
        }
        setConnectionState('reconnecting')
        loadSession().catch(function (err) {
          if (err && err.code === 'network') scheduleReconnect(1500)
        })
      } else if (app.autoJoin) {
        ensureJoined().catch(function () {})
      }
    })
  }

  function init() {
    cacheDom()
    loadPhoneMonitorPrefs()
    loadPhoneMusicPref()
    app.clientId = getOrCreateClientId()
    try {
      app.audioSinkId = localStorage.getItem(SINK_KEY) || ''
    } catch (e) {}
    loadFavorites()
    buildAzBar()
    bindEvents()
    renderFavorites()
    setTab('search')
    refreshSoundDevices()
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', refreshSoundDevices)
    }
    setInterval(reportProgressBeat, 1000)
    // 每秒 2 秒测一次网络时钟差，用于抵消本机与电脑之间的网络延迟
    setInterval(sendClockPing, 2000)
    // 持续对齐本机音乐播放进度，保持与电脑端实时时钟同步；歌词页同步更新高亮与自动滚动
    setInterval(function () {
      if (isPhoneMusicActive()) alignPhoneMusicAudio()
      if (app.tab === 'lyrics') {
        updateLyricHighlight(false)
        tickLyricsPage()
      }
    }, 100)
    app.ticket = getTicketFromUrl()
    app.nickname = localStorage.getItem(NICKNAME_KEY) || ''
    var savedToken = localStorage.getItem(TOKEN_KEY)
    if (savedToken) {
      app.token = savedToken
      // 先用本地缓存的最后一次会话渲染界面，断网/主机不可达时也能看到当前状态并提示重连
      var cachedSnapshot = loadCachedSnapshot()
      if (cachedSnapshot) {
        app.snapshot = cachedSnapshot
        showMain()
        render()
        syncAudio()
        setConnectionState(navigator.onLine === false ? 'offline' : 'reconnecting')
      }
      loadSession().catch(handleSessionLoadError)
    } else {
      // 固定网址（如 https://192.168.x.x:23333/）直接进入：没有 token 也自动加入
      app.autoJoin = true
      ensureJoined().catch(function () {})
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
