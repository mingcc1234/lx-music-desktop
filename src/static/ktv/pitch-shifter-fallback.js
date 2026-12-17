/* K歌升降调降级实现：非安全上下文（局域网 HTTP）下 AudioWorklet 不可用，
 * 使用 ScriptProcessorNode + 相位声码器实现实时变调。
 */
(function (global) {
  'use strict'

  function FFT(size) {
    this.n = size
    this.half = size >> 1
    this.cos = new Float32Array(size >> 1)
    this.sin = new Float32Array(size >> 1)
    for (var i = 0; i < (size >> 1); i++) {
      var angle = -2 * Math.PI * i / size
      this.cos[i] = Math.cos(angle)
      this.sin[i] = Math.sin(angle)
    }
    this.rev = new Uint32Array(size)
    var bits = Math.round(Math.log(size) / Math.LN2)
    for (var j = 0; j < size; j++) {
      var r = 0
      for (var k = 0; k < bits; k++) r = (r << 1) | ((j >>> k) & 1)
      this.rev[j] = r
    }
  }

  FFT.prototype.transform = function (re, im, inverse) {
    var n = this.n
    var i, j
    for (i = 0; i < n; i++) {
      j = this.rev[i]
      if (j > i) {
        var tr = re[i]; re[i] = re[j]; re[j] = tr
        var ti = im[i]; im[i] = im[j]; im[j] = ti
      }
    }
    for (var size = 2; size <= n; size <<= 1) {
      var half = size >> 1
      var step = n / size
      for (var start = 0; start < n; start += size) {
        for (var k = 0; k < half; k++) {
          var idx = k * step
          var c = this.cos[idx]
          var s = inverse ? -this.sin[idx] : this.sin[idx]
          var a = start + k
          var b = a + half
          var xr = re[b] * c - im[b] * s
          var xi = re[b] * s + im[b] * c
          re[b] = re[a] - xr
          im[b] = im[a] - xi
          re[a] += xr
          im[a] += xi
        }
      }
    }
    if (inverse) {
      var inv = 1 / n
      for (var m = 0; m < n; m++) {
        re[m] *= inv
        im[m] *= inv
      }
    }
  }

  function PitchShiftProcessor(sampleRate, channels) {
    channels = channels || 2
    this.sampleRate = sampleRate
    this.blockSize = 2048
    this.hopSize = 256
    this.overlaps = this.blockSize / this.hopSize
    this.pitchFactor = 1
    this.timeCursor = 0
    this.fft = new FFT(this.blockSize)
    this.window = new Float32Array(this.blockSize)
    for (var i = 0; i < this.blockSize; i++) {
      this.window[i] = 0.8 * (1 - Math.cos(2 * Math.PI * i / this.blockSize))
    }
    this.channels = []
    for (var c = 0; c < channels; c++) {
      this.channels.push({
        inBuf: new Float32Array(this.blockSize),
        outRing: new Float32Array(this.blockSize),
        re: new Float32Array(this.blockSize),
        im: new Float32Array(this.blockSize),
        shiftedRe: new Float32Array(this.blockSize),
        shiftedIm: new Float32Array(this.blockSize),
        mag: new Float32Array(this.blockSize / 2 + 1),
        peakIdx: new Int32Array(this.blockSize / 2 + 1),
      })
    }
  }

  PitchShiftProcessor.prototype.setPitchFactor = function (factor) {
    if (!isFinite(factor) || factor <= 0) factor = 1
    this.pitchFactor = Math.max(0.25, Math.min(4, factor))
  }

  PitchShiftProcessor.prototype.processHop = function (ch, input, inOffset, output, outOffset) {
    var N = this.blockSize
    var H = this.hopSize
    var half = N >> 1
    var st = this.channels[ch]
    var win = this.window
    var inBuf = st.inBuf
    var re = st.re
    var im = st.im
    var i

    inBuf.copyWithin(0, H)
    for (i = 0; i < H; i++) inBuf[N - H + i] = input[inOffset + i]

    for (i = 0; i < N; i++) {
      re[i] = inBuf[i] * win[i]
      im[i] = 0
    }
    this.fft.transform(re, im, false)

    var mag = st.mag
    for (i = 0; i < half + 1; i++) {
      var rv = re[i]
      var iv = im[i]
      mag[i] = rv * rv + iv * iv
    }

    // 查找频谱峰值
    var peakIdx = st.peakIdx
    var peaks = 0
    var pi = 2
    var end = half - 1
    while (pi < end) {
      var mv = mag[pi]
      if (mag[pi - 1] >= mv || mag[pi - 2] >= mv) {
        pi++
        continue
      }
      if (mag[pi + 1] >= mv || mag[pi + 2] >= mv) {
        pi++
        continue
      }
      peakIdx[peaks++] = pi
      pi += 2
    }

    var sre = st.shiftedRe
    var sim = st.shiftedIm
    sre.fill(0)
    sim.fill(0)
    var factor = this.pitchFactor
    var time = this.timeCursor
    for (var p = 0; p < peaks; p++) {
      var peakIndex = peakIdx[p]
      var peakShifted = Math.round(peakIndex * factor)
      if (peakShifted > half) break
      var startIndex = 0
      var endIndex = N
      if (p > 0) startIndex = peakIndex - Math.floor((peakIndex - peakIdx[p - 1]) / 2)
      if (p < peaks - 1) endIndex = peakIndex + Math.ceil((peakIdx[p + 1] - peakIndex) / 2)
      var startOffset = startIndex - peakIndex
      var endOffset = endIndex - peakIndex
      for (var off = startOffset; off < endOffset; off++) {
        var bin = peakIndex + off
        var binShifted = peakShifted + off
        if (bin < 0 || bin > half) continue
        if (binShifted < 0) continue
        if (binShifted > half) break
        var omegaDelta = 2 * Math.PI * (binShifted - bin) / N
        var phaseShiftReal = Math.cos(omegaDelta * time)
        var phaseShiftImag = Math.sin(omegaDelta * time)
        var vr = re[bin]
        var vi = im[bin]
        sre[binShifted] += vr * phaseShiftReal - vi * phaseShiftImag
        sim[binShifted] += vr * phaseShiftImag + vi * phaseShiftReal
      }
    }

    // 补全共轭频谱，保证 IFFT 输出为实数
    for (var k = 1; k < half; k++) {
      sre[N - k] = sre[k]
      sim[N - k] = -sim[k]
    }

    this.fft.transform(sre, sim, true)

    var outRing = st.outRing
    var scale = 1 / this.overlaps
    for (i = 0; i < N; i++) {
      outRing[i] += sre[i] * win[i] * scale
    }
    for (i = 0; i < H; i++) {
      output[outOffset + i] = outRing[i]
    }
    outRing.copyWithin(0, H)
    outRing.fill(0, N - H)
  }

  PitchShiftProcessor.prototype.processBlock = function (inputBuffer, outputBuffer) {
    var B = outputBuffer.length
    var H = this.hopSize
    var inChannels = inputBuffer.numberOfChannels
    var outChannels = outputBuffer.numberOfChannels
    var chCount = this.channels.length
    var offset = 0
    while (offset + H <= B) {
      for (var c = 0; c < outChannels && c < chCount; c++) {
        var inData = inputBuffer.getChannelData(Math.min(c, inChannels - 1))
        var outData = outputBuffer.getChannelData(c)
        this.processHop(c, inData, offset, outData, offset)
      }
      this.timeCursor += H
      offset += H
    }
    // 非整 hop 的尾部直通（ScriptProcessor 一般能整除）
    for (var oc = 0; oc < outChannels; oc++) {
      var oData = outputBuffer.getChannelData(oc)
      var iData = inputBuffer.getChannelData(Math.min(oc, inChannels - 1))
      for (var k = offset; k < B; k++) oData[k] = iData[k]
    }
  }

  global.LxPitchShiftProcessor = PitchShiftProcessor
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { PitchShiftProcessor: PitchShiftProcessor }
  }
})(typeof globalThis !== 'undefined' ? globalThis : window)
