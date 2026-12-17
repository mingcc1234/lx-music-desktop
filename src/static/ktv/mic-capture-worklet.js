// 手机麦克风采集 Worklet：把输入 PCM 切成 20ms 一帧（Int16）并计算 RMS，通过 port 发回主线程
class KtvMicCaptureProcessor extends globalThis.AudioWorkletProcessor {
  constructor(options) {
    super()
    const opts = (options && options.processorOptions) || {}
    this.frameSize = Math.max(128, Math.round(Number(opts.frameSize) || 960))
    this.buffer = new Int16Array(this.frameSize)
    this.filled = 0
    this.sumSquares = 0
  }

  process(inputs, outputs) {
    const input = inputs[0]
    const channel = input && input[0]
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        let sample = channel[i]
        if (sample > 1) sample = 1
        else if (sample < -1) sample = -1
        this.sumSquares += sample * sample
        this.buffer[this.filled++] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767)
        if (this.filled >= this.frameSize) {
          const frame = this.buffer.buffer
          const rms = Math.sqrt(this.sumSquares / this.filled)
          this.filled = 0
          this.sumSquares = 0
          this.buffer = new Int16Array(this.frameSize)
          this.port.postMessage({ type: 'frame', buffer: frame, rms }, [frame])
        }
      }
    }
    // 输出静音：仅用于让音频图持续拉取本节点，避免手机本地播放自己的声音
    const output = outputs[0]
    if (output) {
      for (let c = 0; c < output.length; c++) output[c].fill(0)
    }
    return true
  }
}

globalThis.registerProcessor('ktv-mic-capture', KtvMicCaptureProcessor)
