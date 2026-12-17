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
    retry: 0,
    retryTimer: null,
    rejoinPromise: null,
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
    scoreTimer: null,
    currentQueueId: null,
    // 模式 B：本屏浏览器 <audio> 发声
    clientId: '',
    audio: null,
    audioQueueId: null,
    audioPendingSeek: 0,
    audioBlocked: false,
    audioSeekGuardAt: 0,
    soundHintShown: false,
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
    dom.nowProgress = $('now-progress')
    dom.nowCur = $('now-cur')
    dom.nowDur = $('now-dur')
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
    dom.spectrum = $('spectrum')
    dom.recIndicator = $('rec-indicator')
    dom.pitch = $('pitch')
    dom.pitchDot = $('pitch-dot')
    dom.scorecard = $('scorecard')
    dom.scorecardNum = $('scorecard-num')
    dom.scorecardSub = $('scorecard-sub')
    dom.soundToggle = $('sound-toggle')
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

  function apiRequest(path, options) {
    options = options || {}
    var headers = { 'Content-Type': 'application/json' }
    if (app.token) headers.Authorization = 'Bearer ' + app.token
    return fetch('/ktv/api' + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    }).then(function (res) {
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
      }
      connectWs()
      loadInvite()
      if (app.rejoinPromise === task) app.rejoinPromise = null
    }).catch(function (err) {
      if (app.rejoinPromise === task) app.rejoinPromise = null
      setLyricsEmpty(err.message || '大屏连接失败，稍后自动重试')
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
      connectWs()
      loadInvite()
    })
  }

  function refreshSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      renderAll()
    }).catch(function () {})
  }

  function closeWs() {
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

  function connectWs() {
    if (!app.token) return
    closeWs()
    var protocol = location.protocol === 'https:' ? 'wss' : 'ws'
    var ws = new WebSocket(protocol + '://' + location.host + '/ktv/ws?k=' + encodeURIComponent(app.token))
    app.ws = ws
    ws.onopen = function () {
      app.retry = 0
      refreshSession()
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
      app.ws = null
      if (!app.token) return
      app.retry += 1
      var delay = Math.min(MAX_RETRY_DELAY, 1000 * Math.pow(2, app.retry - 1))
      app.retryTimer = setTimeout(function () {
        loadSession().catch(function () {
          connectWs()
        })
      }, delay)
    }
  }

  function handleWsMessage(message) {
    if (!message || !message.type) return
    if (!app.snapshot) app.snapshot = {}
    switch (message.type) {
      case 'snapshot':
        app.snapshot = message.data
        renderAll()
        break
      case 'state':
        app.snapshot.state = message.data
        applyState(message.data)
        renderNow()
        break
      case 'playback':
        // 模式 B：发声方/实际出声端/播放地址变化（大屏切本屏出声、手机接管、切歌）
        app.snapshot.playbackOwner = message.data && message.data.owner
        app.snapshot.browserClientId = (message.data && message.data.clientId) || ''
        app.snapshot.playUrl = message.data && message.data.playUrl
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
      case 'score':
        if (message.data) showScore(message.data)
        else hideScore()
        break
    }
  }

  function renderRecordingIndicator() {
    if (dom.recIndicator) dom.recIndicator.hidden = !app.recording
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

  function renderAll() {
    var snapshot = app.snapshot || {}
    applyState(snapshot.state)
    if (snapshot.lyric) app.lyric = snapshot.lyric
    dom.hostName.textContent = snapshot.hostName || '家庭K歌'
    app.recording = !!snapshot.recording
    renderRecordingIndicator()
    applyLyricSettings()
    renderNow()
    renderQueue()
    syncLyricForCurrent()
    if (!app.soundHintShown && getPlaybackOwner() !== 'browser' && snapshot.nowPlaying && dom.soundToggle) {
      app.soundHintShown = true
      toast('想用这台设备出声？点右上角「本屏出声」')
    }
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
    if (!dom.soundToggle) return
    var owner = getPlaybackOwner()
    var active = isActiveBrowserPlayer()
    var text = '本屏出声'
    if (active) {
      if (owner === 'both') text = app.audioBlocked ? '点此恢复本屏出声' : '本屏出声中 · 切回仅电脑'
      else text = '本屏出声中 · 切回电脑'
    }
    dom.soundToggle.hidden = false
    dom.soundToggle.classList.toggle('is-on', active)
    dom.soundToggle.textContent = text
    updateSoundDeviceSelect()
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
      refreshSoundDevices()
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
        applyAudioSinkId(app.audio)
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

  function ensureAudio() {
    if (app.audio) return app.audio
    var audio = new Audio()
    audio.preload = 'auto'
    audio.addEventListener('loadedmetadata', function () {
      if (app.audioPendingSeek > 0) {
        var target = app.audioPendingSeek
        app.audioPendingSeek = 0
        try {
          if (isFinite(audio.duration) && audio.duration > 0) target = Math.min(target, Math.max(0, audio.duration - 0.2))
          audio.currentTime = target
        } catch (e) {}
      }
    })
    audio.addEventListener('ended', function () {
      reportProgress({ ended: true })
    })
    audio.addEventListener('play', function () {
      app.audioBlocked = false
    })
    audio.addEventListener('pause', function () {
      if (!audio.ended) reportProgress()
    })
    audio.addEventListener('error', function () {
      if (getPlaybackOwner() !== 'desktop') toast('音频加载失败，请检查网络后重试')
    })
    app.audio = audio
    applyAudioSinkId(audio)
    return audio
  }

  function applyAudioVolume(audio, state) {
    var volume = typeof state.volume === 'number' ? state.volume : 100
    audio.volume = state.mute ? 0 : Math.max(0, Math.min(1, volume / 100))
  }

  // 把主机的播放状态/进度同步到本屏 <audio>（仅浏览器发声模式生效）
  function syncAudio() {
    renderSoundButton()
    if (!isActiveBrowserPlayer()) {
      if (app.audio && !app.audio.paused) app.audio.pause()
      app.audioQueueId = null
      return
    }
    var snapshot = app.snapshot || {}
    var playUrl = snapshot.playUrl || ''
    var nowPlaying = snapshot.nowPlaying
    var queueId = (nowPlaying && nowPlaying.queueId) || ''
    if (!playUrl) {
      if (app.audio && !app.audio.paused) app.audio.pause()
      return
    }
    if (!app.token) return
    var audio = ensureAudio()
    var state = getState()
    applyAudioVolume(audio, state)
    // 换歌（或换 token）时重新加载音频
    if (app.audioQueueId !== queueId) {
      app.audioQueueId = queueId
      app.audioPendingSeek = Number(state.progress) > 1 ? Number(state.progress) : 0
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
              toast('浏览器拦截了自动播放，请点右上角「本屏出声」')
            }
          })
        }
      }
    } else if (!audio.paused) {
      audio.pause()
    }
    // 手机端拖动进度/重唱后，本屏进度跟随主机下发值；同时发声时要求更紧的对齐
    var driftLimit = getPlaybackOwner() === 'both' ? 1 : 2.5
    if (Date.now() - app.audioSeekGuardAt > 1500 && isFinite(audio.duration) && audio.duration > 0) {
      var target = Number(state.progress) || 0
      if (Math.abs(audio.currentTime - target) > driftLimit) {
        try { audio.currentTime = Math.max(0, Math.min(audio.duration - 0.2, target)) } catch (e) {}
      }
    }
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
      if (promise && promise.catch) promise.catch(function () {})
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
      if (replayPromise && replayPromise.catch) replayPromise.catch(function () {})
      reportProgress()
    }
  }

  function toggleLocalSound() {
    if (!app.token || !app.snapshot) return
    var owner = getPlaybackOwner()
    // 同时发声：本屏还没真正出声（多因自动播放被拦截）时，点击只负责恢复播放
    if (owner === 'both' && (app.audioBlocked || !app.audio || app.audio.paused)) {
      var resumeAudio = ensureAudio()
      applyAudioVolume(resumeAudio, getState())
      app.audioBlocked = false
      if (!resumeAudio.src) syncAudio()
      var resumePromise = resumeAudio.play()
      if (resumePromise && resumePromise.catch) {
        resumePromise.catch(function () { app.audioBlocked = true })
      }
      renderSoundButton()
      toast('本屏已开始出声')
      return
    }
    // 同时发声且已在出声：点击切回仅电脑
    if (owner === 'both') {
      app.snapshot.playbackOwner = 'desktop'
      app.snapshot.browserClientId = ''
      app.snapshot.playUrl = ''
      syncAudio()
      api('/playback', { method: 'POST', body: { owner: 'desktop' } }).then(function () {
        toast('已切回仅电脑出声')
      }).catch(function (err) {
        toast(err.message || '切换失败')
        refreshSession().catch(function () {})
      })
      return
    }
    if (isActiveBrowserPlayer()) {
      // 切回电脑发声
      app.snapshot.playbackOwner = 'desktop'
      app.snapshot.browserClientId = ''
      app.snapshot.playUrl = ''
      syncAudio()
      api('/playback', { method: 'POST', body: { owner: 'desktop' } }).then(function () {
        toast('已切回电脑出声')
      }).catch(function (err) {
        toast(err.message || '切换失败')
        refreshSession().catch(function () {})
      })
      return
    }
    var snapshot = app.snapshot
    var nowPlaying = snapshot.nowPlaying
    if (!nowPlaying || !nowPlaying.queueId) {
      toast('还没有正在演唱的歌曲')
      return
    }
    // 切到本屏出声：在用户手势内先启动音频，避开浏览器自动播放限制
    var audio = ensureAudio()
    var state = getState()
    applyAudioVolume(audio, state)
    var queueId = nowPlaying.queueId
    app.audioQueueId = queueId
    app.audioPendingSeek = Number(state.progress) > 1 ? Number(state.progress) : 0
    audio.src = '/ktv/audio/' + encodeURIComponent(queueId) + '?k=' + encodeURIComponent(app.token)
    audio.load()
    snapshot.playbackOwner = 'browser'
    snapshot.browserClientId = app.clientId
    snapshot.playUrl = '/ktv/audio/' + encodeURIComponent(queueId)
    var promise = audio.play()
    if (promise && promise.catch) promise.catch(function () {
      app.audioBlocked = true
    })
    syncAudio()
    renderNow()
    api('/playback', { method: 'POST', body: { owner: 'browser', clientId: app.clientId } }).then(function () {
      app.soundHintShown = true
      toast('本屏出声已开启，电脑已停止发声')
    }).catch(function (err) {
      if (app.audio) app.audio.pause()
      app.audioQueueId = null
      snapshot.playbackOwner = 'desktop'
      snapshot.browserClientId = ''
      snapshot.playUrl = ''
      syncAudio()
      toast(err.message || '切换失败')
    })
  }

  function getNowPlaying() {
    var nowPlaying = app.snapshot && app.snapshot.nowPlaying
    var state = getState()
    var media = (nowPlaying && nowPlaying.musicInfo) || state.media
    return { nowPlaying: nowPlaying || null, media: media || null, state: state }
  }

  function setCover(node, media) {
    var pic = media && media.meta && media.meta.picUrl
    if (!pic && media && media.picUrl) pic = media.picUrl
    if (pic) {
      node.style.backgroundImage = 'url("' + String(pic).replace(/"/g, '%22') + '")'
      node.classList.add('has-img')
    } else {
      node.style.backgroundImage = ''
      node.classList.remove('has-img')
    }
  }

  function renderNow() {
    var current = getNowPlaying()
    var state = current.state
    var media = current.media
    var playing = state.status === 'playing'
    var paused = state.status === 'paused'

    dom.stage.classList.toggle('is-playing', playing)
    dom.nowState.textContent = playing ? '演唱中' : paused ? '已暂停' : media ? '准备中' : '等待点歌'

    var title = media ? (media.name || '未知歌曲') : '今晚的家庭演唱会'
    var singer = media && media.singer ? media.singer : ''
    var requester = current.nowPlaying && current.nowPlaying.requestedBy ? current.nowPlaying.requestedBy + ' 点的' : ''
    dom.nowTitle.textContent = title
    dom.nowMeta.textContent = [singer, requester].filter(Boolean).join(' · ') || (media ? '正在演唱' : '手机扫码，点一首歌热热场子')
    setCover(dom.nowCover, media)

    // 换歌时收掉上一首的分数卡与音准条
    var queueId = getCurrentQueueId()
    if (queueId !== app.currentQueueId) {
      app.currentQueueId = queueId
      hideScore()
      app.pitch = null
    }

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
      text.appendChild(el('p', 'queue__name', musicInfo.name || '未知歌曲'))
      var subParts = [musicInfo.singer || '未知歌手', (item.requestedBy || '家人') + ' 点的']
      if (item.unavailable) subParts.push('暂不可播')
      text.appendChild(el('p', 'queue__sub', subParts.join(' · ')))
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
    dom.lyrics.innerHTML = ''
    setLyricsEmpty('歌词加载中…')
    api('/lyric?queueId=' + encodeURIComponent(queueId)).then(function (data) {
      if (app.lyricQueueId !== queueId) return
      app.lyricLines = (data && data.lines) || []
      if (app.lyricLines.length) renderLyricLines()
      else setLyricsEmpty('这首歌暂时没有歌词，跟着旋律唱吧')
    }).catch(function (err) {
      if (app.lyricQueueId !== queueId) return
      setLyricsEmpty(err.message || '歌词加载失败')
    })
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
    if (app.lyricLines.length) target = Number(app.lyricLines[0].start || 0) / 1000
    else target = COUNTDOWN_FALLBACK
    var remain = target - t
    if (!isFinite(target) || target <= 0 || remain <= 0.05) {
      dom.countdown.hidden = true
      return
    }
    var num = Math.ceil(remain)
    dom.countdownNum.textContent = String(num)
    dom.countdown.hidden = false
    dom.countdown.classList.toggle('is-urgent', num <= 3)
  }

  function tick() {
    var t
    if (isLocalAudio()) {
      // 本屏发声时直接用 <audio> 的真实播放时间，歌词与声音严格同步
      t = Number(app.audio.currentTime) || 0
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
    if (dom.soundToggle) dom.soundToggle.addEventListener('click', toggleLocalSound)
    if (dom.soundDevice) {
      dom.soundDevice.addEventListener('change', function () {
        app.audioSinkId = dom.soundDevice.value || ''
        try {
          if (app.audioSinkId) localStorage.setItem(SINK_KEY, app.audioSinkId)
          else localStorage.removeItem(SINK_KEY)
        } catch (e) {}
        applyAudioSinkId(app.audio)
      })
    }
    window.addEventListener('resize', function () {
      if (app.activeLine >= 0) scrollToLine(app.activeLine)
    })
    // G4：只用遥控器/键盘即可完成 播放暂停/切歌/重唱/切伴奏（歌词微调挪到 [] 与 ,.）
    window.addEventListener('keydown', function (event) {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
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
    refreshSoundDevices()
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', refreshSoundDevices)
    }
    initSpectrum()
    updateClock()
    setInterval(updateClock, 1000)
    setInterval(loadInvite, INVITE_TTL)
    setInterval(reportProgressBeat, 1000)
    requestAnimationFrame(tick)

    app.ticket = getTicketFromUrl()
    var savedToken = localStorage.getItem(TOKEN_KEY)
    if (savedToken) {
      app.token = savedToken
      loadSession().catch(function () {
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
