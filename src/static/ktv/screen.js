/* 家庭K歌 · 电视大屏（P1：逐字歌词 / 进度 / 下一首 / 常驻二维码） */
(function () {
  'use strict'

  var TOKEN_KEY = 'lx_ktv_screen_token'
  var CLIENT_KEY = 'lx_ktv_screen_client_id'
  var SINK_KEY = 'lx_ktv_screen_sink_id'
  var INVITE_TTL = 30000
  var MAX_RETRY_DELAY = 8000
  var MAX_QUEUE_ROWS = 6
  // 无逐字歌词时，前奏倒计时退化为固定 8 秒
  var COUNTDOWN_FALLBACK = 8

  var app = {
    token: '',
    ticket: '',
    snapshot: null,
    ws: null,
    wsConnected: false,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    connectionState: '',
    retry: 0,
    retryTimer: null,
    rejoinPromise: null,
    // 连接健康检查：最近收到服务器消息的时间与 WebSocket 建立时间
    lastServerMessageAt: 0,
    wsCreatedAt: 0,
    // 网络时钟同步：通过 ping/pong RTT 估算本机与服务器的时钟差，抵消网络延迟
    clockOffset: null,
    clockRtt: 0,
    pingSentAt: 0,
    pongSamples: [],
    lyricQueueId: null,
    lyricLines: [],
    lyricNodes: [],
    lyricLoading: false,
    sync: { progress: 0, duration: 0, playing: false, at: Date.now() },
    activeLine: -1,
    activeWord: -1,
    lastProgressText: '',
    // 歌词字号档位与偏移（秒），由手机或大屏统一调整
    lyric: { font: 1, offset: 0 },
    // 人声分轨检测到的首次起唱时间（毫秒），用于前奏倒计时精确对齐第一个字
    firstVocalAt: 0,
    qrData: null,
    qrFetchedAt: 0,
    qrLoading: false,
    toastTimer: null,
    // 频谱（D7）：桌面端约 10Hz 推送，低配设备自动降级为静态封面
    spectrum: [],
    lastSpectrumAt: 0,
    spectrumBars: [],
    spectrumEnabled: false,
    // 实时音高（E1）：无麦克风/无数据时自动隐藏
    pitch: null,
    lastPitchAt: 0,
    // 当前主机是否正在录音
    recording: false,
    // 当前歌曲伴奏分轨处理进度
    stem: null,
    // 当前歌曲与已点队列各歌曲的伴奏分轨进度（按 musicId 索引）
    stems: {},
    // 已有伴奏缓存的歌曲（按 musicId 索引）
    stemReady: {},
    scoreTimer: null,
    currentQueueId: null,
    // 模式 B：本屏浏览器 <audio> 发声
    clientId: '',
    audio: null,
    audioQueueId: null,
    // 当前已加载的播放地址（用于识别同曲下原曲/伴奏切换）
    audioPlayUrl: '',
    audioPendingSeek: 0,
    // 正在重新加载音频源（切换原曲/伴奏/换歌），加载完成前避免进度与歌词闪回开头
    audioReloading: false,
    // 备用音轨元素（同曲原曲/伴奏提前后台预加载，切换时热切换避免声音停顿）
    audioAlt: null,
    audioPreloadTimer: null,
    // 导唱人声轨（与主音轨叠加，按导唱比例控制音量）
    guideAudio: null,
    guideUrl: '',
    guidePendingSeek: 0,
    // 当前页面加载的静态资源版本（重连时对比，资源更新后自动刷新页面）
    assetVersion: '',
    // K歌升降调（Web Audio 实时变调）
    pitchSemitones: 0,
    pitchApplied: 0,
    audioCtx: null,
    pitchNode: null,
    pitchGraphReady: false,
    pitchGraphPromise: null,
    pitchWorkletNode: null,
    pitchFallback: null,
    pitchActive: false,
    pitchPending: false,
    audioSources: typeof WeakMap === 'function' ? new WeakMap() : null,
    routedAudios: [],
    audioBlocked: false,
    autoplayProbed: false,
    audioSeekGuardAt: 0,
    // 实时播放进度时钟（由主机 WS 下发）与本地对齐状态
    playbackSync: null,
    playbackSyncOffset: null,
    audioLastAlignSeekAt: 0,
    audioAlignTickAt: 0,
    audioRateAdjusting: false,
    // 浏览器输出设备选择（Chromium 支持 setSinkId 时可用）
    audioSinkId: '',
    soundDevicesSupported: false,
    soundDevices: [],
  }

  var SPECTRUM_BARS = 32

  var dom = {}

  function $(id) {
    return document.getElementById(id)
  }

  function el(tag, className, text) {
    var node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = text
    return node
  }

  function cacheDom() {
    dom.stage = $('stage')
    dom.hostName = $('host-name')
    dom.clock = $('clock')
    dom.nowCover = $('now-cover')
    dom.nowState = $('now-state')
    dom.nowTitle = $('now-title')
    dom.nowMeta = $('now-meta')
    dom.nowTags = $('now-tags')
    dom.nowProgress = $('now-progress')
    dom.nowCur = $('now-cur')
    dom.nowDur = $('now-dur')
    dom.nowStem = $('now-stem')
    dom.nowStemText = $('now-stem-text')
    dom.nowStemProgress = $('now-stem-progress')
    dom.lyricsWrap = $('lyrics-wrap')
    dom.lyrics = $('lyrics')
    dom.lyricsEmpty = $('lyrics-empty')
    dom.nextTitle = $('next-title')
    dom.nextMeta = $('next-meta')
    dom.queueCount = $('queue-count')
    dom.queueList = $('queue-list')
    dom.queueEmpty = $('queue-empty')
    dom.qrImg = $('qr-img')
    dom.qrUrl = $('qr-url')
    dom.countdown = $('countdown')
    dom.countdownNum = $('countdown-num')
    dom.toast = $('toast')
    dom.netBanner = $('net-banner')
    dom.spectrum = $('spectrum')
    dom.recIndicator = $('rec-indicator')
    dom.pitch = $('pitch')
    dom.pitchDot = $('pitch-dot')
    dom.scorecard = $('scorecard')
    dom.scorecardNum = $('scorecard-num')
    dom.scorecardSub = $('scorecard-sub')
    dom.soundGate = $('sound-gate')
    dom.soundGateBtn = $('sound-gate-btn')
    dom.soundDevice = $('sound-device')
  }

  // token 过期时静默重新进入并重放请求，大屏不会弹出「登录已失效」
  function api(path, options) {
    return apiRequest(path, options).catch(function (err) {
      if (!err || err.code !== 'token_invalid') throw err
      return joinScreen().then(function () {
        return apiRequest(path, options)
      })
    })
  }

  // 带超时的 fetch，避免断网/主机休眠时请求一直挂起导致重连卡死
  function fetchWithTimeout(url, options, timeoutMs) {
    if (typeof AbortController !== 'function') return fetch(url, options)
    var controller = new AbortController()
    var timer = setTimeout(function () {
      try { controller.abort() } catch (e) {}
    }, timeoutMs || 8000)
    options = Object.assign({}, options, { signal: controller.signal })
    return fetch(url, options).then(function (res) {
      clearTimeout(timer)
      return res
    }, function (err) {
      clearTimeout(timer)
      throw err
    })
  }

  function apiRequest(path, options) {
    options = options || {}
    var headers = { 'Content-Type': 'application/json' }
    if (app.token) headers.Authorization = 'Bearer ' + app.token
    var request = fetchWithTimeout('/ktv/api' + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    }, 8000).catch(function () {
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
          error.status = res.status
          // 429 是限流，不是登录失效，重试时退避更久
          error.rateLimited = res.status === 429
          throw error
        }
        return data.data === undefined ? data : data.data
      })
    })
  }

  var netBannerTimer = null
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
      }, 2200)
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

  function markConnectionLost() {
    if (navigator.onLine === false) {
      app.online = false
      setConnectionState('offline')
    } else if (!app.wsConnected) {
      setConnectionState('reconnecting')
    }
  }

  function handleOffline() {
    app.online = false
    app.wsConnected = false
    closeWs()
    if (app.token) {
      setConnectionState('offline')
      scheduleReconnect(4000)
    } else {
      setConnectionState('offline')
    }
  }

  function handleOnline() {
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
        else scheduleReconnect(0)
      })
    } else {
      joinScreen().catch(function () {})
    }
  }

  function formatTime(time) {
    if (!time || !isFinite(time)) return '00:00'
    var total = Math.max(0, Math.floor(time))
    var minute = String(Math.floor(total / 60)).padStart(2, '0')
    var second = String(total % 60).padStart(2, '0')
    return minute + ':' + second
  }

  function toast(text) {
    if (!text || !dom.toast) return
    dom.toast.textContent = text
    dom.toast.hidden = false
    if (app.toastTimer) clearTimeout(app.toastTimer)
    app.toastTimer = setTimeout(function () {
      dom.toast.hidden = true
    }, 3200)
  }

  function getTicketFromUrl() {
    try {
      return new URLSearchParams(location.search).get('t') || ''
    } catch (e) {
      return ''
    }
  }

  function getState() {
    return (app.snapshot && app.snapshot.state) || {
      status: 'stoped',
      progress: 0,
      duration: 0,
      media: null,
    }
  }

  // 静默重新进入：合并并发请求，避免多路 401 时重复取 token
  function joinScreen() {
    if (app.rejoinPromise) return app.rejoinPromise
    app.token = ''
    localStorage.removeItem(TOKEN_KEY)
    closeWs()
    var task = apiRequest('/join', { method: 'POST', body: { screen: true, ticket: app.ticket } })
    app.rejoinPromise = task
    return task.then(function (data) {
      app.token = data.sessionToken
      localStorage.setItem(TOKEN_KEY, app.token)
      if (data.session) {
        app.snapshot = data.session
        renderAll()
        if (data.session.sync) refreshPlaybackSync(data.session.sync)
      }
      connectWs()
      loadInvite()
      if (app.rejoinPromise === task) app.rejoinPromise = null
    }).catch(function (err) {
      if (app.rejoinPromise === task) app.rejoinPromise = null
      if (err && err.code === 'network') {
        app.online = navigator.onLine !== false
        setConnectionState(app.online ? 'reconnecting' : 'offline')
        if (!app.snapshot) setLyricsEmpty('连不上电脑，正在自动重试…')
        setTimeout(function () {
          joinScreen().catch(function () {})
        }, 3000)
        throw err
      }
      setLyricsEmpty(err.message || '大屏连接失败，稍后自动重试')
      // 门禁票据无效时自动重试没有意义，提示用户用手机扫码重新获取新地址
      if (err && err.code === 'ticket_invalid') {
        toast(err.message || '请扫描电脑上 K歌页面最新的二维码')
        throw err
      }
      // 限流时退避更久，避免频繁重试反而加剧限流
      setTimeout(function () {
        joinScreen().catch(function () {})
      }, err && err.rateLimited ? 8000 : 3000)
      throw err
    })
  }

  function loadSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      renderAll()
      if (session && session.sync) refreshPlaybackSync(session.sync)
      connectWs()
      loadInvite()
    })
  }

  function refreshSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      renderAll()
      if (session && session.sync) refreshPlaybackSync(session.sync)
    }).catch(function (err) {
      if (err && err.code === 'network') markConnectionLost()
    })
  }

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
          joinScreen().catch(function () {})
          return
        }
        scheduleReconnect(2000)
      })
    }, delay || 1500)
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

  function closeWs() {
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

  // 强制丢弃当前连接并进入重连流程（用于心跳超时等半开连接）
  function forceReconnect() {
    var ws = app.ws
    app.ws = null
    app.wsConnected = false
    if (ws) {
      ws.onclose = null
      ws.onmessage = null
      try { ws.close() } catch (e) {}
    }
    if (app.retryTimer) {
      clearTimeout(app.retryTimer)
      app.retryTimer = null
    }
    if (!app.token) return
    app.online = navigator.onLine !== false
    app.retry += 1
    setConnectionState(app.online ? 'reconnecting' : 'offline')
    var delay = Math.min(MAX_RETRY_DELAY, 1000 * Math.pow(2, Math.min(app.retry - 1, 3)))
    scheduleReconnect(delay)
  }

  // 通过 WebSocket ping/pong 测量 RTT，估算本机与服务器的时钟差（本地时间 - 服务器时间）
  function handleClockPong(serverTime) {
    var sentAt = app.pingSentAt
    app.pingSentAt = 0
    var now = Date.now()
    var ts = Number(serverTime)
    if (!sentAt || !isFinite(ts) || ts <= 0) return
    var rtt = Math.max(0, now - sentAt)
    // 上下行各占一半 RTT，用 serverTime 对齐后得到时钟差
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

  // 大屏端心跳：主动探活并检测半开连接，电视休眠/断网恢复后能自动重连
  function checkConnectionHealth() {
    if (!app.token) return
    var ws = app.ws
    var now = Date.now()
    if (ws && ws.readyState === 1) {
      if (app.lastServerMessageAt && now - app.lastServerMessageAt > 25000) {
        forceReconnect()
        return
      }
      try {
        ws.send(JSON.stringify({ type: 'ping' }))
      } catch (e) {
        forceReconnect()
      }
      return
    }
    if (ws && ws.readyState === 0 && app.wsCreatedAt && now - app.wsCreatedAt > 10000) {
      forceReconnect()
      return
    }
    if (ws && ws.readyState >= 2) {
      forceReconnect()
      return
    }
    if (!ws && !app.retryTimer) {
      app.retry += 1
      app.wsConnected = false
      setConnectionState(app.online === false ? 'offline' : 'reconnecting')
      scheduleReconnect(Math.min(MAX_RETRY_DELAY, 1000 * Math.pow(2, Math.min(app.retry - 1, 3))))
    }
  }

  function connectWs() {
    if (!app.token) return
    closeWs()
    var protocol = location.protocol === 'https:' ? 'wss' : 'ws'
    var ws = new WebSocket(protocol + '://' + location.host + '/ktv/ws?k=' + encodeURIComponent(app.token))
    ws.binaryType = 'arraybuffer'
    app.ws = ws
    app.wsCreatedAt = Date.now()
    app.lastServerMessageAt = Date.now()
    ws.onopen = function () {
      if (app.ws !== ws) return
      app.wsConnected = true
      app.retry = 0
      app.online = true
      app.lastServerMessageAt = Date.now()
      setConnectionState('online')
      refreshSession().then(function () {
        syncAudio()
      })
      sendClockPing()
      loadInvite()
      checkAssetVersion()
    }
    ws.onmessage = function (event) {
      if (app.ws !== ws) return
      app.lastServerMessageAt = Date.now()
      var message
      try {
        message = JSON.parse(event.data)
      } catch (e) {
        return
      }
      handleWsMessage(message)
    }
    ws.onclose = function () {
      if (app.ws !== ws) return
      app.ws = null
      app.wsConnected = false
      if (!app.token) return
      app.online = navigator.onLine !== false
      app.retry += 1
      setConnectionState(app.online ? 'reconnecting' : 'offline')
      var delay = Math.min(MAX_RETRY_DELAY, 1000 * Math.pow(2, Math.min(app.retry - 1, 3)))
      scheduleReconnect(delay)
    }
  }

  function handleWsMessage(message) {
    if (!message || !message.type) return
    if (!app.snapshot) app.snapshot = {}
    switch (message.type) {
      case 'snapshot':
        app.snapshot = message.data
        renderAll()
        refreshPlaybackSync(message.data && message.data.sync)
        break
      case 'pong':
        app.lastServerMessageAt = Date.now()
        handleClockPong(message.data)
        break
      case 'sync':
        refreshPlaybackSync(message.data)
        break
      case 'state':
        app.snapshot.state = message.data
        applyState(message.data)
        renderNow()
        break
      case 'nowPlaying':
        app.snapshot.nowPlaying = message.data || null
        renderNow()
        renderQueue()
        break
      case 'vocal':
        app.snapshot.vocalMode = (message.data && message.data.mode) || 'original'
        if (message.data && typeof message.data.guideLevel === 'number') app.snapshot.guideLevel = message.data.guideLevel
        renderNow()
        syncGuideAudio()
        break
      case 'pitch':
        app.snapshot.pitch = Math.round(Number(message.data && message.data.semitones) || 0)
        setPitchSemitones(app.snapshot.pitch)
        renderNow()
        break
      case 'mic':
        if (message.data) {
          if (typeof message.data.musicVolume === 'number') app.snapshot.musicVolume = message.data.musicVolume
          if (typeof message.data.volume === 'number') app.snapshot.micVolume = message.data.volume
          if (typeof message.data.muted === 'boolean') app.snapshot.micMuted = message.data.muted
        }
        syncAudio()
        break
      case 'playback':
        // 模式 B：发声方/播放地址变化（电脑端切换发声渠道、切歌）
        app.snapshot.playbackOwner = message.data && message.data.owner
        app.snapshot.browserClientId = (message.data && message.data.clientId) || ''
        app.snapshot.playUrl = message.data && message.data.playUrl
        app.snapshot.playVocalUrl = (message.data && message.data.vocalUrl) || ''
        syncAudio()
        break
      case 'action':
        // 模式 B：手机端/遥控器发来的播放控制转发给本屏 <audio>
        handlePlaybackAction(message.data)
        break
      case 'queue':
        app.snapshot.queue = message.data
        renderQueue()
        break
      case 'history':
        app.snapshot.history = message.data
        break
      case 'cover':
        app.snapshot.coverUrl = message.data || ''
        renderNow()
        break
      case 'notice':
        toast(message.data && message.data.text)
        break
      case 'lyric':
        app.lyric = message.data || app.lyric
        applyLyricSettings()
        break
      case 'spectrum':
        app.spectrum = (message.data && message.data.length ? message.data : []) || []
        app.lastSpectrumAt = Date.now()
        break
      case 'pitchLive':
        app.pitch = message.data || null
        app.lastPitchAt = Date.now()
        break
      case 'recording':
        app.recording = !!(message.data && message.data.recording)
        renderRecordingIndicator()
        break
      case 'effect':
        if (message.data && message.data.kind) {
          if (message.data.clientId && message.data.clientId !== app.clientId) break
          if (isActiveBrowserPlayer() && window.LxKtvEffects) window.LxKtvEffects.play(message.data.kind)
        }
        break
      case 'stem':
        if (message.data && message.data.stems) {
          app.stems = message.data.stems || {}
          app.stem = message.data.stem || null
          mergeStemReady(message.data.stemReady)
        } else {
          app.stem = message.data || null
        }
        renderStemProgress()
        renderQueue()
        refreshFirstVocalOnStemReady()
        break
      case 'score':
        if (message.data) showScore(message.data)
        else hideScore()
        break
    }
  }

  function renderRecordingIndicator() {
    if (dom.recIndicator) dom.recIndicator.hidden = !app.recording
  }

  function mergeStemReady(map) {
    if (!map || typeof map !== 'object') return
    for (var key in map) {
      if (Object.prototype.hasOwnProperty.call(map, key) && map[key]) app.stemReady[key] = true
    }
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

  function renderStemProgress() {
    if (!dom.nowStem) return
    var view = getStemView(app.stem)
    dom.nowStem.hidden = !view
    if (!view) return
    dom.nowStem.classList.toggle('is-error', !!view.error)
    dom.nowStemText.textContent = view.text
    dom.nowStemProgress.style.width = (view.error ? 100 : view.percent) + '%'
  }

  // 字号档位通过 data-font 驱动 CSS，偏移在渲染时叠加到当前进度
  function applyLyricSettings() {
    var font = Number(app.lyric && app.lyric.font)
    dom.lyricsWrap.dataset.font = String(Number.isFinite(font) ? font : 1)
  }

  function sendControl(action, value) {
    api('/control', { method: 'POST', body: { action: action, value: value } }).catch(function () {})
  }

  function applyState(state) {
    app.sync.progress = Number(state && state.progress) || 0
    app.sync.duration = Number(state && state.duration) || 0
    app.sync.playing = !!(state && state.status === 'playing')
    app.sync.at = Date.now()
    syncAudio()
  }

  // 实时播放进度时钟：记录主机下发的进度与本地接收时刻，驱动进度条并用于本屏音频对齐
  function refreshPlaybackSync(data) {
    if (!data || typeof data !== 'object') return
    var queueId = typeof data.queueId === 'string' ? data.queueId : ''
    var status = data.status === 'playing' ? 'playing' : data.status === 'paused' ? 'paused' : 'stoped'
    var progress = Number(data.progress)
    if (!isFinite(progress) || progress < 0) progress = 0
    var duration = Number(data.duration)
    if (!isFinite(duration) || duration < 0) duration = 0
    var now = Date.now()
    // 用主机时间戳换算到本机时钟：优先使用 ping/pong 测得的时钟差（含网络延迟补偿），
    // 还未测出时退化为最小单程延迟样本，避免网络抖动造成进度回跳
    var serverAt = Number(data.at)
    var offset = 0
    if (isFinite(serverAt) && serverAt > 0) {
      if (app.clockOffset != null) {
        offset = app.clockOffset
        app.playbackSyncOffset = offset
      } else {
        var sample = now - serverAt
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
        at: now,
        playbackOwner: data.playbackOwner || 'desktop',
      }
    }
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    var currentQueueId = nowPlaying && nowPlaying.queueId
    if (!currentQueueId || !queueId || currentQueueId === queueId) {
      app.sync.progress = progress
      app.sync.duration = duration || app.sync.duration
      app.sync.playing = status === 'playing'
      app.sync.at = app.playbackSync.at
    }
    alignBrowserAudioClock()
  }

  function getSyncTargetProgress() {
    var sync = app.playbackSync
    if (!sync || !sync.queueId) return null
    var progress = sync.progress
    if (sync.status === 'playing') progress += Math.max(0, Date.now() - sync.at) / 1000
    if (sync.duration > 0) progress = Math.min(sync.duration, Math.max(0, progress))
    return Math.max(0, progress)
  }

  // 仅「电脑 + 大屏同时发声」时大屏跟随电脑时钟；仅大屏发声时本屏本身就是基准，不做自对齐
  function canFollowMasterClock() {
    return isActiveBrowserPlayer() && getPlaybackOwner() === 'both'
  }

  function getLiveSyncTargetForCurrent() {
    if (!canFollowMasterClock()) return null
    var sync = app.playbackSync
    if (!sync || !sync.queueId || sync.queueId !== app.audioQueueId) return null
    return getSyncTargetProgress()
  }

  function setAudioPlaybackRate(audio, rate) {
    var next = Math.round(rate * 1000) / 1000
    var current = Number(audio.playbackRate) || 1
    if (Math.abs(current - next) < 0.0005) return
    try { audio.playbackRate = next } catch (e) {}
  }

  // 把本屏音频进度对齐到电脑端实时进度：偏差大时跳转（带冷却避免频繁 seek 卡顿），
  // 偏差较小时用小幅速率修正平滑追上，并带回差避免速率反复切换
  function alignBrowserAudioClock() {
    if (!canFollowMasterClock()) return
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

  function renderAll() {
    var snapshot = app.snapshot || {}
    applyState(snapshot.state)
    if (snapshot.lyric) app.lyric = snapshot.lyric
    dom.hostName.textContent = snapshot.hostName || '家庭K歌'
    app.recording = !!snapshot.recording
    app.stem = snapshot.stem || null
    app.stems = snapshot.stems || {}
    mergeStemReady(snapshot.stemReady)
    setPitchSemitones(Math.round(Number(snapshot.pitch) || 0))
    renderRecordingIndicator()
    renderStemProgress()
    applyLyricSettings()
    renderNow()
    renderQueue()
    syncLyricForCurrent()
  }

  /* ---------- 模式 B：本屏浏览器 <audio> 发声 ---------- */

  function getPlaybackOwner() {
    return (app.snapshot && app.snapshot.playbackOwner) || 'desktop'
  }

  function getOrCreateClientId() {
    var id = ''
    try {
      id = localStorage.getItem(CLIENT_KEY) || ''
    } catch (e) {}
    if (!id) {
      id = 'screen_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
      try {
        localStorage.setItem(CLIENT_KEY, id)
      } catch (e) {}
    }
    return id
  }

  // 浏览器发声中，指定了客户端时只有对应端出声；未指定时由大屏页默认出声
  function isActiveBrowserPlayer() {
    var owner = getPlaybackOwner()
    if (owner !== 'browser' && owner !== 'both') return false
    var activeId = (app.snapshot && app.snapshot.browserClientId) || ''
    return !activeId || activeId === app.clientId
  }

  function isLocalAudio() {
    return isActiveBrowserPlayer() && !!app.audio && !!app.audioQueueId
  }

  function renderSoundButton() {
    updateSoundDeviceSelect()
  }

  // 浏览器限制自动播放时，大屏弹框提示点击；无论当前有没有在播放都需要先解锁
  var SILENT_WAV_URL = 'data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='

  function showSoundGate() {
    if (dom.soundGate) dom.soundGate.hidden = false
  }

  function hideSoundGate() {
    if (dom.soundGate) dom.soundGate.hidden = true
  }

  function unlockScreenAudio() {
    hideSoundGate()
    app.audioBlocked = false
    handlePitchGesture()
    // 在用户手势内立即尝试播放；即使当前没有在播放，这次点击也会解除浏览器自动播放限制
    if (app.token && app.snapshot && isActiveBrowserPlayer()) syncAudio()
  }

  // play() 被随后到来的 pause() 打断（切换发声渠道等状态快速变化时常见）不算自动播放被限制
  function isPlayAbortError(err) {
    return !!err && (err.name === 'AbortError' || err.name === 'NotSupportedError')
  }

  function probeAutoplay() {
    try {
      var probe = new Audio(SILENT_WAV_URL)
      var promise = probe.play()
      if (!promise || !promise.catch) return
      promise.then(function () {
        try { probe.pause() } catch (e) {}
      }).catch(function (err) {
        try { probe.pause() } catch (e) {}
        if (isPlayAbortError(err)) return
        // 探测期间可能已切换回桌面端发声，仅在本屏发声时才提示
        if (!isActiveBrowserPlayer() || !app.autoplayProbed) return
        app.audioBlocked = true
        showSoundGate()
      })
    } catch (e) {
      if (isPlayAbortError(e)) return
      if (!isActiveBrowserPlayer()) return
      app.audioBlocked = true
      showSoundGate()
    }
  }

  // 仅当本屏是当前发声端时才检测自动播放限制；桌面端发声时无需提示
  function maybeProbeAutoplay() {
    if (app.autoplayProbed) return
    app.autoplayProbed = true
    probeAutoplay()
  }

  /* ---------- 浏览器输出设备选择（setSinkId） ---------- */

  function supportsOutputDeviceSelect() {
    return typeof HTMLMediaElement !== 'undefined' &&
      typeof HTMLMediaElement.prototype.setSinkId === 'function' &&
      !!(navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function')
  }

  function updateSoundDeviceSelect() {
    var select = dom.soundDevice
    if (!select) return
    var show = app.soundDevicesSupported && isActiveBrowserPlayer()
    select.hidden = !show
    if (!show) return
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

  function applyAudioSinkId(audio) {
    if (!audio || typeof audio.setSinkId !== 'function') return
    var sinkId = app.audioSinkId || ''
    audio.setSinkId(sinkId).catch(function () {
      if (!sinkId) {
        toast('浏览器输出设备切换失败')
        return
      }
      // 之前选择的设备不可用时回退到系统默认输出
      app.audioSinkId = ''
      try { localStorage.removeItem(SINK_KEY) } catch (e) {}
      audio.setSinkId('').catch(function () {})
      if (app.audio && app.audio !== audio) app.audio.setSinkId('').catch(function () {})
      if (app.audioAlt && app.audioAlt !== audio) app.audioAlt.setSinkId('').catch(function () {})
      if (app.guideAudio && app.guideAudio !== audio) app.guideAudio.setSinkId('').catch(function () {})
      refreshSoundDevices()
    })
  }

  function applyAudioSinkToAll() {
    applyAudioSinkId(app.audio)
    applyAudioSinkId(app.audioAlt)
    applyAudioSinkId(app.guideAudio)
    applyAudioSinkToContext()
  }

  function applyAudioSinkToContext() {
    var ctx = app.audioCtx
    if (!ctx || typeof ctx.setSinkId !== 'function') return
    try {
      var promise = ctx.setSinkId(app.audioSinkId || '')
      if (promise && promise.catch) promise.catch(function () {})
    } catch (e) {}
  }

  /* ---------- 升降调（Web Audio 实时变调） ---------- */

  function ensurePitchGraph() {
    if (app.pitchGraphReady) return Promise.resolve(true)
    if (app.pitchGraphPromise) return app.pitchGraphPromise
    var AudioCtx = window.AudioContext || window.webkitAudioContext
    if (!AudioCtx) return Promise.resolve(false)
    app.pitchGraphPromise = new Promise(function (resolve) {
      var ctx
      try {
        ctx = new AudioCtx({ latencyHint: 'playback' })
      } catch (e) {
        resolve(false)
        return
      }
      app.audioCtx = ctx
      var useFallback = function () {
        // AudioWorklet 仅在安全上下文可用（如 localhost/HTTPS）；局域网 HTTP 大屏降级到 ScriptProcessor
        if (typeof ctx.createScriptProcessor !== 'function' || !window.LxPitchShiftProcessor) {
          app.pitchGraphPromise = null
          resolve(false)
          return
        }
        try {
          var processor = new window.LxPitchShiftProcessor(ctx.sampleRate, 2)
          var node = ctx.createScriptProcessor(1024, 2, 2)
          node.onaudioprocess = function (event) {
            processor.processBlock(event.inputBuffer, event.outputBuffer)
          }
          app.pitchFallback = processor
          app.pitchNode = node
          node.connect(ctx.destination)
          app.pitchGraphReady = true
          applyAudioSinkToContext()
          resolve(true)
        } catch (e) {
          app.pitchGraphPromise = null
          resolve(false)
        }
      }
      if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' && window.AudioWorkletNode) {
        ctx.audioWorklet.addModule('/ktv/pitch-shifter-worklet.js').then(function () {
          var node = new window.AudioWorkletNode(ctx, 'phase-vocoder-processor', { outputChannelCount: [2] })
          app.pitchWorkletNode = node
          app.pitchNode = node
          node.connect(ctx.destination)
          app.pitchGraphReady = true
          applyAudioSinkToContext()
          resolve(true)
        }).catch(function () {
          useFallback()
        })
      } else {
        useFallback()
      }
    })
    return app.pitchGraphPromise
  }

  function setPitchNodeFactor(factor) {
    if (app.pitchWorkletNode) {
      var param = app.pitchWorkletNode.parameters.get('pitchFactor')
      if (param) param.value = factor
    } else if (app.pitchFallback) {
      app.pitchFallback.setPitchFactor(factor)
    }
  }

  function resumePitchContext() {
    var ctx = app.audioCtx
    if (!ctx || ctx.state === 'running') return Promise.resolve()
    try {
      var promise = ctx.resume()
      return promise && promise.then ? promise.catch(function () {}) : Promise.resolve()
    } catch (e) {
      return Promise.resolve()
    }
  }

  // 音频元素接入 Web Audio 图：升降调生效时走变调节点，否则直通输出
  function routeAudioElement(audio) {
    var ctx = app.audioCtx
    if (!audio || !ctx || !app.pitchGraphReady || ctx.state !== 'running') return
    var source = app.audioSources ? app.audioSources.get(audio) : null
    if (!source) {
      try {
        source = ctx.createMediaElementSource(audio)
      } catch (e) {
        return
      }
      if (app.audioSources) app.audioSources.set(audio, source)
    }
    if (app.routedAudios.indexOf(audio) < 0) app.routedAudios.push(audio)
    try { source.disconnect() } catch (e) {}
    try {
      if (app.pitchActive) source.connect(app.pitchNode)
      else source.connect(ctx.destination)
    } catch (e) {}
  }

  function applyPitchRouting() {
    var ctx = app.audioCtx
    if (!ctx || !app.pitchGraphReady || ctx.state !== 'running') return
    setPitchNodeFactor(app.pitchActive ? Math.pow(2, (app.pitchSemitones || 0) / 12) : 1)
    routeAudioElement(app.audio)
    routeAudioElement(app.audioAlt)
    routeAudioElement(app.guideAudio)
    for (var i = 0; i < app.routedAudios.length; i++) {
      routeAudioElement(app.routedAudios[i])
    }
    app.pitchPending = false
  }

  function applyPitch() {
    app.pitchActive = (app.pitchSemitones || 0) !== 0
    if (!app.pitchGraphReady && !app.pitchActive) return
    ensurePitchGraph().then(function (ok) {
      if (!ok) return
      resumePitchContext().then(function () {
        if (app.audioCtx && app.audioCtx.state === 'running') {
          applyPitchRouting()
        } else {
          // 浏览器限制音频上下文启动，等用户点击/按键后再接管（此时继续保持原声播放）
          app.pitchPending = true
          if (app.pitchActive) toast('点击大屏任意位置启用升降调')
        }
      })
    })
  }

  function setPitchSemitones(value) {
    var next = Math.max(-6, Math.min(6, Math.round(Number(value) || 0)))
    if (next === app.pitchApplied) {
      app.pitchSemitones = next
      app.pitchActive = next !== 0
      return
    }
    app.pitchSemitones = next
    app.pitchActive = next !== 0
    app.pitchApplied = next
    // 仅在本屏发声或音频图已建立时才创建/应用变调，避免桌面发声时无谓占用音频上下文
    if (isActiveBrowserPlayer() || app.pitchGraphReady) applyPitch()
  }

  function handlePitchGesture() {
    if (!app.audioCtx) return
    if (app.audioCtx.state === 'running') {
      if (app.pitchPending) applyPitchRouting()
      return
    }
    resumePitchContext().then(function () {
      applyPitchRouting()
    })
  }

  function refreshSoundDevices() {
    app.soundDevicesSupported = supportsOutputDeviceSelect()
    if (!app.soundDevicesSupported) {
      app.soundDevices = []
      updateSoundDeviceSelect()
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
        applyAudioSinkToAll()
      }
      updateSoundDeviceSelect()
    }).catch(function () {
      app.soundDevices = []
      updateSoundDeviceSelect()
    })
  }

  function reportProgress(payload) {
    // 同时发声时进度以主机为准，浏览器只跟随，不上报
    if (getPlaybackOwner() !== 'browser' || !isActiveBrowserPlayer() || !app.token) return
    var audio = app.audio
    var body = payload
    if (!body) {
      if (!audio) return
      body = {
        progress: Number(audio.currentTime) || 0,
        duration: isFinite(audio.duration) && audio.duration > 0 ? audio.duration : app.sync.duration || 0,
        status: audio.paused ? 'paused' : 'playing',
      }
    }
    body.clientId = app.clientId
    api('/progress', { method: 'POST', body: body }).catch(function () {})
  }

  function reportProgressBeat() {
    // 同时发声时进度以主机为准，浏览器不参与上报
    if (getPlaybackOwner() !== 'browser' || !isActiveBrowserPlayer()) return
    var audio = app.audio
    if (!audio || !app.audioQueueId || audio.paused) return
    reportProgress()
  }

  function createAudioElement() {
    var audio = new Audio()
    audio.preload = 'auto'
    audio.addEventListener('loadedmetadata', function () {
      if (audio !== app.audio) return
      if (app.audioPendingSeek > 0) {
        var target = app.audioPendingSeek
        app.audioPendingSeek = 0
        var live = getLiveSyncTargetForCurrent()
        if (live != null) target = live
        try {
          if (isFinite(audio.duration) && audio.duration > 0) target = Math.min(target, Math.max(0, audio.duration - 0.2))
          audio.currentTime = target
          app.audioLastAlignSeekAt = Date.now()
        } catch (e) {}
        syncGuidePosition(target)
      }
      app.audioReloading = false
    })
    audio.addEventListener('ended', function () {
      if (audio !== app.audio) return
      reportProgress({ ended: true })
      if (app.guideAudio && !app.guideAudio.paused) app.guideAudio.pause()
    })
    audio.addEventListener('play', function () {
      if (audio !== app.audio) return
      app.audioBlocked = false
    })
    audio.addEventListener('playing', function () {
      if (audio !== app.audio) return
      app.audioBlocked = false
      hideSoundGate()
      // 开声后立即上报一次，让电脑端尽快把声音交接给大屏
      reportProgress()
      syncGuideAudio(true)
      // 开声瞬间立即按实时进度时钟校准一次
      app.audioLastAlignSeekAt = 0
      app.audioRateAdjusting = false
      alignBrowserAudioClock()
      resumePitchContext().then(function () {
        if (app.pitchPending) applyPitchRouting()
      })
    })
    audio.addEventListener('pause', function () {
      if (audio !== app.audio) return
      app.audioRateAdjusting = false
      setAudioPlaybackRate(audio, 1)
      if (!audio.ended) reportProgress()
      syncGuideAudio()
    })
    audio.addEventListener('waiting', function () {
      if (audio !== app.audio) return
      if (app.guideAudio && !app.guideAudio.paused) app.guideAudio.pause()
    })
    audio.addEventListener('seeking', function () {
      if (audio !== app.audio) return
      syncGuideAudio(true)
    })
    audio.addEventListener('seeked', function () {
      if (audio !== app.audio) return
      syncGuideAudio(true)
    })
    audio.addEventListener('error', function () {
      if (audio !== app.audio) return
      app.audioReloading = false
      if (getPlaybackOwner() !== 'desktop') toast('音频加载失败，请检查网络后重试')
    })
    applyAudioSinkId(audio)
    routeAudioElement(audio)
    return audio
  }

  function ensureAudio() {
    if (!app.audio) app.audio = createAudioElement()
    return app.audio
  }

  // 同曲切换原曲/伴奏时，备用音轨地址：原唱 ↔ 伴奏（伴奏未分轨时不预加载）
  function getAlternatePlayUrl(snapshot, queueId, playUrl) {
    if (!queueId) return ''
    var encoded = encodeURIComponent(queueId)
    if (playUrl.indexOf('/ktv/audio/') === 0) {
      var nowPlaying = snapshot.nowPlaying
      var musicId = nowPlaying && nowPlaying.musicInfo && nowPlaying.musicInfo.id
      if (!musicId || !app.stemReady[musicId]) return ''
      return '/ktv/accompaniment/' + encoded
    }
    if (playUrl.indexOf('/ktv/accompaniment/') === 0) return '/ktv/audio/' + encoded
    return ''
  }

  function clearAltAudio() {
    if (app.audioPreloadTimer) {
      clearTimeout(app.audioPreloadTimer)
      app.audioPreloadTimer = null
    }
    var alt = app.audioAlt
    app.audioAlt = null
    if (!alt) return
    alt._url = ''
    alt._queueId = ''
    alt.pause()
    try {
      alt.removeAttribute('src')
      alt.load()
    } catch (e) {}
  }

  function preloadAltAudio() {
    var snapshot = app.snapshot || {}
    var queueId = app.audioQueueId
    var activeUrl = app.audioPlayUrl
    if (!queueId || !activeUrl || !isActiveBrowserPlayer() || !app.token) return
    var altUrl = getAlternatePlayUrl(snapshot, queueId, activeUrl)
    if (!altUrl) return
    // 已有对应备用音轨（例如切回原唱后旧元素仍保留原曲）时无需重新加载
    if (app.audioAlt && app.audioAlt._url === altUrl && app.audioAlt._queueId === queueId) return
    clearAltAudio()
    var alt = createAudioElement()
    alt._url = altUrl
    alt._queueId = queueId
    app.audioAlt = alt
    alt.src = altUrl + '?k=' + encodeURIComponent(app.token)
    alt.load()
  }

  function scheduleAltPreload() {
    if (app.audioPreloadTimer) clearTimeout(app.audioPreloadTimer)
    app.audioPreloadTimer = setTimeout(function () {
      app.audioPreloadTimer = null
      preloadAltAudio()
    }, 1200)
  }

  // 备用音轨跟随主音轨进度，保证切换瞬间位置一致
  function syncAltAudio() {
    var alt = app.audioAlt
    var audio = app.audio
    if (!alt || !audio || !alt._url || alt._queueId !== app.audioQueueId) return
    if (!isActiveBrowserPlayer()) return
    if (alt.volume !== audio.volume) alt.volume = audio.volume
    if (alt.muted !== audio.muted) alt.muted = audio.muted
    if (audio.paused || audio.ended) return
    if (alt.readyState < 1) return
    var target = Number(audio.currentTime) || 0
    if (Math.abs((Number(alt.currentTime) || 0) - target) > 1.5) {
      try { alt.currentTime = target } catch (e) {}
    }
  }

  // 同曲切换原曲/伴奏：备用音轨已预加载时直接热切换，避免声音停顿
  function trySwapAudio(newPlayUrl, shouldPlay) {
    var old = app.audio
    var alt = app.audioAlt
    if (!old || !alt || alt._url !== newPlayUrl || alt._queueId !== app.audioQueueId) return false
    if (alt.readyState < 2) return false
    var currentTime = Number(old.currentTime) || 0
    try {
      if (Math.abs((Number(alt.currentTime) || 0) - currentTime) > 0.08) alt.currentTime = currentTime
    } catch (e) {
      return false
    }
    alt.volume = old.volume
    alt.muted = old.muted
    setAudioPlaybackRate(alt, 1)
    // 先切换活动引用再启动新音轨、暂停旧音轨，避免旧音轨事件被误当成当前状态上报
    app.audio = alt
    app.audioAlt = old
    app.audioPlayUrl = newPlayUrl
    app.audioPendingSeek = 0
    app.audioReloading = false
    app.audioSeekGuardAt = Date.now()
    app.audioLastAlignSeekAt = Date.now()
    if (shouldPlay) {
      var promise = alt.play()
      if (promise && promise.catch) {
        promise.catch(function (err) {
          if (isPlayAbortError(err)) return
          if (!isActiveBrowserPlayer()) return
          app.audioBlocked = true
          showSoundGate()
        })
      }
    }
    old.pause()
    syncGuideAudio(true)
    return true
  }

  function applyAudioVolume(audio, state) {
    var volume = typeof state.volume === 'number' ? state.volume : 100
    var snapshot = app.snapshot || {}
    // K歌伴奏音量独立于全局音量，两路相乘
    var musicVolume = typeof snapshot.musicVolume === 'number' ? snapshot.musicVolume : 1
    var target = Math.max(0, Math.min(1, (volume / 100) * Math.max(0, Math.min(1, musicVolume))))
    audio.volume = state.mute ? 0 : target
  }

  // 导唱人声轨对齐到主音轨的指定进度
  function syncGuidePosition(time) {
    var vocal = app.guideAudio
    if (!vocal || !app.guideUrl) return
    app.guidePendingSeek = time
    try {
      if (isFinite(vocal.duration) && vocal.duration > 0) {
        vocal.currentTime = Math.min(time, Math.max(0, vocal.duration - 0.2))
      }
    } catch (e) {}
  }

  function ensureGuideAudio() {
    if (app.guideAudio) return app.guideAudio
    var vocal = new Audio()
    vocal.preload = 'auto'
    vocal.addEventListener('loadedmetadata', function () {
      if (app.guidePendingSeek > 0) {
        var target = app.guidePendingSeek
        app.guidePendingSeek = 0
        try {
          if (isFinite(vocal.duration) && vocal.duration > 0) target = Math.min(target, Math.max(0, vocal.duration - 0.2))
          vocal.currentTime = target
        } catch (e) {}
      }
    })
    vocal.addEventListener('playing', function () {
      var audio = app.audio
      if (!audio || !app.guideUrl || audio.paused) return
      if (Math.abs(vocal.currentTime - audio.currentTime) > 0.02) {
        try { vocal.currentTime = audio.currentTime } catch (e) {}
      }
    })
    app.guideAudio = vocal
    applyAudioSinkId(vocal)
    routeAudioElement(vocal)
    return vocal
  }

  // 停止并释放导唱人声轨
  function clearGuideAudio() {
    app.guidePendingSeek = 0
    if (!app.guideUrl) return
    app.guideUrl = ''
    var vocal = app.guideAudio
    if (!vocal) return
    vocal.pause()
    try {
      vocal.removeAttribute('src')
      vocal.load()
    } catch (e) {}
  }

  // 导唱模式：主音轨播放伴奏，人声轨按导唱比例叠加并保持进度同步
  function syncGuideAudio(forceTime) {
    var snapshot = app.snapshot || {}
    var audio = app.audio
    var vocalUrl = snapshot.playVocalUrl || ''
    if (!audio || !vocalUrl || !isActiveBrowserPlayer()) {
      clearGuideAudio()
      return
    }
    if (!app.token) return
    var vocal = ensureGuideAudio()
    if (app.guideUrl !== vocalUrl) {
      app.guideUrl = vocalUrl
      app.guidePendingSeek = Number(audio.currentTime) || Number(app.audioPendingSeek) || 0
      vocal.src = vocalUrl + '?k=' + encodeURIComponent(app.token)
      vocal.load()
    }
    var guideLevel = typeof snapshot.guideLevel === 'number' ? snapshot.guideLevel : 0.3
    if (snapshot.vocalMode && snapshot.vocalMode !== 'guide') guideLevel = 0
    var volume = Math.max(0, Math.min(1, (Number(audio.volume) || 0) * Math.max(0, Math.min(1, guideLevel))))
    if (vocal.volume !== volume) vocal.volume = volume
    if (vocal.muted !== audio.muted) vocal.muted = audio.muted
    if (audio.paused || audio.ended) {
      if (!vocal.paused) vocal.pause()
      return
    }
    if (isFinite(vocal.duration) && vocal.duration > 0) {
      var drift = vocal.currentTime - audio.currentTime
      var threshold = forceTime ? 0.005 : 0.03
      if (Math.abs(drift) > threshold) {
        try {
          vocal.currentTime = Math.max(0, Math.min(vocal.duration - 0.2, audio.currentTime))
        } catch (e) {}
      }
    }
    if (vocal.paused) {
      var promise = vocal.play()
      if (promise && promise.catch) promise.catch(function () {})
    }
  }

  // 把主机的播放状态/进度同步到本屏 <audio>（仅浏览器发声模式生效）
  function syncAudio() {
    renderSoundButton()
    if (!isActiveBrowserPlayer()) {
      if (app.audio && !app.audio.paused) app.audio.pause()
      app.audioQueueId = null
      app.audioPlayUrl = ''
      clearAltAudio()
      clearGuideAudio()
      if (app.audioBlocked) {
        app.audioBlocked = false
        hideSoundGate()
      }
      return
    }
    maybeProbeAutoplay()
    var snapshot = app.snapshot || {}
    var playUrl = snapshot.playUrl || ''
    var nowPlaying = snapshot.nowPlaying
    var queueId = (nowPlaying && nowPlaying.queueId) || ''
    if (!playUrl) {
      if (app.audio && !app.audio.paused) app.audio.pause()
      clearAltAudio()
      clearGuideAudio()
      return
    }
    if (!app.token) return
    var audio = ensureAudio()
    var state = getState()
    applyAudioVolume(audio, state)
    if (app.audioQueueId !== queueId) {
      // 换歌：重新加载主音轨
      clearAltAudio()
      app.audioQueueId = queueId
      app.audioPlayUrl = playUrl
      var liveResume = getLiveSyncTargetForCurrent()
      var resumeAt = liveResume != null ? liveResume : (Number(state.progress) > 1 ? Number(state.progress) : 0)
      app.audioPendingSeek = resumeAt > 0 ? resumeAt : 0
      app.audioReloading = true
      app.audioRateAdjusting = false
      setAudioPlaybackRate(audio, 1)
      audio.src = playUrl + '?k=' + encodeURIComponent(app.token)
      audio.load()
      scheduleAltPreload()
    } else if (app.audioPlayUrl !== playUrl) {
      // 同一首歌切换原曲/伴奏：优先热切换已预加载的备用音轨，未就绪时再回退为重新加载
      if (trySwapAudio(playUrl, state.status === 'playing')) {
        audio = app.audio
        applyAudioVolume(audio, state)
      } else {
        var currentAt = Number(audio.currentTime) || 0
        app.audioPlayUrl = playUrl
        app.audioPendingSeek = currentAt > 0 ? currentAt : 0
        app.audioReloading = true
        app.audioSeekGuardAt = Date.now()
        setAudioPlaybackRate(audio, 1)
        audio.src = playUrl + '?k=' + encodeURIComponent(app.token)
        audio.load()
      }
      scheduleAltPreload()
    }
    if (state.status === 'playing') {
      if (audio.paused) {
        var promise = audio.play()
        if (promise && promise.catch) {
          promise.catch(function (err) {
            // 被后续 pause() 打断（切渠道/状态瞬时变化）不是自动播放被限制，忽略即可
            if (isPlayAbortError(err)) return
            if (!isActiveBrowserPlayer()) return
            app.audioBlocked = true
            showSoundGate()
          })
        }
      }
    } else if (!audio.paused) {
      audio.pause()
    }
    // 手机端拖动进度/重唱后，本屏进度跟随主机下发值；同时发声时由实时进度时钟持续对齐
    if (getPlaybackOwner() === 'both') {
      alignBrowserAudioClock()
    } else if (Date.now() - app.audioSeekGuardAt > 1500 && isFinite(audio.duration) && audio.duration > 0) {
      var target = Number(state.progress) || 0
      if (Math.abs(audio.currentTime - target) > 2.5) {
        try { audio.currentTime = Math.max(0, Math.min(audio.duration - 0.2, target)) } catch (e) {}
      }
    }
    syncAltAudio()
    syncGuideAudio()
    if (app.pitchActive && !app.pitchGraphReady && !app.pitchGraphPromise) applyPitch()
  }

  function handlePlaybackAction(data) {
    if (!data || !isActiveBrowserPlayer()) return
    var audio = app.audio
    if (!audio) return
    if (data.action === 'play') {
      if (!audio.src) {
        syncAudio()
        return
      }
      var promise = audio.play()
      if (promise && promise.catch) {
        promise.catch(function (err) {
          if (isPlayAbortError(err)) return
          if (!isActiveBrowserPlayer()) return
          app.audioBlocked = true
          showSoundGate()
        })
      }
    } else if (data.action === 'pause') {
      audio.pause()
    } else if (data.action === 'seek') {
      var value = Math.max(0, Number(data.value) || 0)
      app.audioSeekGuardAt = Date.now()
      try { audio.currentTime = value } catch (e) {}
      app.sync.progress = value
      app.sync.at = Date.now()
      reportProgress()
    } else if (data.action === 'replay') {
      app.audioSeekGuardAt = Date.now()
      try { audio.currentTime = 0 } catch (e) {}
      app.sync.progress = 0
      app.sync.at = Date.now()
      var replayPromise = audio.play()
      if (replayPromise && replayPromise.catch) {
        replayPromise.catch(function (err) {
          if (isPlayAbortError(err)) return
          if (!isActiveBrowserPlayer()) return
          app.audioBlocked = true
          showSoundGate()
        })
      }
      reportProgress()
    }
  }

  function getNowPlaying() {
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    var state = getState()
    var media = (nowPlaying && nowPlaying.musicInfo) || state.media
    return { nowPlaying: nowPlaying || null, media: media || null, state: state }
  }

  function setCover(node, media, cachedUrl) {
    // 优先使用电脑端已缓存的本地封面，没有再回退到音源原始封面地址
    var pic = cachedUrl || (media && media.meta && media.meta.picUrl)
    if (!pic && media && media.picUrl) pic = media.picUrl
    if (pic) {
      node.style.backgroundImage = 'url("' + String(pic).replace(/"/g, '%22') + '")'
      node.classList.add('has-img')
    } else {
      node.style.backgroundImage = ''
      node.classList.remove('has-img')
    }
  }

  function getPlaybackStatusLabel(state, media, playing, paused) {
    if (playing) return '演唱中'
    var hint = state && typeof state.statusText === 'string' ? state.statusText.trim() : ''
    if (state && state.status === 'error') return '播放失败' + (hint ? '：' + hint : '')
    if (hint) return hint
    if (paused) return '已暂停'
    if (media) return '正在加载/缓存歌曲…'
    return '等待点歌'
  }

  function renderNow() {
    var current = getNowPlaying()
    var state = current.state
    var media = current.media
    var playing = state.status === 'playing'
    var paused = state.status === 'paused'

    dom.stage.classList.toggle('is-playing', playing)
    dom.nowState.textContent = getPlaybackStatusLabel(state, media, playing, paused)

    var title = media ? (media.name || '未知歌曲') : '今晚的家庭演唱会'
    var singer = media && media.singer ? media.singer : ''
    var requester = current.nowPlaying && current.nowPlaying.requestedBy ? current.nowPlaying.requestedBy + ' 点的' : ''
    dom.nowTitle.textContent = title
    dom.nowMeta.textContent = [singer, requester].filter(Boolean).join(' · ') || (media ? '正在演唱' : '手机扫码，点一首歌热热场子')
    setCover(dom.nowCover, media, app.snapshot && app.snapshot.coverUrl)

    // 当前声态/升降调标签：让客厅一眼看到正在用伴唱还是导唱
    if (dom.nowTags) {
      var tags = []
      var snapshot = app.snapshot || {}
      var vocalMode = snapshot.vocalMode || 'original'
      var guideLevel = typeof snapshot.guideLevel === 'number' ? snapshot.guideLevel : 0.3
      if (vocalMode === 'cut') tags.push('伴奏')
      else if (vocalMode === 'guide') tags.push('导唱 ' + Math.round(guideLevel * 100) + '%')
      var semitones = Math.round(Number(snapshot.pitch) || 0)
      if (semitones !== 0) tags.push((semitones > 0 ? '升调 +' : '降调 ') + semitones)
      dom.nowTags.innerHTML = ''
      tags.forEach(function (text) {
        dom.nowTags.appendChild(el('span', 'now__tag', text))
      })
      dom.nowTags.hidden = !tags.length
    }

    // 换歌时收掉上一首的分数卡与音准条
    var queueId = getCurrentQueueId()
    if (queueId !== app.currentQueueId) {
      app.currentQueueId = queueId
      hideScore()
      app.pitch = null
    }

    renderStemProgress()
    syncLyricForCurrent()
  }

  function renderQueue() {
    var queue = (app.snapshot && app.snapshot.queue) || []
    var next = queue[0]
    dom.queueCount.textContent = String(queue.length)

    if (next) {
      dom.nextTitle.textContent = next.musicInfo.name || '未知歌曲'
      dom.nextMeta.textContent = [next.musicInfo.singer, (next.requestedBy || '家人') + ' 点的'].filter(Boolean).join(' · ')
    } else {
      dom.nextTitle.textContent = '还没有人点歌'
      dom.nextMeta.textContent = '扫码点歌，下一首就是你的'
    }

    dom.queueList.innerHTML = ''
    dom.queueEmpty.hidden = queue.length > 0
    queue.slice(0, MAX_QUEUE_ROWS).forEach(function (item, index) {
      var musicInfo = item.musicInfo || {}
      var row = el('li', 'queue__item')
      row.appendChild(el('span', 'queue__rank', String(index + 1)))
      var text = el('div', 'queue__text')
      var nameRow = el('p', 'queue__name')
      nameRow.appendChild(el('span', '', musicInfo.name || '未知歌曲'))
      if (musicInfo.id && app.stemReady[musicInfo.id]) nameRow.appendChild(el('em', 'queue__stem-ready', '有伴奏'))
      text.appendChild(nameRow)
      var subParts = [musicInfo.singer || '未知歌手', (item.requestedBy || '家人') + ' 点的']
      if (item.unavailable) subParts.push('暂不可播')
      text.appendChild(el('p', 'queue__sub', subParts.join(' · ')))
      var stemView = formatStemView(app.stems && app.stems[musicInfo.id])
      if (stemView) {
        var stemRow = el('div', 'queue__stem' + (stemView.error ? ' is-error' : ''))
        stemRow.appendChild(el('span', 'queue__stem-text', stemView.text))
        var stemBar = el('span', 'queue__stem-bar')
        var stemFill = el('i')
        stemFill.style.width = (stemView.error ? 100 : stemView.percent) + '%'
        stemBar.appendChild(stemFill)
        stemRow.appendChild(stemBar)
        text.appendChild(stemRow)
      }
      row.appendChild(text)
      dom.queueList.appendChild(row)
    })
  }

  /* ---------- 频谱（D7）/ 音准条（E1）/ 分数卡（E2） ---------- */

  // 低配或「减少动态效果」偏好下，不渲染频谱，保持静态封面
  function initSpectrum() {
    var reduce = false
    try {
      reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    } catch (e) {
      reduce = false
    }
    var cores = navigator.hardwareConcurrency || 4
    var memory = navigator.deviceMemory || 4
    app.spectrumEnabled = !reduce && cores > 2 && memory > 2
    if (!dom.spectrum) return
    if (!app.spectrumEnabled) {
      dom.spectrum.hidden = true
      return
    }
    for (var i = 0; i < SPECTRUM_BARS; i++) {
      var bar = el('i', 'spectrum__bar')
      dom.spectrum.appendChild(bar)
      app.spectrumBars.push(bar)
    }
  }

  function updateSpectrum() {
    if (!app.spectrumEnabled || !dom.spectrum) return
    // 数据超过 1.5s 没来（暂停/切歌/桌面端关闭）就淡出，避免定格在最后一帧
    var live = app.sync.playing && app.spectrum.length && Date.now() - app.lastSpectrumAt < 1500
    dom.spectrum.classList.toggle('is-live', !!live)
    if (!live || !app.spectrumBars.length) return
    var data = app.spectrum
    var span = Math.max(1, Math.floor(data.length * 0.7))
    for (var i = 0; i < app.spectrumBars.length; i++) {
      var bin = Math.min(span - 1, Math.floor(i / app.spectrumBars.length * span))
      var value = Math.max(0, Math.min(100, Number(data[bin]) || 0))
      app.spectrumBars[i].style.transform = 'scaleY(' + (0.1 + value / 100 * 0.9).toFixed(3) + ')'
    }
  }

  function updatePitch() {
    if (!dom.pitch) return
    var freq = Number(app.pitch && app.pitch.freq) || 0
    var rms = Number(app.pitch && app.pitch.rms) || 0
    var fresh = app.sync.playing && Date.now() - app.lastPitchAt < 700
    var show = fresh && freq > 0 && rms > 0.01
    dom.pitch.hidden = !show
    if (!show) return
    var ratio = Math.log(freq / 80) / Math.log(1000 / 80)
    var percent = Math.max(0, Math.min(100, ratio * 100))
    dom.pitchDot.style.left = percent.toFixed(1) + '%'
    dom.pitchDot.style.opacity = String(Math.max(0.4, Math.min(1, rms * 2)))
  }

  function hideScore() {
    if (app.scoreTimer) {
      clearTimeout(app.scoreTimer)
      app.scoreTimer = null
    }
    if (dom.scorecard) dom.scorecard.hidden = true
  }

  function showScore(score) {
    if (!dom.scorecard || !score || typeof score.score !== 'number') return
    dom.scorecardNum.textContent = String(score.score)
    dom.scorecardSub.textContent = '音准 ' + (score.pitchScore || 0) + ' · 节奏/活跃 ' + (score.rhythmScore || 0)
    dom.scorecard.hidden = false
    if (app.scoreTimer) clearTimeout(app.scoreTimer)
    app.scoreTimer = setTimeout(function () {
      dom.scorecard.hidden = true
    }, 8000)
  }

  /* ---------- 歌词 ---------- */

  function getCurrentQueueId() {
    var current = getNowPlaying()
    if (current.nowPlaying && current.nowPlaying.queueId) return current.nowPlaying.queueId
    return (current.state.media && current.state.media.queueId) || null
  }

  function syncLyricForCurrent() {
    var queueId = getCurrentQueueId()
    if (!queueId) {
      app.lyricQueueId = null
      app.lyricLines = []
      app.lyricNodes = []
      dom.lyrics.innerHTML = ''
      setLyricsEmpty('等待点歌，歌词会自动显示在这里')
      return
    }
    if (queueId === app.lyricQueueId) return
    loadLyric(queueId)
  }

  function loadLyric(queueId) {
    app.lyricQueueId = queueId
    app.lyricLines = []
    app.lyricNodes = []
    app.activeLine = -1
    app.activeWord = -1
    app.firstVocalAt = 0
    dom.lyrics.innerHTML = ''
    setLyricsEmpty('歌词加载中…')
    api('/lyric?queueId=' + encodeURIComponent(queueId)).then(function (data) {
      if (app.lyricQueueId !== queueId) return
      app.firstVocalAt = Number(data && data.firstVocalAt) || 0
      app.lyricLines = (data && data.lines) || []
      if (app.lyricLines.length) renderLyricLines()
      else setLyricsEmpty('这首歌暂时没有歌词，跟着旋律唱吧')
    }).catch(function (err) {
      if (app.lyricQueueId !== queueId) return
      setLyricsEmpty(err.message || '歌词加载失败')
    })
  }

  // 分轨就绪后补取人声起唱时间（歌词加载时可能尚未分轨完成）
  function refreshFirstVocalOnStemReady() {
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    if (!nowPlaying || !nowPlaying.queueId) return
    if (app.lyricQueueId !== nowPlaying.queueId) return
    if (Number(app.firstVocalAt) > 0) return
    var musicId = nowPlaying.musicInfo && nowPlaying.musicInfo.id
    if (!musicId || !app.stemReady[musicId]) return
    var queueId = nowPlaying.queueId
    api('/lyric?queueId=' + encodeURIComponent(queueId)).then(function (data) {
      if (app.lyricQueueId !== queueId) return
      var at = Number(data && data.firstVocalAt) || 0
      if (at > 0) app.firstVocalAt = at
    }).catch(function () {})
  }

  function setLyricsEmpty(text) {
    dom.lyricsEmpty.textContent = text
    dom.lyricsEmpty.hidden = false
  }

  function renderLyricLines() {
    dom.lyrics.innerHTML = ''
    dom.lyricsEmpty.hidden = true
    app.lyricNodes = []
    app.lyricLines.forEach(function (line, index) {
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
        var span = el('span', 'w', line.text)
        lineEl.appendChild(span)
        wordEls.push(span)
      }
      dom.lyrics.appendChild(lineEl)
      app.lyricNodes.push({ lineEl: lineEl, wordEls: wordEls })
    })
    dom.lyrics.style.transform = 'translateY(0)'
  }

  function scrollToLine(index) {
    var node = app.lyricNodes[index]
    if (!node) return
    var wrap = dom.lyricsWrap
    var center = wrap.clientHeight / 2
    var offset = node.lineEl.offsetTop + node.lineEl.offsetHeight / 2 - center
    dom.lyrics.style.transform = 'translateY(' + (-offset) + 'px)'
  }

  function updateHighlight(ms) {
    var lines = app.lyricLines
    if (!lines.length) return
    var index = -1
    for (var i = 0; i < lines.length; i++) {
      if (ms < lines[i].start) break
      index = i
    }
    if (index !== app.activeLine) {
      for (var j = 0; j < app.lyricNodes.length; j++) {
        app.lyricNodes[j].lineEl.classList.toggle('is-active', j === index)
        app.lyricNodes[j].lineEl.classList.toggle('is-past', j < index)
        for (var k = 0; k < app.lyricNodes[j].wordEls.length; k++) {
          app.lyricNodes[j].wordEls[k].classList.remove('is-sung')
          app.lyricNodes[j].wordEls[k].classList.remove('is-current')
        }
      }
      app.activeLine = index
      app.activeWord = -1
      if (index >= 0) scrollToLine(index)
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
    if (current === app.activeWord) return
    app.activeWord = current
    var wordEls = app.lyricNodes[index].wordEls
    for (var n = 0; n < wordEls.length; n++) {
      wordEls[n].classList.toggle('is-sung', n <= current)
      wordEls[n].classList.toggle('is-current', n === current)
    }
  }

  /* ---------- 进度与时钟 ---------- */

  function renderProgress(progress, duration) {
    var percent = duration ? Math.min(100, Math.max(0, progress / duration * 100)) : 0
    dom.nowProgress.style.width = percent + '%'
    var text = formatTime(progress) + ' / ' + formatTime(duration)
    if (text !== app.lastProgressText) {
      app.lastProgressText = text
      dom.nowCur.textContent = formatTime(progress)
      dom.nowDur.textContent = formatTime(duration)
    }
  }

  function updateCountdown(t) {
    if (!dom.countdown) return
    var enabled = !(app.snapshot && app.snapshot.countdown === false)
    if (!enabled || !app.sync.playing) {
      dom.countdown.hidden = true
      return
    }
    var target
    var firstVocalAt = Number(app.firstVocalAt) || 0
    if (firstVocalAt > 0) target = firstVocalAt / 1000
    else if (app.lyricLines.length) target = Number(app.lyricLines[0].start || 0) / 1000
    else target = COUNTDOWN_FALLBACK
    var remain = target - t
    if (!isFinite(target) || target <= 0 || remain <= 0) {
      dom.countdown.hidden = true
      return
    }
    var num = Math.ceil(remain)
    dom.countdownNum.textContent = String(num)
    dom.countdown.hidden = false
    dom.countdown.classList.toggle('is-urgent', num <= 3)
  }

  function tick() {
    var nowTick = Date.now()
    if (nowTick - app.audioAlignTickAt >= 100) {
      app.audioAlignTickAt = nowTick
      alignBrowserAudioClock()
    }
    var t
    if (isLocalAudio()) {
      // 本屏发声时直接用 <audio> 的真实播放时间，歌词与声音严格同步；
      // 重新加载音频源期间 currentTime 会短暂归零，先用待跳转进度兜底，避免歌词闪回开头
      t = app.audioReloading && app.audioPendingSeek > 0
        ? app.audioPendingSeek
        : (Number(app.audio.currentTime) || 0)
    } else {
      t = app.sync.progress
      if (app.sync.playing) t += (Date.now() - app.sync.at) / 1000
    }
    var duration = app.sync.duration
    if (isLocalAudio() && app.audio && isFinite(app.audio.duration) && app.audio.duration > 0) duration = app.audio.duration
    if (duration && t > duration) t = duration
    renderProgress(t, duration)
    updateCountdown(t)
    updateSpectrum()
    updatePitch()
    var offset = Number(app.lyric && app.lyric.offset) || 0
    updateHighlight((t + offset) * 1000)
    requestAnimationFrame(tick)
  }

  function updateClock() {
    var now = new Date()
    dom.clock.textContent = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
  }

  /* ---------- 常驻二维码 ---------- */

  function loadInvite() {
    // 还没有 token 时不发请求，避免首屏出现一次无 token 的 401
    if (!app.token) return
    var fresh = app.qrData && Date.now() - app.qrFetchedAt < INVITE_TTL
    if (fresh) {
      applyInvite(app.qrData)
      return
    }
    if (app.qrLoading) return
    app.qrLoading = true
    api('/invite').then(function (data) {
      app.qrData = data
      app.qrFetchedAt = Date.now()
      applyInvite(data)
    }).catch(function () {}).finally(function () {
      app.qrLoading = false
    })
  }

  function applyInvite(data) {
    if (!data) return
    if (data.qr) dom.qrImg.src = data.qr
    dom.qrUrl.textContent = data.url || ''
  }

  function bindEvents() {
    if (dom.soundGate) dom.soundGate.addEventListener('click', unlockScreenAudio)
    if (dom.soundDevice) {
      dom.soundDevice.addEventListener('change', function () {
        app.audioSinkId = dom.soundDevice.value || ''
        try {
          if (app.audioSinkId) localStorage.setItem(SINK_KEY, app.audioSinkId)
          else localStorage.removeItem(SINK_KEY)
        } catch (e) {}
        applyAudioSinkToAll()
      })
    }
    window.addEventListener('resize', function () {
      if (app.activeLine >= 0) scrollToLine(app.activeLine)
    })
    // G4：只用遥控器/键盘即可完成 播放暂停/切歌/重唱/切伴奏（歌词微调挪到 [] 与 ,.）
    window.addEventListener('keydown', function (event) {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      var tag = event.target && event.target.tagName
      if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA') return
      // 开声引导弹层显示时，键盘操作交给弹层，避免误触发播放控制
      if (dom.soundGate && !dom.soundGate.hidden) return
      var font = Number(app.lyric && app.lyric.font) || 0
      var offset = Number(app.lyric && app.lyric.offset) || 0
      var key = event.key
      if (key === ' ' || key === 'Enter' || key === 'p' || key === 'P') {
        sendControl(app.sync.playing ? 'pause' : 'play')
        toast(app.sync.playing ? '已暂停' : '继续演唱')
      } else if (key === 'ArrowRight') {
        sendControl('next')
        toast('切到下一首')
      } else if (key === 'ArrowLeft') {
        sendControl('replay')
        toast('重唱这首')
      } else if (key === 'ArrowUp' || key === 'ArrowDown') {
        cycleVocalMode(key === 'ArrowUp')
      } else if (key === '1' || key === '2' || key === '3') {
        var modes = ['original', 'cut', 'guide']
        var labels = ['原唱', '伴唱', '导唱']
        var index = Number(key) - 1
        sendControl('vocalMode', modes[index])
        toast('声态：' + labels[index])
      } else if (key === '[' || key === ']') {
        var nextFont = Math.max(0, Math.min(2, font + (key === ']' ? 1 : -1)))
        sendControl('lyricFont', nextFont)
        toast('歌词字号：' + ['偏小', '标准', '偏大'][nextFont])
      } else if (key === '.' || key === ',') {
        var nextOffset = offset + (key === '.' ? 0.5 : -0.5)
        sendControl('lyricOffset', nextOffset)
        toast('歌词偏移：' + (nextOffset > 0 ? '+' : '') + nextOffset + 's')
      } else if (key === 'r' || key === 'R') {
        sendControl('lyricOffset', 0)
        toast('歌词偏移已归零')
      } else if (key === 'f' || key === 'F') {
        toggleFullscreen()
        return
      } else {
        return
      }
      event.preventDefault()
    })
  }

  // 电视上一般用遥控器，方向键已用于播放控制；声态改成上下键循环
  function cycleVocalMode(forward) {
    var order = ['original', 'cut', 'guide']
    var labels = { original: '原唱', cut: '伴唱', guide: '导唱' }
    var current = (app.snapshot && app.snapshot.vocalMode) || 'cut'
    var index = order.indexOf(current)
    if (index < 0) index = 1
    index = forward ? (index + 1) % order.length : (index + order.length - 1) % order.length
    sendControl('vocalMode', order[index])
    toast('声态：' + labels[order[index]])
  }

  function toggleFullscreen() {
    try {
      if (document.fullscreenElement) document.exitFullscreen()
      else document.documentElement.requestFullscreen()
    } catch (e) {
      toast('当前浏览器不支持全屏')
    }
  }

  function init() {
    cacheDom()
    app.clientId = getOrCreateClientId()
    try {
      app.audioSinkId = localStorage.getItem(SINK_KEY) || ''
    } catch (e) {}
    bindEvents()
    window.addEventListener('offline', handleOffline)
    window.addEventListener('online', handleOnline)
    document.addEventListener('pointerdown', handlePitchGesture)
    document.addEventListener('touchstart', handlePitchGesture, { passive: true })
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || !app.token) return
      refreshSession()
      if (!app.wsConnected && !app.ws) scheduleReconnect(0)
    })
    refreshSoundDevices()
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', refreshSoundDevices)
    }
    initSpectrum()
    updateClock()
    setInterval(updateClock, 1000)
    setInterval(loadInvite, INVITE_TTL)
    setInterval(checkConnectionHealth, 10000)
    setInterval(sendClockPing, 2000)
    // 仅大屏发声时本屏是进度基准，4Hz 上报让电脑端与手机拿到更新鲜的进度
    setInterval(reportProgressBeat, 250)
    setInterval(function () {
      syncAltAudio()
      syncGuideAudio()
    }, 250)
    requestAnimationFrame(tick)

    app.ticket = getTicketFromUrl()
    var savedToken = localStorage.getItem(TOKEN_KEY)
    if (savedToken) {
      app.token = savedToken
      loadSession().catch(function (err) {
        if (err && err.code === 'network') {
          // 断网/主机不可达：保留登录票据与当前画面，等待自动重连
          app.online = navigator.onLine !== false
          setConnectionState(app.online ? 'reconnecting' : 'offline')
          scheduleReconnect(2000)
          return
        }
        // 静默重新进入，不提示用户刷新
        joinScreen().catch(function () {})
      })
    } else {
      joinScreen().catch(function () {})
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
