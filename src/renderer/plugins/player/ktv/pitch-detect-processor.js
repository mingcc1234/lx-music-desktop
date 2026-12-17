// K歌音准检测 Worklet：自相关法估计基频，约 20Hz 上报（供大屏音准条 + 简化娱乐评分使用）
const BUFFER_SIZE = 1024
const MIN_FREQ = 80
const MAX_FREQ = 1000
const RMS_THRESHOLD = 0.008
const CORR_THRESHOLD = 0.3

class PitchDetectProcessor extends globalThis.AudioWorkletProcessor {
  constructor() {
    super()
    this.bufferSize = BUFFER_SIZE
    this.buffer = new Float32Array(BUFFER_SIZE)
    this.writeIndex = 0
    this.sampleCount = 0
    this.lastReport = 0
    this.reportInterval = Math.max(1, Math.floor(globalThis.sampleRate / 20))
    this.minLag = Math.max(2, Math.floor(globalThis.sampleRate / MAX_FREQ))
    this.maxLag = Math.min(BUFFER_SIZE - 1, Math.floor(globalThis.sampleRate / MIN_FREQ))
  }

  // 环形缓冲：第 i 个样本（0 为最旧）的绝对位置
  sampleAt(i) {
    return this.buffer[(this.writeIndex + i) % this.bufferSize]
  }

  analyze() {
    const n = this.bufferSize
    let sum = 0
    for (let i = 0; i < n; i++) {
      const v = this.sampleAt(i)
      sum += v * v
    }
    const rms = Math.sqrt(sum / n)
    if (rms < RMS_THRESHOLD) return { freq: 0, rms }
    let bestLag = -1
    let bestCorr = 0
    for (let lag = this.minLag; lag <= this.maxLag; lag++) {
      let corr = 0
      const limit = n - lag
      for (let i = 0; i < limit; i++) corr += this.sampleAt(i) * this.sampleAt(i + lag)
      corr /= limit
      if (corr > bestCorr) {
        bestCorr = corr
        bestLag = lag
      }
    }
    if (bestLag <= 0 || bestCorr < rms * rms * CORR_THRESHOLD) return { freq: 0, rms }
    return { freq: globalThis.sampleRate / bestLag, rms }
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || !input[0]) return true
    const channel = input[0]
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.writeIndex] = channel[i]
      this.writeIndex = (this.writeIndex + 1) % this.bufferSize
      this.sampleCount++
    }
    if (this.sampleCount - this.lastReport >= this.reportInterval) {
      this.lastReport = this.sampleCount
      const { freq, rms } = this.analyze()
      this.port.postMessage({ type: 'pitch', freq, rms })
    }
    return true
  }
}

globalThis.registerProcessor('pitch-detect-processor', PitchDetectProcessor)
