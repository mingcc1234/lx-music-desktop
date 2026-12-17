interface HTMLAudioElementChrome extends HTMLAudioElement {
  setSinkId: (id: string) => Promise<void>
}
let audio: HTMLAudioElementChrome | null = null
let audioContext: AudioContext
// 当前输出设备 id（K歌/音效启用 WebAudio 时需同步设置到 AudioContext）
let outputDeviceId = 'default'
let mediaSource: MediaElementAudioSourceNode
let analyser: AnalyserNode
// https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext
// https://benzleung.gitbooks.io/web-audio-api-mini-guide/content/chapter5-1.html
export const freqs = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const
type Freqs = (typeof freqs)[number]
let biquads: Map<`hz${Freqs}`, BiquadFilterNode>
export const freqsPreset = [
  { name: 'pop', hz31: 6, hz62: 5, hz125: -3, hz250: -2, hz500: 5, hz1000: 4, hz2000: -4, hz4000: -3, hz8000: 6, hz16000: 4 },
  { name: 'dance', hz31: 4, hz62: 3, hz125: -4, hz250: -6, hz500: 0, hz1000: 0, hz2000: 3, hz4000: 4, hz8000: 4, hz16000: 5 },
  { name: 'rock', hz31: 7, hz62: 6, hz125: 2, hz250: 1, hz500: -3, hz1000: -4, hz2000: 2, hz4000: 1, hz8000: 4, hz16000: 5 },
  { name: 'classical', hz31: 6, hz62: 7, hz125: 1, hz250: 2, hz500: -1, hz1000: 1, hz2000: -4, hz4000: -6, hz8000: -7, hz16000: -8 },
  { name: 'vocal', hz31: -5, hz62: -6, hz125: -4, hz250: -3, hz500: 3, hz1000: 4, hz2000: 5, hz4000: 4, hz8000: -3, hz16000: -3 },
  { name: 'slow', hz31: 5, hz62: 4, hz125: 2, hz250: 0, hz500: -2, hz1000: 0, hz2000: 3, hz4000: 6, hz8000: 7, hz16000: 8 },
  { name: 'electronic', hz31: 6, hz62: 5, hz125: 0, hz250: -5, hz500: -4, hz1000: 0, hz2000: 6, hz4000: 8, hz8000: 8, hz16000: 7 },
  { name: 'subwoofer', hz31: 8, hz62: 7, hz125: 5, hz250: 4, hz500: 0, hz1000: 0, hz2000: 0, hz4000: 0, hz8000: 0, hz16000: 0 },
  { name: 'soft', hz31: -5, hz62: -5, hz125: -4, hz250: -4, hz500: 3, hz1000: 2, hz2000: 4, hz4000: 4, hz8000: 0, hz16000: 0 },
] as const
export const convolutions = [
  { name: 'telephone', mainGain: 0.0, sendGain: 3.0, source: 'filter-telephone.wav' }, // 电话
  { name: 's2_r4_bd', mainGain: 1.8, sendGain: 0.9, source: 's2_r4_bd.wav' }, // 教堂
  { name: 'bright_hall', mainGain: 0.8, sendGain: 2.4, source: 'bright-hall.wav' },
  { name: 'cinema_diningroom', mainGain: 0.6, sendGain: 2.3, source: 'cinema-diningroom.wav' },
  { name: 'dining_living_true_stereo', mainGain: 0.6, sendGain: 1.8, source: 'dining-living-true-stereo.wav' },
  { name: 'living_bedroom_leveled', mainGain: 0.6, sendGain: 2.1, source: 'living-bedroom-leveled.wav' },
  { name: 'spreader50_65ms', mainGain: 1, sendGain: 2.5, source: 'spreader50-65ms.wav' },
  // { name: 'spreader25_125ms', mainGain: 1, sendGain: 2.5, source: 'spreader25-125ms.wav' },
  // { name: 'backslap', mainGain: 1.8, sendGain: 0.8, source: 'backslap1.wav' },
  { name: 's3_r1_bd', mainGain: 1.8, sendGain: 0.8, source: 's3_r1_bd.wav' },
  { name: 'matrix_1', mainGain: 1.5, sendGain: 0.9, source: 'matrix-reverb1.wav' },
  { name: 'matrix_2', mainGain: 1.3, sendGain: 1, source: 'matrix-reverb2.wav' },
  { name: 'cardiod_35_10_spread', mainGain: 1.8, sendGain: 0.6, source: 'cardiod-35-10-spread.wav' },
  { name: 'tim_omni_35_10_magnetic', mainGain: 1, sendGain: 0.2, source: 'tim-omni-35-10-magnetic.wav' },
  // { name: 'spatialized', mainGain: 1.8, sendGain: 0.8, source: 'spatialized8.wav' },
  // { name: 'zing_long_stereo', mainGain: 0.8, sendGain: 1.8, source: 'zing-long-stereo.wav' },
  { name: 'feedback_spring', mainGain: 1.8, sendGain: 0.8, source: 'feedback-spring.wav' },
  // { name: 'tim_omni_rear_blend', mainGain: 1.8, sendGain: 0.8, source: 'tim-omni-rear-blend.wav' },
] as const
// 半音
// export const semitones = [-1.5, -1, -0.5, 0.5, 1, 1.5, 2, 2.5, 3, 3.5] as const

let convolver: ConvolverNode
let convolverSourceGainNode: GainNode
let convolverOutputGainNode: GainNode
let convolverDynamicsCompressor: DynamicsCompressorNode
let gainNode: GainNode
let panner: PannerNode
let pitchShifterNode: AudioWorkletNode
let pitchShifterNodePitchFactor: AudioParam
let pitchShifterNodeLoadStatus: 'none' | 'loading' | 'unconnect' | 'connected' = 'none'
let pitchShifterNodeTempValue = 1
let defaultChannelCount = 2
export const soundR = 0.5

// K歌去人声：originalGain 走原曲，cutGain 走 M/S 中置消除后的伴唱
export type KtvVocalMode = 'original' | 'cut' | 'guide'
let originalGain: GainNode
let cutGain: GainNode
let vocalCutNode: AudioWorkletNode | null = null
let vocalCutCutParam: AudioParam | null = null
let vocalCutBypassParam: AudioParam | null = null
let vocalCutLoadStatus: 'none' | 'loading' | 'connected' = 'none'
let ktvVocalMode: KtvVocalMode = 'original'
let ktvGuideLevel = 0.3
const VOCAL_FADE = 0.12

// K歌伴奏音量（独立于全局 player.volume）与麦克风混音
let ktvMusicGain: GainNode
let ktvMicMix: GainNode
// 麦克风输入链：getUserMedia -> micHPF -> micGain -> 混入点 B
let micStream: MediaStream | null = null
let micSourceNode: MediaStreamAudioSourceNode | null = null
let micHPFNode: BiquadFilterNode | null = null
let micGainNode: GainNode | null = null
let micDeviceId = ''
let micVolume = 1
let micMuted = false
const MIC_FADE = 0.08

// K歌混响/EQ 预设（仅作用于麦克风支路，不影响伴奏）
export type KtvReverbPreset = 'off' | 'bright' | 'warm' | 'hall'
interface KtvReverbConfig { file: string, send: number, tone: number }
const KTV_REVERB: Record<Exclude<KtvReverbPreset, 'off'>, KtvReverbConfig> = {
  // 明亮：短混响 + 提亮高频，适合欢快歌曲
  bright: { file: 'spreader50-65ms.wav', send: 0.5, tone: 4 },
  // 温暖：中长混响 + 略压高频，人声更柔和
  warm: { file: 'living-bedroom-leveled.wav', send: 0.6, tone: -3 },
  // 空旷：大厅长混响，适合抒情歌曲
  hall: { file: 'bright-hall.wav', send: 0.75, tone: -1 },
}
let micToneNode: BiquadFilterNode | null = null
let micReverbSendNode: GainNode | null = null
let micConvolverNode: ConvolverNode | null = null
let micReverbReturnNode: GainNode | null = null
let micConvolverFilePath = ''
let ktvReverbPreset: KtvReverbPreset = 'off'


export const createAudio = () => {
  if (audio) return
  audio = new window.Audio() as HTMLAudioElementChrome
  audio.controls = false
  audio.autoplay = true
  audio.preload = 'auto'
  audio.crossOrigin = 'anonymous'

  // https://developer.chrome.com/blog/autoplay
  audio.addEventListener('playing', () => {
    if (audioContext?.state == 'suspended') {
      void audioContext.resume().catch((err) => {
        console.error('Resume audio context failed:', err)
        throw err
      })
    }
  })
}

const initAnalyser = () => {
  analyser = audioContext.createAnalyser()
  analyser.fftSize = 256
}

const initBiquadFilter = () => {
  biquads = new Map()
  let i

  for (const item of freqs) {
    const filter = audioContext.createBiquadFilter()
    biquads.set(`hz${item}`, filter)
    filter.type = 'peaking'
    filter.frequency.value = item
    filter.Q.value = 1.4
    filter.gain.value = 0
  }

  for (i = 1; i < freqs.length; i++) {
    (biquads.get(`hz${freqs[i - 1]}`)!).connect(biquads.get(`hz${freqs[i]}`)!)
  }
}

const initConvolver = () => {
  convolverSourceGainNode = audioContext.createGain()
  convolverOutputGainNode = audioContext.createGain()
  convolverDynamicsCompressor = audioContext.createDynamicsCompressor()
  convolver = audioContext.createConvolver()
  convolver.connect(convolverOutputGainNode)
  convolverSourceGainNode.connect(convolverDynamicsCompressor)
  convolverOutputGainNode.connect(convolverDynamicsCompressor)
}

const initPanner = () => {
  panner = audioContext.createPanner()
}

const initGain = () => {
  gainNode = audioContext.createGain()
}

// K歌混音段：原曲与去人声伴唱两路，默认只放原曲
const initVocalMix = () => {
  originalGain = audioContext.createGain()
  cutGain = audioContext.createGain()
  originalGain.gain.value = 1
  cutGain.gain.value = 0
  // 原曲/伴唱两路汇入后统一受伴奏音量控制
  ktvMusicGain = audioContext.createGain()
  ktvMusicGain.gain.value = 1
  originalGain.connect(ktvMusicGain)
  cutGain.connect(ktvMusicGain)
  // 麦克风混入点 B：在 pitchShifter（及 biquad 链）之后、convolver 之前
  ktvMicMix = audioContext.createGain()
  ktvMicMix.gain.value = 1
  ktvMicMix.connect(convolver)
  ktvMicMix.connect(convolverSourceGainNode)
}

const initAdvancedAudioFeatures = () => {
  if (audioContext) return
  if (!audio) throw new Error('audio not defined')
  audioContext = new window.AudioContext({ latencyHint: 'playback' })
  defaultChannelCount = audioContext.destination.channelCount

  initAnalyser()
  initBiquadFilter()
  initConvolver()
  initPanner()
  initGain()
  initVocalMix()
  // source -> analyser -> [originalGain] / [vocalCut -> cutGain] -> ktvMusicGain -> biquadFilter -> pitchShifter -> [ktvMicMix(+mic)] -> [(convolver & convolverSource)->convolverDynamicsCompressor] -> panner -> gain
  mediaSource = audioContext.createMediaElementSource(audio)
  mediaSource.connect(analyser)
  analyser.connect(originalGain)
  ktvMusicGain.connect(biquads.get(`hz${freqs[0]}`)!)
  const lastBiquadFilter = (biquads.get(`hz${freqs.at(-1)!}`)!)
  lastBiquadFilter.connect(ktvMicMix)
  convolverDynamicsCompressor.connect(panner)
  panner.connect(gainNode)
  gainNode.connect(audioContext.destination)

  // WebAudio 启用前已选过输出设备时，把当前设备同步到 AudioContext
  if (outputDeviceId && outputDeviceId != 'default' && hasAudioContextSinkSupport()) {
    void (audioContext as AudioContext & { setSinkId: (id: string) => Promise<void> }).setSinkId(outputDeviceId).catch((err) => {
      console.error('Set audio context sink failed:', err)
    })
  }

  // 音频输出设备改变时刷新 audio node 连接
  window.app_event.on('playerDeviceChanged', handleMediaListChange)

  // audio.addEventListener('playing', connectAudioNode)
  // audio.addEventListener('pause', disconnectAudioNode)
  // audio.addEventListener('waiting', disconnectAudioNode)
  // audio.addEventListener('emptied', disconnectAudioNode)
  // if (!audio.paused) connectAudioNode()
}

const handleMediaListChange = () => {
  mediaSource.disconnect()
  mediaSource.connect(analyser)
}

// let isConnected = true
// const connectAudioNode = () => {
//   if (isConnected) return
//   console.log('connect Node')
//   mediaSource.connect(analyser)
//   isConnected = true
//   if (pitchShifterNodeTempValue == 1 && pitchShifterNodeLoadStatus == 'connected') {
//     disconnectPitchShifterNode()
//   }
// }

// const disconnectAudioNode = () => {
//   if (!isConnected) return
//   console.log('disconnect Node')
//   mediaSource.disconnect()
//   isConnected = false
//   if (pitchShifterNodeTempValue == 1 && pitchShifterNodeLoadStatus == 'connected') {
//     disconnectPitchShifterNode()
//   }
// }

export const getAudioContext = () => {
  initAdvancedAudioFeatures()
  return audioContext
}

let unsubMediaListChangeEvent: (() => void) | null = null
export const setMaxOutputChannelCount = (enable: boolean) => {
  if (enable) {
    initAdvancedAudioFeatures()
    audioContext.destination.channelCountMode = 'max'
    audioContext.destination.channelCount = audioContext.destination.maxChannelCount
    // navigator.mediaDevices.addEventListener('devicechange', handleMediaListChange)
    if (!unsubMediaListChangeEvent) {
      let handleMediaListChange = () => {
        setMaxOutputChannelCount(true)
      }
      window.app_event.on('playerDeviceChanged', handleMediaListChange)
      unsubMediaListChangeEvent = () => {
        window.app_event.off('playerDeviceChanged', handleMediaListChange)
        unsubMediaListChangeEvent = null
      }
    }
  } else {
    unsubMediaListChangeEvent?.()
    if (audioContext && audioContext.destination.channelCountMode != 'explicit') {
      audioContext.destination.channelCount = defaultChannelCount
      // audioContext.destination.channelInterpretation
      audioContext.destination.channelCountMode = 'explicit'
    }
  }
}

export const getAnalyser = (): AnalyserNode | null => {
  initAdvancedAudioFeatures()
  return analyser
}

export const getBiquadFilter = () => {
  initAdvancedAudioFeatures()
  return biquads
}

// let isConvolverConnected = false
export const setConvolver = (buffer: AudioBuffer | null, mainGain: number, sendGain: number) => {
  initAdvancedAudioFeatures()
  convolver.buffer = buffer
  // console.log(mainGain, sendGain)
  if (buffer) {
    convolverSourceGainNode.gain.value = mainGain
    convolverOutputGainNode.gain.value = sendGain
  } else {
    convolverSourceGainNode.gain.value = 1
    convolverOutputGainNode.gain.value = 0
  }
}

export const setConvolverMainGain = (gain: number) => {
  if (convolverSourceGainNode.gain.value == gain) return
  // console.log(gain)
  convolverSourceGainNode.gain.value = gain
}

export const setConvolverSendGain = (gain: number) => {
  if (convolverOutputGainNode.gain.value == gain) return
  // console.log(gain)
  convolverOutputGainNode.gain.value = gain
}

let pannerInfo = {
  x: 0,
  y: 0,
  z: 0,
  soundR: 0.5,
  rad: 0,
  speed: 1,
  intv: null as NodeJS.Timeout | null,
}
const setPannerXYZ = (nx: number, ny: number, nz: number) => {
  pannerInfo.x = nx
  pannerInfo.y = ny
  pannerInfo.z = nz
  // console.log(pannerInfo)
  panner.positionX.value = nx * pannerInfo.soundR
  panner.positionY.value = ny * pannerInfo.soundR
  panner.positionZ.value = nz * pannerInfo.soundR
}
export const setPannerSoundR = (r: number) => {
  pannerInfo.soundR = r
}

export const setPannerSpeed = (speed: number) => {
  pannerInfo.speed = speed
  if (pannerInfo.intv) startPanner()
}
export const stopPanner = () => {
  if (pannerInfo.intv) {
    clearInterval(pannerInfo.intv)
    pannerInfo.intv = null
    pannerInfo.rad = 0
  }
  panner.positionX.value = 0
  panner.positionY.value = 0
  panner.positionZ.value = 0
}

export const startPanner = () => {
  initAdvancedAudioFeatures()
  if (pannerInfo.intv) {
    clearInterval(pannerInfo.intv)
    pannerInfo.intv = null
    pannerInfo.rad = 0
  }
  pannerInfo.intv = setInterval(() => {
    pannerInfo.rad += 1
    if (pannerInfo.rad > 360) pannerInfo.rad -= 360
    setPannerXYZ(Math.sin(pannerInfo.rad * Math.PI / 180), Math.cos(pannerInfo.rad * Math.PI / 180), Math.cos(pannerInfo.rad * Math.PI / 180))
  }, pannerInfo.speed * 10)
}

let isConnected = true
// analyser 分出两路：原曲(originalGain) 与 去人声(vocalCutNode -> cutGain)
const connectAnalyserOut = () => {
  analyser?.connect(originalGain)
  if (vocalCutNode) analyser.connect(vocalCutNode)
}
const connectNode = () => {
  if (isConnected) return
  console.log('connect Node')
  connectAnalyserOut()
  isConnected = true
  if (pitchShifterNodeTempValue == 1 && pitchShifterNodeLoadStatus == 'connected') {
    disconnectPitchShifterNode()
  }
}
const disconnectNode = () => {
  if (!isConnected) return
  console.log('disconnect Node')
  analyser?.disconnect()
  isConnected = false
  if (pitchShifterNodeTempValue == 1 && pitchShifterNodeLoadStatus == 'connected') {
    disconnectPitchShifterNode()
  }
}
const connectPitchShifterNode = () => {
  console.log('connect Pitch Shifter Node')
  audio!.addEventListener('playing', connectNode)
  audio!.addEventListener('pause', disconnectNode)
  audio!.addEventListener('waiting', disconnectNode)
  audio!.addEventListener('emptied', disconnectNode)
  if (audio!.paused) disconnectNode()

  const lastBiquadFilter = (biquads.get(`hz${freqs.at(-1)!}`)!)
  lastBiquadFilter.disconnect()
  lastBiquadFilter.connect(pitchShifterNode)

  pitchShifterNode.connect(ktvMicMix)
  // convolverDynamicsCompressor.disconnect(panner)
  // convolverDynamicsCompressor.connect(pitchShifterNode)
  // pitchShifterNode.connect(panner)
  pitchShifterNodeLoadStatus = 'connected'
  pitchShifterNodePitchFactor.value = pitchShifterNodeTempValue
}
const disconnectPitchShifterNode = () => {
  console.log('disconnect Pitch Shifter Node')
  const lastBiquadFilter = (biquads.get(`hz${freqs.at(-1)!}`)!)
  lastBiquadFilter.disconnect()
  lastBiquadFilter.connect(ktvMicMix)
  pitchShifterNodeLoadStatus = 'unconnect'

  audio!.removeEventListener('playing', connectNode)
  audio!.removeEventListener('pause', disconnectNode)
  audio!.removeEventListener('waiting', disconnectNode)
  audio!.removeEventListener('emptied', disconnectNode)
  connectNode()
}
const loadPitchShifterNode = () => {
  pitchShifterNodeLoadStatus = 'loading'
  initAdvancedAudioFeatures()
  // source -> analyser -> biquadFilter -> audioWorklet(pitch shifter) -> [(convolver & convolverSource)->convolverDynamicsCompressor] -> panner -> gain
  void audioContext.audioWorklet.addModule(new URL(
    /* webpackChunkName: 'pitch_shifter.audioWorklet' */
    './pitch-shifter/phase-vocoder.js',
    import.meta.url,
  )).then(() => {
    console.log('pitch shifter audio worklet loaded')
    // https://github.com/olvb/phaze/issues/26#issuecomment-1574629971
    pitchShifterNode = new AudioWorkletNode(audioContext, 'phase-vocoder-processor', { outputChannelCount: [2] })
    let pitchFactorParam = pitchShifterNode.parameters.get('pitchFactor')
    if (!pitchFactorParam) return
    pitchShifterNodePitchFactor = pitchFactorParam
    pitchShifterNodeLoadStatus = 'unconnect'
    if (pitchShifterNodeTempValue == 1) return

    connectPitchShifterNode()
  })
}

export const setPitchShifter = (val: number) => {
  // console.log('setPitchShifter', val)
  pitchShifterNodeTempValue = val
  switch (pitchShifterNodeLoadStatus) {
    case 'loading':
      break
    case 'none':
      loadPitchShifterNode()
      break
    case 'connected':
      // a: 1 = 半音
      // value = 2 ** (a / 12)
      pitchShifterNodePitchFactor.value = val
      break
    case 'unconnect':
      connectPitchShifterNode()
      break
  }
}

/* ---------- K歌：去人声四态（原唱/伴唱/导唱） ---------- */

const applyVocalGains = () => {
  if (!originalGain || !cutGain) return
  let originalTarget = 1
  let cutTarget = 0
  if (ktvVocalMode == 'cut') {
    originalTarget = 0
    cutTarget = 1
  } else if (ktvVocalMode == 'guide') {
    originalTarget = ktvGuideLevel
    cutTarget = 1
  }
  const now = audioContext?.currentTime ?? 0
  originalGain.gain.cancelScheduledValues(now)
  originalGain.gain.setValueAtTime(originalGain.gain.value, now)
  originalGain.gain.linearRampToValueAtTime(originalTarget, now + VOCAL_FADE)
  cutGain.gain.cancelScheduledValues(now)
  cutGain.gain.setValueAtTime(cutGain.gain.value, now)
  cutGain.gain.linearRampToValueAtTime(cutTarget, now + VOCAL_FADE)
  // 原唱态旁路 Worklet，避免无谓处理并保持音质
  if (vocalCutBypassParam) vocalCutBypassParam.value = ktvVocalMode == 'original' ? 1 : 0
}

const loadVocalCutNode = () => {
  if (vocalCutLoadStatus != 'none') return
  vocalCutLoadStatus = 'loading'
  initAdvancedAudioFeatures()
  void audioContext.audioWorklet.addModule(new URL(
    /* webpackChunkName: 'vocal_cut.audioWorklet' */
    './ktv/vocal-cut-processor.js',
    import.meta.url,
  )).then(() => {
    vocalCutNode = new AudioWorkletNode(audioContext, 'vocal-cut-processor', { outputChannelCount: [2] })
    vocalCutCutParam = vocalCutNode.parameters.get('cut') ?? null
    vocalCutBypassParam = vocalCutNode.parameters.get('bypass') ?? null
    if (vocalCutCutParam) vocalCutCutParam.value = 0.9
    vocalCutNode.connect(cutGain)
    if (isConnected) analyser.connect(vocalCutNode)
    vocalCutLoadStatus = 'connected'
    applyVocalGains()
  }).catch((err) => {
    console.error('Load vocal cut audio worklet failed:', err)
    vocalCutLoadStatus = 'none'
  })
}

// 设置去人声模式；guideLevel 仅在 guide 模式生效（原唱残留占比）
export const setKtvVocalMode = (mode: KtvVocalMode, guideLevel?: number) => {
  ktvVocalMode = mode
  if (typeof guideLevel == 'number' && Number.isFinite(guideLevel)) {
    ktvGuideLevel = Math.min(1, Math.max(0, guideLevel))
  }
  initAdvancedAudioFeatures()
  if (mode != 'original') loadVocalCutNode()
  applyVocalGains()
}

// 退出 KTV 时还原为原唱，避免污染普通播放
export const resetKtvVocalMode = () => {
  ktvVocalMode = 'original'
  if (originalGain && cutGain) applyVocalGains()
}

/* ---------- K歌：麦克风输入与伴奏音量 ---------- */

const micReverbBufferCache = new Map<string, AudioBuffer>()
const loadMicConvolverBuffer = async(name: string) => new Promise<AudioBuffer>((resolve, reject) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('@renderer/assets/medias/filters/' + name) as string
  const cached = micReverbBufferCache.get(path)
  if (cached) {
    resolve(cached)
    return
  }
  const request = new XMLHttpRequest()
  request.open('GET', path, true)
  request.responseType = 'arraybuffer'
  request.onload = () => {
    void audioContext.decodeAudioData(request.response, buffer => {
      micReverbBufferCache.set(path, buffer)
      resolve(buffer)
    }, error => {
      reject(error instanceof Error ? error : new Error('decodeAudioData error'))
    })
  }
  request.onerror = () => { reject(new Error('XHR error')) }
  request.send()
})

// 将当前混响预设应用到麦克风支路（干路音色 + 湿路卷积混响）
const applyMicReverb = () => {
  if (!micToneNode || !micReverbSendNode || !micConvolverNode) return
  if (ktvReverbPreset == 'off') {
    micToneNode.gain.value = 0
    micReverbSendNode.gain.value = 0
    return
  }
  const cfg = KTV_REVERB[ktvReverbPreset]
  micToneNode.gain.value = cfg.tone
  micReverbSendNode.gain.value = cfg.send
  if (micConvolverFilePath == cfg.file && micConvolverNode.buffer) return
  void loadMicConvolverBuffer(cfg.file).then(buffer => {
    // 加载期间预设可能已切换/关闭，需再校验
    if (!micConvolverNode || ktvReverbPreset == 'off' || KTV_REVERB[ktvReverbPreset].file != cfg.file) return
    micConvolverNode.buffer = buffer
    micConvolverFilePath = cfg.file
  }).catch((err) => {
    console.error('Load KTV reverb failed:', err)
  })
}

const destroyMicChain = () => {
  detachPitchDetect()
  micSourceNode?.disconnect()
  micSourceNode = null
  if (micHPFNode) {
    micHPFNode.disconnect()
    micHPFNode = null
  }
  if (micGainNode) {
    micGainNode.disconnect()
    micGainNode = null
  }
  if (micToneNode) {
    micToneNode.disconnect()
    micToneNode = null
  }
  if (micReverbSendNode) {
    micReverbSendNode.disconnect()
    micReverbSendNode = null
  }
  if (micConvolverNode) {
    micConvolverNode.disconnect()
    micConvolverNode = null
  }
  if (micReverbReturnNode) {
    micReverbReturnNode.disconnect()
    micReverbReturnNode = null
  }
  micConvolverFilePath = ''
  if (micStream) {
    for (const track of micStream.getTracks()) track.stop()
    micStream = null
  }
}

const applyMicGain = () => {
  if (!micGainNode) return
  const target = micMuted ? 0 : micVolume
  const now = audioContext?.currentTime ?? 0
  micGainNode.gain.cancelScheduledValues(now)
  micGainNode.gain.setValueAtTime(micGainNode.gain.value, now)
  micGainNode.gain.linearRampToValueAtTime(target, now + MIC_FADE)
}

// 打开或切换麦克风输入设备；同一设备重复调用只刷新音量
export const startMic = async(deviceId?: string): Promise<boolean> => {
  initAdvancedAudioFeatures()
  const id = deviceId ?? micDeviceId
  if (micStream && id == micDeviceId) {
    applyMicGain()
    return true
  }
  destroyMicChain()
  micDeviceId = id
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: id ? { exact: id } : undefined,
        // 演唱场景关闭三件套，避免人声被削弱、自动增益拉扯音量
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    })
    // eslint-disable-next-line require-atomic-updates
    micStream = stream
  } catch (err) {
    console.error('Get microphone failed:', err)
    // eslint-disable-next-line require-atomic-updates
    micStream = null
    return false
  }
  micSourceNode = audioContext.createMediaStreamSource(micStream)
  micHPFNode = audioContext.createBiquadFilter()
  micHPFNode.type = 'highpass'
  micHPFNode.frequency.value = 100
  micGainNode = audioContext.createGain()
  micGainNode.gain.value = 0
  // 干路：高通后经一档音色 EQ 直接混合
  micToneNode = audioContext.createBiquadFilter()
  micToneNode.type = 'highshelf'
  micToneNode.frequency.value = 2500
  micToneNode.Q.value = 0.7
  micToneNode.gain.value = 0
  // 湿路：混响发送 -> 卷积 -> 返回混合
  micReverbSendNode = audioContext.createGain()
  micReverbSendNode.gain.value = 0
  micConvolverNode = audioContext.createConvolver()
  micReverbReturnNode = audioContext.createGain()
  micReverbReturnNode.gain.value = 1

  micSourceNode.connect(micHPFNode)
  micHPFNode.connect(micGainNode)
  micGainNode.connect(micToneNode)
  micToneNode.connect(ktvMicMix)
  micGainNode.connect(micReverbSendNode)
  micReverbSendNode.connect(micConvolverNode)
  micConvolverNode.connect(micReverbReturnNode)
  micReverbReturnNode.connect(ktvMicMix)
  applyMicReverb()
  applyMicGain()
  if (ktvPitchEnabled) attachPitchDetect()
  return true
}

export const setMicDeviceId = (deviceId: string) => {
  if (deviceId == micDeviceId) return
  if (!micStream) {
    micDeviceId = deviceId
    return
  }
  void startMic(deviceId)
}

export const setMicVolume = (volume: number) => {
  micVolume = Math.min(1, Math.max(0, volume))
  applyMicGain()
}

export const setMicMuted = (muted: boolean) => {
  micMuted = muted
  applyMicGain()
}

// K歌伴奏音量（独立于全局 player.volume）
export const setKtvMusicVolume = (volume: number) => {
  if (!ktvMusicGain) return
  const target = Math.min(1, Math.max(0, volume))
  const now = audioContext?.currentTime ?? 0
  ktvMusicGain.gain.cancelScheduledValues(now)
  ktvMusicGain.gain.setValueAtTime(ktvMusicGain.gain.value, now)
  ktvMusicGain.gain.linearRampToValueAtTime(target, now + VOCAL_FADE)
}

// K歌混响预设（仅作用于麦克风支路）
export const setKtvReverb = (preset: KtvReverbPreset) => {
  ktvReverbPreset = preset
  applyMicReverb()
}

// 退出 K歌：关闭麦克风并把伴奏音量/混响还原
export const stopMic = () => {
  destroyMicChain()
  micMuted = false
  ktvReverbPreset = 'off'
  setKtvMusicVolume(1)
}

export const hasInitedAdvancedAudioFeatures = (): boolean => audioContext != null

export const setResource = (src: string) => {
  if (audio) audio.src = src
}

export const setPlay = () => {
  void audio?.play()
}

export const setPause = () => {
  audio?.pause()
}

export const setStop = () => {
  if (audio) {
    audio.src = ''
    audio.removeAttribute('src')
  }
}

export const isEmpty = (): boolean => !audio?.src

export const setLoopPlay = (isLoop: boolean) => {
  if (audio) audio.loop = isLoop
}

export const getPlaybackRate = (): number => {
  return audio?.defaultPlaybackRate ?? 1
}

export const setPlaybackRate = (rate: number) => {
  if (!audio) return
  audio.defaultPlaybackRate = rate
  audio.playbackRate = rate
}

export const setPreservesPitch = (preservesPitch: boolean) => {
  if (!audio) return
  audio.preservesPitch = preservesPitch
}

export const getMute = (): boolean => {
  return audio?.muted ?? false
}

export const setMute = (isMute: boolean) => {
  if (audio) audio.muted = isMute
}

export const getCurrentTime = () => {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  return audio?.currentTime || 0
}

export const setCurrentTime = (time: number) => {
  if (audio) audio.currentTime = time
}

// WebAudio 是否支持切换输出设备（Chromium 110+ 支持 AudioContext.setSinkId）
export const hasAudioContextSinkSupport = (): boolean => {
  if (!audioContext) return false
  return typeof (audioContext as AudioContext & { setSinkId?: (id: string) => Promise<void> }).setSinkId == 'function'
}

export const setMediaDeviceId = async(mediaDeviceId: string): Promise<void> => {
  if (!audio) return
  outputDeviceId = mediaDeviceId
  // 启用 K歌/音效后音频经 WebAudio 输出，需把输出设备设置到 AudioContext 上才生效
  if (hasAudioContextSinkSupport()) {
    await (audioContext as AudioContext & { setSinkId: (id: string) => Promise<void> }).setSinkId(mediaDeviceId)
    await audio.setSinkId(mediaDeviceId).catch(() => {})
    return
  }
  return audio.setSinkId(mediaDeviceId)
}

export const setVolume = (volume: number) => {
  if (audio) audio.volume = volume
}

export const getDuration = () => {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  return audio?.duration || 0
}

// export const getPlaybackRate = () => {
//   return audio?.playbackRate ?? 1
// }

type Noop = () => void

export const onPlaying = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('playing', callback)
  return () => {
    audio?.removeEventListener('playing', callback)
  }
}

export const onPause = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio?.addEventListener('pause', callback)
  return () => {
    audio?.removeEventListener('pause', callback)
  }
}

export const onEnded = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('ended', callback)
  return () => {
    audio?.removeEventListener('ended', callback)
  }
}

export const onError = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('error', callback)
  return () => {
    audio?.removeEventListener('error', callback)
  }
}

export const onLoadeddata = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('loadeddata', callback)
  return () => {
    audio?.removeEventListener('loadeddata', callback)
  }
}

export const onLoadstart = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('loadstart', callback)
  return () => {
    audio?.removeEventListener('loadstart', callback)
  }
}

export const onCanplay = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('canplay', callback)
  return () => {
    audio?.removeEventListener('canplay', callback)
  }
}

export const onEmptied = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('emptied', callback)
  return () => {
    audio?.removeEventListener('emptied', callback)
  }
}

export const onTimeupdate = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('timeupdate', callback)
  return () => {
    audio?.removeEventListener('timeupdate', callback)
  }
}

// 缓冲中
export const onWaiting = (callback: Noop) => {
  if (!audio) throw new Error('audio not defined')

  audio.addEventListener('waiting', callback)
  return () => {
    audio?.removeEventListener('waiting', callback)
  }
}

// 可见性改变
export const onVisibilityChange = (callback: Noop) => {
  document.addEventListener('visibilitychange', callback)
  return () => {
    document.removeEventListener('visibilitychange', callback)
  }
}


export const getErrorCode = () => {
  return audio?.error?.code
}

/* ---------- K歌：录音（MediaRecorder 接管最终混音输出） ---------- */

let ktvRecordDest: MediaStreamAudioDestinationNode | null = null
let ktvRecorder: MediaRecorder | null = null
let ktvRecordChunks: Blob[] = []
let ktvRecordStartedAt = 0
let ktvRecordMime = 'audio/webm'
let ktvRecordResolve: ((result: { buffer: ArrayBuffer, duration: number } | null) => void) | null = null
// 上一首录音尚在收尾时，把新一首的开录请求挂起，避免丢录
let ktvRecordWaiters: Array<() => void> = []
let ktvRecordStartQueued = false

export const startKtvRecording = (): boolean => {
  initAdvancedAudioFeatures()
  if (ktvRecorder) {
    // 旧录音器还在停止过程中：等它 stop 事件结束后再开新的
    if (!ktvRecordStartQueued) {
      ktvRecordStartQueued = true
      ktvRecordWaiters.push(() => {
        ktvRecordStartQueued = false
        startKtvRecording()
      })
    }
    return true
  }
  if (!audioContext || !gainNode) return false
  try {
    if (!ktvRecordDest) {
      ktvRecordDest = audioContext.createMediaStreamDestination()
      // 在最终输出节点取一份流（含伴奏 + 麦克风），不影响正常发声
      gainNode.connect(ktvRecordDest)
    }
    ktvRecordMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm'
    ktvRecordChunks = []
    const recorder = new MediaRecorder(ktvRecordDest.stream, { mimeType: ktvRecordMime, audioBitsPerSecond: 128000 })
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data?.size) ktvRecordChunks.push(event.data)
    })
    recorder.addEventListener('stop', () => {
      const chunks = ktvRecordChunks
      const duration = ktvRecordStartedAt ? (Date.now() - ktvRecordStartedAt) / 1000 : 0
      ktvRecordChunks = []
      ktvRecorder = null
      ktvRecordStartedAt = 0
      const resolve = ktvRecordResolve
      ktvRecordResolve = null
      const blob = new Blob(chunks, { type: ktvRecordMime })
      const finish = (result: { buffer: ArrayBuffer, duration: number } | null) => {
        resolve?.(result)
        // 收尾完成后再处理排队中的开录请求
        const waiters = ktvRecordWaiters
        ktvRecordWaiters = []
        waiters.forEach(cb => { cb() })
      }
      void blob.arrayBuffer()
        .then(buffer => { finish({ buffer, duration }) })
        .catch(() => { finish(null) })
    })
    recorder.start(1000)
    ktvRecorder = recorder
    ktvRecordStartedAt = Date.now()
    return true
  } catch (err) {
    console.error('Start KTV recording failed:', err)
    return false
  }
}

export const stopKtvRecording = async(): Promise<{ buffer: ArrayBuffer, duration: number } | null> => new Promise((resolve) => {
  if (!ktvRecorder) {
    resolve(null)
    return
  }
  ktvRecordResolve = resolve
  try {
    ktvRecorder.stop()
  } catch {
    ktvRecorder = null
    resolve(null)
  }
})

export const isKtvRecording = () => ktvRecorder != null

/* ---------- K歌：音准检测（麦克风支路挂自相关 Worklet） ---------- */

let pitchDetectNode: AudioWorkletNode | null = null
let pitchDetectLoadStatus: 'none' | 'loading' | 'connected' = 'none'
let ktvPitchListener: ((freq: number, rms: number) => void) | null = null
let ktvPitchEnabled = false

const detachPitchDetect = () => {
  if (pitchDetectNode) {
    try {
      micGainNode?.disconnect(pitchDetectNode)
    } catch {}
    try {
      pitchDetectNode.disconnect()
    } catch {}
    pitchDetectNode.port.onmessage = null
    pitchDetectNode = null
  }
  pitchDetectLoadStatus = 'none'
}

const attachPitchDetect = () => {
  if (pitchDetectNode) return
  if (pitchDetectLoadStatus == 'loading' || !micGainNode) return
  if (!audioContext) return
  pitchDetectLoadStatus = 'loading'
  void audioContext.audioWorklet.addModule(new URL(
    /* webpackChunkName: 'ktv_pitch_detect.audioWorklet' */
    './ktv/pitch-detect-processor.js',
    import.meta.url,
  )).then(() => {
    if (!ktvPitchEnabled || !micGainNode || !audioContext) {
      pitchDetectLoadStatus = 'none'
      return
    }
    const node = new AudioWorkletNode(audioContext, 'pitch-detect-processor', { numberOfInputs: 1, numberOfOutputs: 0 })
    node.port.onmessage = (event) => {
      const data = event.data
      if (data?.type == 'pitch') ktvPitchListener?.(data.freq, data.rms)
    }
    micGainNode.connect(node)
    pitchDetectNode = node
    pitchDetectLoadStatus = 'connected'
  }).catch((err) => {
    console.error('Load KTV pitch detect worklet failed:', err)
    pitchDetectLoadStatus = 'none'
  })
}

export const setKtvPitchListener = (callback: ((freq: number, rms: number) => void) | null) => {
  ktvPitchListener = callback
}

export const setKtvPitchEnabled = (enabled: boolean) => {
  ktvPitchEnabled = enabled
  if (!enabled) detachPitchDetect()
  else attachPitchDetect()
}

// K歌气氛音效（独立 Audio，不进入混音图）
export { playKtvEffect } from './ktv/effects'
export type { KtvEffectKind } from './ktv/effects'
