/* 家庭K歌 · 手机点歌 / 遥控（P0） */
(function () {
  'use strict'

  var TOKEN_KEY = 'lx_ktv_token'
  var NICKNAME_KEY = 'lx_ktv_nickname'
  var MAX_RETRY_DELAY = 8000
  var PLAY_PENDING_TTL = 2000
  var VOLUME_PENDING_TTL = 3000
  var ECHO_EPSILON = 1
  var FAV_KEY = 'lx_ktv_favorites'
  var MAX_FAVORITES = 30
  var SOURCE_LABEL = { kw: '酷我', kg: '酷狗', tx: 'QQ', wy: '网易', mg: '咪咕', local: '本地' }

  var app = {
    token: '',
    nickname: '',
    ticket: '',
    snapshot: null,
    searchList: [],
    favorites: [],
    ws: null,
    retry: 0,
    retryTimer: null,
    seekDragging: false,
    volumeDragging: false,
    toastTimer: null,
    tab: 'search',
    lastQueueLength: -1,
    rejoining: false,
    pendingPlay: null,
    pendingVolume: null,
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

    dom.tabSearch = $('tab-search')
    dom.tabQueue = $('tab-queue')
    dom.tabHistory = $('tab-history')
    dom.tabFav = $('tab-fav')
    dom.queueBadge = $('queue-badge')
    dom.panelSearch = $('panel-search')
    dom.panelQueue = $('panel-queue')
    dom.panelHistory = $('panel-history')
    dom.panelFavorite = $('panel-favorite')

    dom.searchForm = $('search-form')
    dom.searchInput = $('search-input')
    dom.searchBtn = $('search-btn')
    dom.searchStatus = $('search-status')
    dom.searchIntro = $('search-intro')
    dom.quickKeywords = $('quick-keywords')
    dom.results = $('results')

    dom.queue = $('queue')
    dom.queueCount = $('queue-count')
    dom.btnClearQueue = $('btn-clear-queue')
    dom.history = $('history')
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

    dom.toast = $('toast')
    dom.playButtons = document.querySelectorAll('[data-control="toggle"]')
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
        if (!res.ok || data.ok === false) {
          throw new Error(data.message || '请求失败')
        }
        return data.data === undefined ? data : data.data
      })
    })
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
        toast(err.message)
      })
      .finally(function () {
        if (button) button.disabled = false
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

  function showJoin(message) {
    closeSheet(true)
    dom.joinView.hidden = false
    dom.mainView.hidden = true
    dom.remoteDock.hidden = true
    dom.joinError.textContent = message || ''
    if (app.nickname) dom.nicknameInput.value = app.nickname
    else if (dom.nicknameInput.value) app.nickname = dom.nicknameInput.value
  }

  function showMain() {
    dom.joinView.hidden = true
    dom.mainView.hidden = false
    dom.remoteDock.hidden = false
    dom.myNickname.textContent = app.nickname ? '我是 ' + app.nickname : '我是家人'
  }

  function handleUnauthorized() {
    app.token = ''
    localStorage.removeItem(TOKEN_KEY)
    closeWs()
    if (!app.nickname) {
      showJoin('登录已失效，请输入昵称重新进入')
      return
    }
    if (app.rejoining) return
    app.rejoining = true
    join({ nickname: app.nickname, silent: true }).finally(function () {
      app.rejoining = false
    })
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
      if (data.session) app.snapshot = data.session
      showMain()
      render()
      connectWs()
      if (history.replaceState) history.replaceState(null, '', '/ktv/')
    }).catch(function (err) {
      if (silent) {
        showJoin(err.message)
        return
      }
      dom.joinError.textContent = err.message
    }).finally(function () {
      if (!silent) dom.joinBtn.disabled = false
    })
  }

  function loadSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      showMain()
      render()
      connectWs()
    })
  }

  // 只同步数据、不重建连接：重连成功或页面回到前台时刷新主机真实状态
  function refreshSession() {
    return api('/session').then(function (session) {
      app.snapshot = session
      render()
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
      // 重连后主动拉取一次会话，避免按钮停留在断线前的旧状态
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
        render()
        break
      case 'state':
        app.snapshot.state = message.data
        renderNowPlaying()
        break
      case 'queue':
        app.snapshot.queue = message.data
        renderQueue()
        renderNowPlaying()
        break
      case 'history':
        app.snapshot.history = message.data
        renderHistory()
        break
      case 'notice':
        toast(message.data && message.data.text)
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

  function setCover(node, media) {
    var pic = (media && media.meta && media.meta.picUrl) || (media && media.picUrl)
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
    renderNowPlaying()
    renderQueue()
    renderHistory()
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
    var meta

    if (media) {
      meta = [singer, requester].filter(Boolean).join(' · ')
      if (!meta) meta = '正在演唱'
    } else {
      meta = '点一首歌，热热场子'
    }

    renderPlayState(playing)
    dom.heroState.textContent = playing ? '演唱中' : paused ? '已暂停' : media ? '准备中' : '等待点歌'
    dom.heroSong.textContent = title
    dom.heroMeta.textContent = meta
    setCover(dom.heroCover, media)

    var next = app.snapshot && app.snapshot.queue && app.snapshot.queue[0]
    if (next && next.musicInfo) {
      dom.heroNext.textContent = '下一首：' + (next.musicInfo.name || '未知歌曲') + (next.musicInfo.singer ? ' · ' + next.musicInfo.singer : '')
      dom.heroNext.hidden = false
    } else {
      dom.heroNext.hidden = true
    }

    dom.miniTitle.textContent = title
    dom.miniSub.textContent = media
      ? (playing ? '演唱中' : paused ? '已暂停' : '准备中') + (requester ? ' · ' + requester : '')
      : '等待点歌'
    setCover(dom.miniCover, media)

    dom.sheetSong.textContent = title
    dom.sheetSinger.textContent = [singer, requester].filter(Boolean).join(' · ') || '等待点歌'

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
    dom.btnClearQueue.hidden = !queue.length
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
      meta.appendChild(name)
      meta.appendChild(el('p', 'row__sub', [musicInfo.singer || '未知歌手', (item.requestedBy || '家人') + ' 点的'].join(' · ')))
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
      meta.appendChild(el('p', 'row__name', musicInfo.name || '未知歌曲'))
      meta.appendChild(el('p', 'row__sub', [musicInfo.singer || '未知歌手', (item.requestedBy || '家人') + ' 唱的'].join(' · ')))
      row.appendChild(meta)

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
      meta.appendChild(el('p', 'row__name', musicInfo.name || '未知歌曲'))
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

  function renderResults() {
    dom.results.innerHTML = ''
    var list = app.searchList
    if (!list.length) return
    list.forEach(function (musicInfo, index) {
      var row = el('div', 'row')

      row.appendChild(el('span', 'row__cover' + (index % 3 === 1 ? ' row__cover--alt' : ''), SOURCE_LABEL[musicInfo.source] || '♪'))

      var meta = el('div', 'row__meta')
      meta.appendChild(el('p', 'row__name', musicInfo.name || '未知歌曲'))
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

      dom.results.appendChild(row)
    })
  }

  function setTab(tab) {
    app.tab = tab
    var tabs = [
      { key: 'search', tab: dom.tabSearch, panel: dom.panelSearch },
      { key: 'queue', tab: dom.tabQueue, panel: dom.panelQueue },
      { key: 'history', tab: dom.tabHistory, panel: dom.panelHistory },
      { key: 'favorite', tab: dom.tabFav, panel: dom.panelFavorite },
    ]
    tabs.forEach(function (entry) {
      var active = entry.key === tab
      entry.tab.classList.toggle('is-active', active)
      entry.panel.hidden = !active
    })
  }

  function runSearch(keyword) {
    keyword = (keyword || '').trim()
    if (!keyword) return
    dom.searchInput.value = keyword
    dom.searchStatus.textContent = '搜索中…'
    dom.searchStatus.classList.remove('is-error')
    dom.searchBtn.disabled = true
    dom.searchIntro.hidden = true
    app.searchList = []
    dom.results.innerHTML = ''
    api('/search', { method: 'POST', body: { keyword: keyword } }).then(function (list) {
      app.searchList = list || []
      if (app.searchList.length) {
        dom.searchStatus.textContent = '找到 ' + app.searchList.length + ' 首，点击右侧「点歌」'
        renderResults()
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

  function openSheet() {
    dom.sheet.hidden = false
    dom.sheetMask.hidden = false
    document.body.classList.add('sheet-open')
    renderNowPlaying()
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
    dom.joinForm.addEventListener('submit', function (event) {
      event.preventDefault()
      join()
    })
    dom.leaveBtn.addEventListener('click', function () {
      localStorage.removeItem(TOKEN_KEY)
      app.token = ''
      closeWs()
      showJoin('已退出，输入昵称可重新进入')
    })

    dom.tabSearch.addEventListener('click', function () { setTab('search') })
    dom.tabQueue.addEventListener('click', function () { setTab('queue') })
    dom.tabHistory.addEventListener('click', function () { setTab('history') })
    dom.tabFav.addEventListener('click', function () { setTab('favorite') })

    dom.btnClearQueue.addEventListener('click', function () {
      var queue = (app.snapshot && app.snapshot.queue) || []
      if (!queue.length) return
      if (!window.confirm('确定清空已点队列吗？正在演唱的歌曲会保留。')) return
      api('/queue/clear', { method: 'POST' })
        .then(function (data) { toast(data.message || '已清空') })
        .catch(function (err) { toast(err.message) })
    })

    dom.searchForm.addEventListener('submit', function (event) {
      event.preventDefault()
      runSearch(dom.searchInput.value)
    })
    dom.quickKeywords.addEventListener('click', function (event) {
      var target = event.target
      while (target && target !== dom.quickKeywords && !target.dataset.keyword) target = target.parentNode
      if (target && target.dataset && target.dataset.keyword) runSearch(target.dataset.keyword)
    })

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
      dom.volumeVal.textContent = dom.volumeInput.value
    })
    dom.volumeInput.addEventListener('change', function () {
      app.volumeDragging = false
      var target = Number(dom.volumeInput.value)
      var state = getState()
      app.pendingVolume = {
        target: target,
        at: Date.now(),
        baseRev: typeof state.revision === 'number' ? state.revision : 0,
      }
      dom.volumeVal.textContent = String(target)
      control('volume', target / 100)
    })

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && app.token) refreshSession()
    })
  }

  function init() {
    cacheDom()
    loadFavorites()
    bindEvents()
    renderFavorites()
    setTab('search')
    app.ticket = getTicketFromUrl()
    app.nickname = localStorage.getItem(NICKNAME_KEY) || ''
    var savedToken = localStorage.getItem(TOKEN_KEY)
    if (savedToken) {
      app.token = savedToken
      loadSession().catch(function () {
        app.token = ''
        localStorage.removeItem(TOKEN_KEY)
        // token 失效（例如电脑重启过）时，用本地记住的昵称静默重新进入
        if (app.nickname && !app.rejoining) {
          app.rejoining = true
          join({ nickname: app.nickname, silent: true }).finally(function () {
            app.rejoining = false
          })
        } else if (!app.nickname) {
          showJoin('请输入昵称进入点歌')
        }
      })
    } else if (app.nickname) {
      app.rejoining = true
      join({ nickname: app.nickname, silent: true }).finally(function () {
        app.rejoining = false
      })
    } else {
      showJoin('')
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
