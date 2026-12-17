// 手机麦克风播放 Worklet：接收手机发来的 16bit PCM 帧，经环形缓冲与线性重采样后输出到麦克风链
// 低延迟策略：预缓冲约 25ms，积压超过 80ms 时丢弃旧样本，整体延迟控制在几十毫秒级
const TARGET_BUFFER_SECONDS = 0.025
const MAX_BUFFER_SECONDS = 0.08

class PhoneMicProcessor extends globalThis.AudioWorkletProcessor {
  constructor() {
    super()
    this.inputRate = 0
    this.ring = null
    this.capacity = 0
    this.writeCount = 0
    this.readPos = 0
    this.started = false
    this.port.onmessage = (event) => {
      const data = event.data
      if (!data) return
      if (data.type === 'audio') this.append(data.sampleRate, data.samples)
      else if (data.type === 'reset') this.reset()
    }
  }

  reset() {
    this.inputRate = 0
    this.ring = null
    this.capacity = 0
    this.writeCount = 0
    this.readPos = 0
    this.started = false
  }

  append(sampleRate, samples) {
    const rate = Number(sampleRate)
    if (!Number.isFinite(rate) || rate < 8000 || rate > 96000) return
    if (!(samples instanceof ArrayBuffer)) return
    const input = new Int16Array(samples)
    if (!input.length) return
    if (!this.ring || this.inputRate !== rate) {
      this.inputRate = rate
      this.capacity = Math.max(4096, Math.ceil(rate * 1.5))
      this.ring = new Float32Array(this.capacity)
      this.writeCount = 0
      this.readPos = 0
      this.started = false
    }
    const ring = this.ring
    const cap = this.capacity
    for (let i = 0; i < input.length; i++) {
      ring[this.writeCount % cap] = input[i] / 32768
      this.writeCount++
    }
    const target = rate * TARGET_BUFFER_SECONDS
    const maxBuffered = rate * MAX_BUFFER_SECONDS
    if (this.started && this.writeCount - this.readPos > maxBuffered) {
      // 网络抖动或主线程卡顿导致积压过多时丢弃旧样本，把延迟约束在上限内
      this.readPos = this.writeCount - target
    }
  }

  process(inputs, outputs) {
    const output = outputs[0]
    if (output) {
      for (let c = 0; c < output.length; c++) output[c].fill(0)
    }
    if (!this.ring || !output || !output[0]) return true
    const rate = this.inputRate
    const target = rate * TARGET_BUFFER_SECONDS
    if (!this.started) {
      if (this.writeCount - this.readPos < target) return true
      this.started = true
    }
    const maxBuffered = rate * MAX_BUFFER_SECONDS
    if (this.writeCount - this.readPos > maxBuffered) {
      this.readPos = this.writeCount - target
    }
    const step = rate / globalThis.sampleRate
    const frames = output[0].length
    const channels = output.length
    const ring = this.ring
    const cap = this.capacity
    for (let i = 0; i < frames; i++) {
      if (this.writeCount - this.readPos < 2) {
        // 欠载：停止输出并回到预缓冲状态，等重新攒够目标缓冲再播放，避免重复旧样本
        this.readPos = this.writeCount
        this.started = false
        break
      }
      const pos = this.readPos
      const i0 = Math.floor(pos)
      const frac = pos - i0
      const a = ring[i0 % cap]
      const b = ring[(i0 + 1) % cap]
      const value = frac > 0 ? a + (b - a) * frac : a
      for (let c = 0; c < channels; c++) output[c][i] = value
      this.readPos += step
    }
    return true
  }
}

globalThis.registerProcessor('phone-mic-processor', PhoneMicProcessor)
