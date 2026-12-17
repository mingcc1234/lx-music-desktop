/* 家庭K歌 · 电视大屏（P1：逐字歌词 / 进度 / 下一首 / 待机二维码） */
(function () {
  'use strict'

  var TOKEN_KEY = 'lx_ktv_screen_token'
  var IDLE_MS = 60000
  var INVITE_TTL = 30000
  var MAX_RETRY_DELAY = 8000
  var MAX_QUEUE_ROWS = 6

  var app = {
    token: '',
    ticket: '',
    snapshot: null,
    ws: null,
    retry: 0,
    retryTimer: null,
    rejoining: false,
    lyricQueueId: null,
    lyricLines: [],
    lyricNodes: [],
    lyricLoading: false,
    sync: { progress: 0, duration: 0, playing: false, at: Date.now() },
    activeLine: -1,
    activeWord: -1,
    lastProgressText: '',
    idleTimer: null,
    qrData: null,
    qrFetchedAt: 0,
    qrLoading: false,
  }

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
    dom.qrOverlay = $('qr-overlay')
    dom.qrImg = $('qr-img')
    dom.qrUrl = $('qr-url')
  }

  function api(path, options) {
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
          handleUnauthorized()
          throw new Error(data.message || '登录已失效')
        }
        if (!res.ok || data.ok === false) throw new Error(data.message || '请求失败')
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

  function handleUnauthorized() {
    app.token = ''
    localStorage.removeItem(TOKEN_KEY)
    closeWs()
    joinScreen()
  }

  function joinScreen() {
    if (app.rejoining) return
    app.rejoining = true
    api('/join', { method: 'POST', body: { screen: true, ticket: app.ticket } })
      .then(function (data) {
        app.token = data.sessionToken
        localStorage.setItem(TOKEN_KEY, app.token)
        if (data.session) {
          app.snapshot = data.session
          renderAll()
        }
        connectWs()
      })
      .catch(function (err) {
        setLyricsEmpty(err.message || '大屏连接失败，稍后自动重试')
        setTimeout(joinScreen, 3000)
      })
      .finally(function () {
        app.rejoining = false
      })
  }

  function loadSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      renderAll()
      connectWs()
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
      case 'queue':
        app.snapshot.queue = message.data
        renderQueue()
        break
      case 'history':
        app.snapshot.history = message.data
        break
    }
    armIdle()
  }

  function applyState(state) {
    app.sync.progress = Number(state && state.progress) || 0
    app.sync.duration = Number(state && state.duration) || 0
    app.sync.playing = !!(state && state.status === 'playing')
    app.sync.at = Date.now()
  }

  function renderAll() {
    var snapshot = app.snapshot || {}
    applyState(snapshot.state)
    dom.hostName.textContent = snapshot.hostName || '家庭K歌'
    renderNow()
    renderQueue()
    syncLyricForCurrent()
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
      text.appendChild(el('p', 'queue__sub', [musicInfo.singer || '未知歌手', (item.requestedBy || '家人') + ' 点的'].join(' · ')))
      row.appendChild(text)
      dom.queueList.appendChild(row)
    })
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

  function tick() {
    var t = app.sync.progress
    if (app.sync.playing) t += (Date.now() - app.sync.at) / 1000
    var duration = app.sync.duration
    if (duration && t > duration) t = duration
    renderProgress(t, duration)
    updateHighlight(t * 1000)
    requestAnimationFrame(tick)
  }

  function updateClock() {
    var now = new Date()
    dom.clock.textContent = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
  }

  /* ---------- 待机二维码屏保 ---------- */

  function armIdle() {
    if (app.idleTimer) clearTimeout(app.idleTimer)
    app.idleTimer = setTimeout(showQr, IDLE_MS)
  }

  function showQr() {
    if (!app.snapshot || app.sync.playing) {
      armIdle()
      return
    }
    dom.qrOverlay.hidden = false
    requestAnimationFrame(function () {
      dom.qrOverlay.classList.add('is-open')
    })
    loadInvite()
  }

  function hideQr() {
    if (dom.qrOverlay.hidden) return
    dom.qrOverlay.classList.remove('is-open')
    setTimeout(function () {
      if (!dom.qrOverlay.classList.contains('is-open')) dom.qrOverlay.hidden = true
    }, 420)
  }

  function loadInvite() {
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
    var events = ['pointerdown', 'keydown', 'touchstart']
    events.forEach(function (name) {
      document.addEventListener(name, function () {
        hideQr()
        armIdle()
      }, { passive: true })
    })
    dom.qrOverlay.addEventListener('click', function () {
      hideQr()
      armIdle()
    })
    window.addEventListener('resize', function () {
      if (app.activeLine >= 0) scrollToLine(app.activeLine)
    })
  }

  function init() {
    cacheDom()
    bindEvents()
    updateClock()
    setInterval(updateClock, 1000)
    armIdle()
    requestAnimationFrame(tick)

    app.ticket = getTicketFromUrl()
    var savedToken = localStorage.getItem(TOKEN_KEY)
    if (savedToken) {
      app.token = savedToken
      loadSession().catch(function () {
        app.token = ''
        localStorage.removeItem(TOKEN_KEY)
        joinScreen()
      })
    } else {
      joinScreen()
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
