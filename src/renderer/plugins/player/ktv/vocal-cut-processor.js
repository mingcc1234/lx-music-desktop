/**
 * K歌实时去人声（L1 中置消除）AudioWorklet
 *
 * 算法：mid=(L+R)/2，side=(L-R)/2；输出 L'=mid*(1-cut)+side，R'=mid*(1-cut)-side。
 * 其中 side 先做 120Hz 高通 + 12kHz 低通带限，减少低频损失与高频刺耳。
 *
 * 参数：
 *   cut    0~1，中置（人声主区）衰减量，默认 0.9
 *   bypass 0 或 1，旁路时原样输出（关闭 KTV 或原唱态，保证音质）
 *
 * 注意：仅对立体声有效；单声道输入退化为原样透传。
 */
const TWO_PI = Math.PI * 2
// 单极点滤波器系数（sampleRate 由 AudioWorkletGlobalScope 提供）
const HP120_A = 1 - Math.exp(-TWO_PI * 120 / globalThis.sampleRate)
const LP12000_A = 1 - Math.exp(-TWO_PI * 12000 / globalThis.sampleRate)

class VocalCutProcessor extends globalThis.AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'cut', defaultValue: 0.9, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'bypass', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ]
  }

  constructor() {
    super()
    // side 带限滤波状态（单极点）：lp120 用于高通，lp12000 用于低通
    this.lp120 = 0
    this.lp12000 = 0
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0]
    const output = outputs[0]
    if (!input || input.length === 0 || !output || output.length === 0) return true

    const bypass = parameters.bypass[0]
    const cutParam = parameters.cut

    // 非立体声或旁路：原样透传
    if (input.length < 2 || output.length < 2 || bypass > 0.5) {
      for (let c = 0; c < output.length; c++) {
        const inCh = input[c] || input[0]
        output[c].set(inCh)
      }
      return true
    }

    const left = input[0]
    const right = input[1]
    const outL = output[0]
    const outR = output[1]
    const len = left.length
    const midScale = 1 - cutParam[0]

    for (let i = 0; i < len; i++) {
      const l = left[i]
      const r = right[i]
      const mid = (l + r) * 0.5
      let side = (l - r) * 0.5
      // 120Hz 高通
      this.lp120 += HP120_A * (side - this.lp120)
      side -= this.lp120
      // 12kHz 低通
      this.lp12000 += LP12000_A * (side - this.lp12000)
      side = this.lp12000

      const midOut = mid * midScale
      outL[i] = midOut + side
      outR[i] = midOut - side
    }
    return true
  }
}

globalThis.registerProcessor('vocal-cut-processor', VocalCutProcessor)
