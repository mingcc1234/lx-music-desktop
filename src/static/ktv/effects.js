/* K歌气氛音效（掌声 / 喝彩 / 嘘声）：运行时程序化合成，供大屏浏览器发声模式本地播放 */
(function (global) {
  'use strict'

  var SAMPLE_RATE = 22050

  function clamp(value) {
    return value < -1 ? -1 : value > 1 ? 1 : value
  }

  function shapeNoise(input, hpCoeff, lpCoeff) {
    var out = new Float32Array(input.length)
    var prevX = 0
    var hp = 0
    var lp = 0
    for (var i = 0; i < input.length; i++) {
      var x = input[i]
      hp = hpCoeff * (hp + x - prevX)
      prevX = x
      lp += lpCoeff * (hp - lp)
      out[i] = lp
    }
    return out
  }

  function whiteNoise(length) {
    var out = new Float32Array(length)
    for (var i = 0; i < length; i++) out[i] = Math.random() * 2 - 1
    return out
  }

  function finalize(data) {
    var n = data.length
    var peak = 0
    for (var i = 0; i < n; i++) {
      var abs = Math.abs(data[i])
      if (abs > peak) peak = abs
    }
    var gain = peak > 0 ? 0.9 / peak : 1
    var fadeIn = Math.floor(SAMPLE_RATE * 0.03)
    var fadeOut = Math.floor(SAMPLE_RATE * 0.25)
    for (var j = 0; j < n; j++) {
      var g = gain
      if (j < fadeIn) g *= j / fadeIn
      if (j > n - fadeOut) g *= (n - j) / fadeOut
      data[j] = clamp(data[j] * g)
    }
    return data
  }

  function synthApplause() {
    var duration = 1.5
    var n = Math.floor(SAMPLE_RATE * duration)
    var base = shapeNoise(whiteNoise(n), 0.9, 0.45)
    var out = new Float32Array(n)
    for (var i = 0; i < n; i++) out[i] = base[i] * 0.12
    var claps = 260
    for (var c = 0; c < claps; c++) {
      var start = Math.floor(Math.random() * n * 0.92)
      var len = Math.floor(SAMPLE_RATE * (0.02 + Math.random() * 0.04))
      var amp = 0.2 + Math.random() * 0.5
      var decay = 0.012 + Math.random() * 0.03
      for (var k = 0; k < len && start + k < n; k++) {
        var env = Math.exp(-k / (SAMPLE_RATE * decay))
        out[start + k] += (Math.random() * 2 - 1) * amp * env
      }
    }
    return finalize(out)
  }

  function synthCheer() {
    var duration = 1.8
    var n = Math.floor(SAMPLE_RATE * duration)
    var crowd = shapeNoise(whiteNoise(n), 0.7, 0.35)
    var out = new Float32Array(n)
    var partials = [500, 750, 1050, 1500]
    var weights = [0.4, 0.3, 0.2, 0.1]
    for (var i = 0; i < n; i++) {
      var t = i / SAMPLE_RATE
      var pitch = 1 + 0.25 * Math.sin(Math.PI * Math.min(1, t / duration))
      var tone = 0
      for (var p = 0; p < partials.length; p++) {
        tone += Math.sin(2 * Math.PI * partials[p] * pitch * t) * weights[p]
      }
      var vib = 1 + 0.12 * Math.sin(2 * Math.PI * 6 * t)
      out[i] = (tone * 0.25 + crowd[i] * 0.9) * vib
    }
    return finalize(out)
  }

  function synthBoo() {
    var duration = 1.4
    var n = Math.floor(SAMPLE_RATE * duration)
    var crowd = shapeNoise(whiteNoise(n), 0.5, 0.2)
    var out = new Float32Array(n)
    var partials = [180, 270, 360]
    var weights = [0.5, 0.3, 0.2]
    for (var i = 0; i < n; i++) {
      var t = i / SAMPLE_RATE
      var pitch = 1 - 0.15 * (t / duration)
      var tone = 0
      for (var p = 0; p < partials.length; p++) {
        tone += Math.sin(2 * Math.PI * partials[p] * pitch * t) * weights[p]
      }
      var vib = 1 + 0.08 * Math.sin(2 * Math.PI * 5 * t)
      out[i] = (tone * 0.4 + crowd[i] * 0.5) * vib
    }
    return finalize(out)
  }

  function encodeWav(samples, sampleRate) {
    var buffer = new ArrayBuffer(44 + samples.length * 2)
    var view = new DataView(buffer)
    var writeString = function (offset, text) {
      for (var i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
    }
    writeString(0, 'RIFF')
    view.setUint32(4, 36 + samples.length * 2, true)
    writeString(8, 'WAVE')
    writeString(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, sampleRate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    writeString(36, 'data')
    view.setUint32(40, samples.length * 2, true)
    var offset = 44
    for (var i = 0; i < samples.length; i++) {
      var s = clamp(samples[i])
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
      offset += 2
    }
    return new Blob([buffer], { type: 'audio/wav' })
  }

  var urlCache = {}
  function getEffectUrl(kind) {
    if (urlCache[kind]) return urlCache[kind]
    var samples = kind === 'applause' ? synthApplause() : (kind === 'cheer' ? synthCheer() : synthBoo())
    var url = URL.createObjectURL(encodeWav(samples, SAMPLE_RATE))
    urlCache[kind] = url
    return url
  }

  function play(kind) {
    try {
      if (kind !== 'applause' && kind !== 'cheer' && kind !== 'boo') return
      var audio = new Audio()
      audio.src = getEffectUrl(kind)
      audio.volume = 1
      audio.addEventListener('ended', function () {
        audio.src = ''
      })
      var promise = audio.play()
      if (promise && promise.catch) promise.catch(function () {})
    } catch (e) {}
  }

  global.LxKtvEffects = { play: play }
})(typeof globalThis !== 'undefined' ? globalThis : window)
