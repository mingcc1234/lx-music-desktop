/**
 * K歌气氛音效（掌声/喝彩/嘘声）。
 * 素材为运行时程序化合成，无需外部音频文件，避免体积与授权问题（设计 §14 R19）。
 * 用独立的 HTMLAudioElement 播放，不经过 KTV 混音图，因此不受去人声/音量/EQ 影响。
 */
export type KtvEffectKind = 'applause' | 'cheer' | 'boo'

const SAMPLE_RATE = 22050

const clamp = (value: number) => value < -1 ? -1 : value > 1 ? 1 : value

// 一阶高通 + 一阶低通，用于把白噪声整形成近似掌声/人群的频段
const shapeNoise = (input: Float32Array, hpCoeff: number, lpCoeff: number) => {
  const out = new Float32Array(input.length)
  let prevX = 0
  let hp = 0
  let lp = 0
  for (let i = 0; i < input.length; i++) {
    const x = input[i]
    hp = hpCoeff * (hp + x - prevX)
    prevX = x
    lp += lpCoeff * (hp - lp)
    out[i] = lp
  }
  return out
}

const whiteNoise = (length: number) => {
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) out[i] = Math.random() * 2 - 1
  return out
}

// 归一化到 0.9 峰值，并加淡入淡出避免爆音
const finalize = (data: Float32Array) => {
  const n = data.length
  let peak = 0
  for (let i = 0; i < n; i++) {
    const abs = Math.abs(data[i])
    if (abs > peak) peak = abs
  }
  const gain = peak > 0 ? 0.9 / peak : 1
  const fadeIn = Math.floor(SAMPLE_RATE * 0.03)
  const fadeOut = Math.floor(SAMPLE_RATE * 0.25)
  for (let i = 0; i < n; i++) {
    let g = gain
    if (i < fadeIn) g *= i / fadeIn
    if (i > n - fadeOut) g *= (n - i) / fadeOut
    data[i] = clamp(data[i] * g)
  }
  return data
}

// 掌声：人群底噪 + 大量随机拍手脉冲
const synthApplause = () => {
  const duration = 1.5
  const n = Math.floor(SAMPLE_RATE * duration)
  const base = shapeNoise(whiteNoise(n), 0.9, 0.45)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = base[i] * 0.12
  const claps = 260
  for (let c = 0; c < claps; c++) {
    const start = Math.floor(Math.random() * n * 0.92)
    const len = Math.floor(SAMPLE_RATE * (0.02 + Math.random() * 0.04))
    const amp = 0.2 + Math.random() * 0.5
    const decay = 0.012 + Math.random() * 0.03
    for (let k = 0; k < len && start + k < n; k++) {
      const env = Math.exp(-k / (SAMPLE_RATE * decay))
      out[start + k] += (Math.random() * 2 - 1) * amp * env
    }
  }
  return finalize(out)
}

// 喝彩：上扬的共振峰簇 + 人群噪声，模拟 "Yeah~"
const synthCheer = () => {
  const duration = 1.8
  const n = Math.floor(SAMPLE_RATE * duration)
  const crowd = shapeNoise(whiteNoise(n), 0.7, 0.35)
  const out = new Float32Array(n)
  const partials = [500, 750, 1050, 1500]
  const weights = [0.4, 0.3, 0.2, 0.1]
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE
    const pitch = 1 + 0.25 * Math.sin(Math.PI * Math.min(1, t / duration))
    let tone = 0
    for (let p = 0; p < partials.length; p++) {
      tone += Math.sin(2 * Math.PI * partials[p] * pitch * t) * weights[p]
    }
    const vib = 1 + 0.12 * Math.sin(2 * Math.PI * 6 * t)
    out[i] = (tone * 0.25 + crowd[i] * 0.9) * vib
  }
  return finalize(out)
}

// 嘘声：下沉的低频簇 + 噪声
const synthBoo = () => {
  const duration = 1.4
  const n = Math.floor(SAMPLE_RATE * duration)
  const crowd = shapeNoise(whiteNoise(n), 0.5, 0.2)
  const out = new Float32Array(n)
  const partials = [180, 270, 360]
  const weights = [0.5, 0.3, 0.2]
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE
    const pitch = 1 - 0.15 * (t / duration)
    let tone = 0
    for (let p = 0; p < partials.length; p++) {
      tone += Math.sin(2 * Math.PI * partials[p] * pitch * t) * weights[p]
    }
    const vib = 1 + 0.08 * Math.sin(2 * Math.PI * 5 * t)
    out[i] = (tone * 0.4 + crowd[i] * 0.5) * vib
  }
  return finalize(out)
}

const encodeWav = (samples: Float32Array, sampleRate: number) => {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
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
  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const s = clamp(samples[i])
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

const urlCache = new Map<KtvEffectKind, string>()
const getEffectUrl = (kind: KtvEffectKind) => {
  const cached = urlCache.get(kind)
  if (cached) return cached
  const samples = kind == 'applause' ? synthApplause() : (kind == 'cheer' ? synthCheer() : synthBoo())
  const url = URL.createObjectURL(encodeWav(samples, SAMPLE_RATE))
  urlCache.set(kind, url)
  return url
}

// 独立 Audio 播放，与 KTV 混音图完全无关
export const playKtvEffect = (kind: KtvEffectKind) => {
  try {
    if (kind != 'applause' && kind != 'cheer' && kind != 'boo') return
    const audio = new window.Audio()
    audio.src = getEffectUrl(kind)
    audio.volume = 1
    audio.addEventListener('ended', () => {
      audio.src = ''
    })
    void audio.play().catch(() => {})
  } catch (err) {
    console.error('Play KTV effect failed:', err)
  }
}
