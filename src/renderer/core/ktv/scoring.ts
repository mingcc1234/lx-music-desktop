/**
 * K歌简化娱乐评分（默认关闭）。
 * 不做专业音准判定：基于麦克风基频的稳定度（抖动越小越高）与演唱活跃度合成 0~100 分。
 * 结果仅作娱乐，界面上会明示「非专业评判」。
 */
interface PitchFrame {
  freq: number
  rms: number
}

const MAX_FRAMES = 8000

let frames: PitchFrame[] = []
let active = false

export const startScoring = () => {
  frames = []
  active = true
}

export const isScoringActive = () => active

export const pushPitchFrame = (freq: number, rms: number) => {
  if (!active) return
  if (frames.length >= MAX_FRAMES) return
  frames.push({ freq, rms })
}

export interface ScoreOutput {
  score: number
  pitchScore: number
  rhythmScore: number
  hitRate: number
}

export const finishScoring = (): ScoreOutput | null => {
  active = false
  const list = frames
  frames = []
  const total = list.length
  if (total < 20) return null
  let voiced = 0
  let jitterSum = 0
  let jitterCount = 0
  let prevFreq = 0
  for (const frame of list) {
    if (frame.freq > 0) {
      voiced++
      if (prevFreq > 0) {
        const semitones = Math.abs(12 * Math.log2(frame.freq / prevFreq))
        jitterSum += Math.min(semitones, 12)
        jitterCount++
      }
      prevFreq = frame.freq
    } else {
      prevFreq = 0
    }
  }
  if (voiced < 10) return { score: 0, pitchScore: 0, rhythmScore: 0, hitRate: 0 }
  const hitRate = voiced / total
  const jitter = jitterCount ? jitterSum / jitterCount : 12
  // 平均抖动 0 半音 -> 100 分，6 半音及以上 -> 0 分
  const pitchScore = Math.round(Math.max(0, Math.min(100, 100 * (1 - jitter / 6))))
  // 活跃度理想区间 0.3~0.75，越接近 0.55 越高
  const rhythmScore = Math.round(Math.max(0, Math.min(100, 100 * (1 - Math.abs(hitRate - 0.55) / 0.55))))
  const score = Math.round(pitchScore * 0.55 + rhythmScore * 0.45)
  return { score, pitchScore, rhythmScore, hitRate: Math.round(hitRate * 100) / 100 }
}
