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

// K歌分轨双轨：主播放源走原曲或伴奏轨（originalGain），人声轨经独立增益混合
export type KtvVocalMode = 'original' | 'cut' | 'guide'
interface KtvStemSources {
  instrumental: string
  vocal: string
}
let originalGain: GainNode
let ktvVocalGain: GainNode | null = null
let ktvVocalAudio: HTMLAudioElement | null = null
let ktvVocalSource: MediaElementAudioSourceNode | null = null
let ktvStemTracks: KtvStemSources | null = null
let ktvActiveStemInstrumental = ''
let ktvStemSyncTimer: number | null = null
let ktvStemSwapToken = 0
let ktvVocalMode: KtvVocalMode = 'original'
let ktvGuideLevel = 0.3
// 主播放器当前播放的是否为 KTV 歌曲：普通播放时 KTV 声态/伴奏音量/分轨全部旁路
let ktvHostAudioActive = false
const VOCAL_FADE = 0.12

// K歌伴奏音量（独立于全局 player.volume）与麦克风混音
let ktvMusicGain: GainNode
let ktvMusicVolume = 1
// 仅大屏发声时录音：临时静音电脑最终输出，仅保留内部录音分支，避免电脑同时出声
let ktvOutputMuted = false
let ktvMicMix: GainNode
// 麦克风输入链：getUserMedia -> micHPF -> micGain -> 混入点 B
let micStream: MediaStream | null = null
let micSourceNode: MediaStreamAudioSourceNode | null = null
let micHPFNode: BiquadFilterNode | null = null
let micGainNode: GainNode | null = null
let micDeviceId = ''
let micRequestSeq = 0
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

// K歌混音段：主播放源与人声轨汇入后统一受伴奏音量控制
const initVocalMix = () => {
  originalGain = audioContext.createGain()
  originalGain.gain.value = 1
  ktvMusicGain = audioContext.createGain()
  ktvMusicGain.gain.value = 1
  originalGain.connect(ktvMusicGain)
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
  // source -> analyser -> originalGain(+人声轨) -> ktvMusicGain -> biquadFilter -> pitchShifter -> [ktvMicMix(+mic)] -> [(convolver & convolverSource)->convolverDynamicsCompressor] -> panner -> gain
  mediaSource = audioContext.createMediaElementSource(audio)
  mediaSource.connect(analyser)
  analyser.connect(originalGain)
  ktvMusicGain.connect(biquads.get(`hz${freqs[0]}`)!)
  const lastBiquadFilter = (biquads.get(`hz${freqs.at(-1)!}`)!)
  lastBiquadFilter.connect(ktvMicMix)
  convolverDynamicsCompressor.connect(panner)
  panner.connect(gainNode)
  gainNode.connect(audioContext.destination)
  if (ktvOutputMuted) gainNode.gain.value = 0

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
// analyser 输出主播放源（原曲或伴奏轨）到 originalGain
const connectAnalyserOut = () => {
  analyser?.connect(originalGain)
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
  if (pitchShifterNodeLoadStatus == 'connected' && pitchShifterNodePitchFactor?.value == val) return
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

/* ---------- K歌：分轨双轨播放（原唱/伴唱/导唱） ---------- */

const fadeGainParam = (param: AudioParam, target: number, fade = VOCAL_FADE) => {
  const now = audioContext?.currentTime ?? 0
  param.cancelScheduledValues(now)
  param.setValueAtTime(param.value, now)
  param.linearRampToValueAtTime(target, now + fade)
}

const applyVocalGains = () => {
  if (!originalGain) return
  let vocalTarget = 0
  if (ktvStemTracks && ktvHostAudioActive) {
    switch (ktvVocalMode) {
      case 'original':
        vocalTarget = 1
        break
      case 'guide':
        vocalTarget = ktvGuideLevel
        break
      default:
        vocalTarget = 0
    }
  }
  if (ktvVocalGain) fadeGainParam(ktvVocalGain.gain, vocalTarget)
  const now = audioContext?.currentTime ?? 0
  originalGain.gain.cancelScheduledValues(now)
  originalGain.gain.setValueAtTime(1, now)
}

// 人声轨跟随主播放器的播放/暂停、进度、倍速与音量
const syncKtvVocalElement = (forceTime = false) => {
  const vocal = ktvVocalAudio
  if (!vocal || !ktvStemTracks || !audio) return
  if (vocal.volume != audio.volume) vocal.volume = audio.volume
  if (vocal.muted != audio.muted) vocal.muted = audio.muted
  if (vocal.playbackRate != audio.playbackRate) vocal.playbackRate = audio.playbackRate
  if (vocal.preservesPitch != audio.preservesPitch) vocal.preservesPitch = audio.preservesPitch
  if (audio.paused || audio.ended) {
    if (!vocal.paused) vocal.pause()
    return
  }
  const drift = vocal.currentTime - audio.currentTime
  const threshold = forceTime ? 0.002 : 0.02
  if (Math.abs(drift) > threshold) {
    try {
      vocal.currentTime = audio.currentTime
    } catch {}
  }
  if (vocal.paused) {
    void vocal.play().catch(() => {})
  }
}

const ensureKtvVocalChain = () => {
  initAdvancedAudioFeatures()
  if (!ktvVocalAudio) {
    const vocal = new window.Audio()
    vocal.preload = 'auto'
    vocal.controls = false
    vocal.crossOrigin = 'anonymous'
    ktvVocalAudio = vocal
    ktvVocalGain = audioContext.createGain()
    ktvVocalGain.gain.value = 0
    ktvVocalSource = audioContext.createMediaElementSource(vocal)
    ktvVocalSource.connect(ktvVocalGain)
    ktvVocalGain.connect(ktvMusicGain)
    audio?.addEventListener('playing', () => { syncKtvVocalElement(true) })
    audio?.addEventListener('play', () => { syncKtvVocalElement() })
    audio?.addEventListener('pause', () => { syncKtvVocalElement() })
    audio?.addEventListener('waiting', () => { ktvVocalAudio?.pause() })
    audio?.addEventListener('ended', () => { ktvVocalAudio?.pause() })
    audio?.addEventListener('seeking', () => { syncKtvVocalElement(true) })
    audio?.addEventListener('seeked', () => { syncKtvVocalElement(true) })
    audio?.addEventListener('ratechange', () => { syncKtvVocalElement() })
    vocal.addEventListener('playing', () => {
      if (!ktvStemTracks || !audio || audio.paused) return
      if (Math.abs(vocal.currentTime - audio.currentTime) > 0.006) {
        try {
          vocal.currentTime = audio.currentTime
        } catch {}
      }
    })
    audio?.addEventListener('volumechange', () => {
      if (!ktvVocalAudio || !audio) return
      ktvVocalAudio.volume = audio.volume
      ktvVocalAudio.muted = audio.muted
    })
    if (ktvStemSyncTimer == null) {
      ktvStemSyncTimer = window.setInterval(() => {
        if (ktvStemTracks) syncKtvVocalElement()
      }, 250)
    }
  }
  return ktvVocalAudio
}

// 绑定人声轨（主播放源由 setResource/activateKtvStemPlayback 切换）
export const bindKtvStemTracks = (stems: KtvStemSources | null) => {
  if (!stems) {
    clearKtvStemPlayback()
    return
  }
  const vocal = ensureKtvVocalChain()
  if (!vocal) return
  const needLoad = !ktvStemTracks || ktvStemTracks.vocal != stems.vocal || !vocal.src
  ktvStemTracks = {
    instrumental: stems.instrumental,
    vocal: stems.vocal,
  }
  ktvActiveStemInstrumental = stems.instrumental
  if (needLoad) {
    vocal.src = stems.vocal
    vocal.load()
  }
  applyVocalGains()
}

// 当前主播放源是否已经在播放该分轨
export const isKtvStemPlaybackActive = (stems: KtvStemSources) => {
  return ktvActiveStemInstrumental == stems.instrumental &&
    ktvStemTracks?.vocal == stems.vocal &&
    !!audio?.src &&
    audio.src == stems.instrumental
}

// 判断 URL 是否指向 KTV 分轨 HTTP 资源
const STEM_URL_MARK = '/ktv/stem/'
const isKtvStemUrl = (url?: string) => !!url && url.includes(STEM_URL_MARK)

// 清理分轨播放状态；如果主 audio 当前 src 还指向 stem URL，一并清空，防止 HTTP server 停止后失声
const clearKtvStemPlayback = () => {
  ktvStemSwapToken++
  ktvStemTracks = null
  ktvActiveStemInstrumental = ''
  if (ktvVocalAudio) {
    ktvVocalAudio.pause()
    ktvVocalAudio.removeAttribute('src')
    ktvVocalAudio.src = ''
  }
  if (audio && isKtvStemUrl(audio.src)) {
    audio.autoplay = true
    audio.src = ''
    audio.removeAttribute('src')
  }
  applyVocalGains()
}

// 分轨就绪后热切换主播放源到伴奏轨，并保持当前进度与播放状态
export const activateKtvStemPlayback = (stems: KtvStemSources) => {
  const audioEl = audio
  if (!audioEl) return
  if (ktvActiveStemInstrumental == stems.instrumental && ktvStemTracks?.vocal == stems.vocal) return
  ensureKtvVocalChain()
  const currentTime = audioEl.currentTime || 0
  const hasSource = !!audioEl.src && audioEl.readyState >= 1 && !audioEl.error
  const wasPlaying = !audioEl.paused && !audioEl.ended
  const token = ++ktvStemSwapToken
  bindKtvStemTracks(stems)
  if (!hasSource) {
    audioEl.autoplay = true
    audioEl.src = stems.instrumental
    return
  }
  const handleMeta = () => {
    audioEl.removeEventListener('loadedmetadata', handleMeta)
    if (token != ktvStemSwapToken) return
    try {
      if (currentTime > 0) audioEl.currentTime = currentTime
    } catch {}
    // 恢复自动播放：之前若因切换被打断可能残留 autoplay=false
    audioEl.autoplay = true
    // 加载期间可能已有外部 play()（如切回电脑发声时恢复播放），不能仅依据切换前的 wasPlaying 判断是否需要暂停
    if (wasPlaying || !audioEl.paused) {
      void audioEl.play().catch(() => {})
    } else {
      audioEl.pause()
    }
  }
  audioEl.autoplay = false
  audioEl.addEventListener('loadedmetadata', handleMeta)
  audioEl.src = stems.instrumental
  audioEl.load()
}

// 设置声态；guideLevel 仅在 guide 模式生效（人声轨增益）
export const setKtvVocalMode = (mode: KtvVocalMode, guideLevel?: number) => {
  initAdvancedAudioFeatures()
  const nextGuide = typeof guideLevel == 'number' && Number.isFinite(guideLevel)
    ? Math.min(1, Math.max(0, guideLevel))
    : ktvGuideLevel
  if (mode == ktvVocalMode && nextGuide == ktvGuideLevel) return
  ktvVocalMode = mode
  ktvGuideLevel = nextGuide
  applyVocalGains()
}

// 退出 KTV 时还原为原唱，避免污染普通播放
export const resetKtvVocalMode = () => {
  if (ktvVocalMode == 'original' && ktvGuideLevel == 0.3) return
  ktvVocalMode = 'original'
  ktvGuideLevel = 0.3
  applyVocalGains()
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

// 本地麦克风来源（getUserMedia）
const stopLocalMicSource = () => {
  // 让仍在等待 getUserMedia 的旧请求失效
  micRequestSeq++
  micSourceNode?.disconnect()
  micSourceNode = null
  if (micStream) {
    for (const track of micStream.getTracks()) track.stop()
    micStream = null
  }
}

const destroyMicChain = () => {
  detachPitchDetect()
  stopLocalMicSource()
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
}

const applyMicGain = () => {
  if (!micGainNode) return
  const target = micMuted ? 0 : micVolume
  const now = audioContext?.currentTime ?? 0
  micGainNode.gain.cancelScheduledValues(now)
  micGainNode.gain.setValueAtTime(micGainNode.gain.value, now)
  micGainNode.gain.linearRampToValueAtTime(target, now + MIC_FADE)
}

// 确保麦克风处理链（高通 -> 音量 -> 干路音色 / 混响 -> 混入点 B）存在
const ensureMicChain = (): boolean => {
  try {
    initAdvancedAudioFeatures()
  } catch (err) {
    console.error('Init audio for microphone failed:', err)
    return false
  }
  if (!audioContext || !ktvMicMix) return false
  if (micHPFNode && micGainNode && micToneNode && micReverbSendNode && micConvolverNode && micReverbReturnNode) return true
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

// 打开或切换电脑麦克风输入设备；同一设备重复调用只刷新音量
export const startMic = async(deviceId?: string): Promise<boolean> => {
  initAdvancedAudioFeatures()
  const id = deviceId ?? micDeviceId
  if (micStream && id == micDeviceId) {
    applyMicGain()
    return true
  }
  stopLocalMicSource()
  micDeviceId = id
  const seq = ++micRequestSeq
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: id ? { exact: id } : undefined,
        // 演唱场景关闭三件套，避免人声被削弱、自动增益拉扯音量
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    })
  } catch (err) {
    console.error('Get microphone failed:', err)
    return false
  }
  // 设备在等待授权期间被切换/关闭：丢弃这次结果，避免残留第二个麦克风流
  if (seq != micRequestSeq) {
    for (const track of stream.getTracks()) track.stop()
    return false
  }
  if (!ensureMicChain()) {
    for (const track of stream.getTracks()) track.stop()
    return false
  }
  // eslint-disable-next-line require-atomic-updates
  micStream = stream
  micSourceNode = audioContext.createMediaStreamSource(micStream)
  micSourceNode.connect(micHPFNode!)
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
  const next = Math.min(1, Math.max(0, volume))
  if (next == micVolume) return
  micVolume = next
  applyMicGain()
}

export const setMicMuted = (muted: boolean) => {
  if (muted == micMuted) return
  micMuted = muted
  applyMicGain()
}

const applyKtvMusicGain = (target: number) => {
  if (!ktvMusicGain) return
  const now = audioContext?.currentTime ?? 0
  ktvMusicGain.gain.cancelScheduledValues(now)
  ktvMusicGain.gain.setValueAtTime(ktvMusicGain.gain.value, now)
  ktvMusicGain.gain.linearRampToValueAtTime(target, now + VOCAL_FADE)
}

// 主播放器切换 KTV/普通归属：非 KTV 播放时还原伴奏音量、屏蔽人声轨
export const setKtvHostAudioActive = (active: boolean) => {
  if (active == ktvHostAudioActive) return
  ktvHostAudioActive = active
  applyVocalGains()
  applyKtvMusicGain(active ? ktvMusicVolume : 1)
}

// K歌伴奏音量（独立于全局 player.volume）
export const setKtvMusicVolume = (volume: number) => {
  const target = Math.min(1, Math.max(0, volume))
  if (target == ktvMusicVolume) return
  ktvMusicVolume = target
  if (!ktvHostAudioActive) return
  applyKtvMusicGain(target)
}

// K歌混响预设（仅作用于麦克风支路）
export const setKtvReverb = (preset: KtvReverbPreset) => {
  if (preset == ktvReverbPreset) return
  ktvReverbPreset = preset
  applyMicReverb()
}

// 退出 K歌：关闭本地麦克风并把伴奏音量/混响还原
export const stopMic = () => {
  destroyMicChain()
  micMuted = false
  ktvReverbPreset = 'off'
  ktvMusicVolume = 1
  if (ktvMusicGain) {
    const now = audioContext?.currentTime ?? 0
    ktvMusicGain.gain.cancelScheduledValues(now)
    ktvMusicGain.gain.setValueAtTime(1, now)
  }
}

export const hasInitedAdvancedAudioFeatures = (): boolean => audioContext != null

export const setResource = (src: string) => {
  // 切换到非 stem 源（如原曲 URL）时，主动清理 stem 播放状态，防止残留 stem URL 指向已关闭的 HTTP server
  if (ktvStemTracks && !isKtvStemUrl(src)) {
    clearKtvStemPlayback()
  }
  if (!audio) return
  // 分轨热切换过程中可能暂时把 autoplay 设为 false；重新设置音源时显式恢复并尝试播放，避免切回电脑后无声
  audio.autoplay = true
  audio.src = src
  void audio.play().catch(() => {})
}

export const setPlay = () => {
  // play() 可能因紧接着的 pause()/stop() 被打断而 reject，忽略避免控制台报错
  void audio?.play().catch(() => {})
}

export const setPause = () => {
  audio?.pause()
}

export const setStop = () => {
  if (ktvStemTracks) clearKtvStemPlayback()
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

/* ---------- K歌：录音（人声轨 + 伴奏轨双路 MediaRecorder，回放可选仅人声或叠加伴奏） ---------- */

export type KtvRecordingSource = 'desktop' | 'phone'

interface KtvRecorderHandle {
  start: () => void
  stop: () => Promise<Blob>
}

const createKtvRecorder = (stream: MediaStream, mime: string): KtvRecorderHandle => {
  const chunks: Blob[] = []
  const recorder = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 128000 })
  recorder.addEventListener('dataavailable', (event) => {
    if (event.data?.size) chunks.push(event.data)
  })
  let stopPromise: Promise<Blob> | null = null
  return {
    start() {
      if (recorder.state === 'inactive') recorder.start(1000)
    },
    async stop() {
      if (stopPromise) return await stopPromise
      stopPromise = new Promise<Blob>((resolve) => {
        const finish = () => {
          resolve(new Blob(chunks, { type: mime }))
        }
        if (recorder.state === 'inactive') {
          finish()
          return
        }
        recorder.addEventListener('stop', finish, { once: true })
        try {
          recorder.stop()
        } catch {
          finish()
        }
      })
      return await stopPromise
    },
  }
}

interface KtvRecordingSession {
  source: KtvRecordingSource
  voice: KtvRecorderHandle | null
  accompaniment: KtvRecorderHandle | null
  timer: number | null
  startedAt: number
}

let ktvRecVoiceDest: MediaStreamAudioDestinationNode | null = null
let ktvRecAccompDest: MediaStreamAudioDestinationNode | null = null
// 记录已接入人声录音目的地的话筒音色节点，麦克风链重建后需要重新接入
let ktvRecVoiceSource: BiquadFilterNode | null = null
let ktvRecording: KtvRecordingSession | null = null
let ktvRecordingMime = 'audio/webm'
// 上一首录音尚在收尾时，把新一首的开录请求挂起，避免丢录
let ktvRecordWaiters: Array<() => void> = []
let ktvRecordStartQueued = false

export interface KtvRecordingResult {
  voiceBuffer?: ArrayBuffer
  accompanimentBuffer?: ArrayBuffer
  duration: number
}

const blobToBuffer = async(blob: Blob | null): Promise<ArrayBuffer | null> => {
  if (!blob?.size) return null
  try {
    return await blob.arrayBuffer()
  } catch {
    return null
  }
}

// 录音分支：伴奏轨取自 ktvMusicGain（不含麦克风），人声轨取自已处理的话筒干路 micToneNode
const ensureKtvRecordDestinations = (source: KtvRecordingSource): boolean => {
  if (!audioContext || !ktvMusicGain) return false
  if (!ktvRecAccompDest) {
    ktvRecAccompDest = audioContext.createMediaStreamDestination()
    ktvMusicGain.connect(ktvRecAccompDest)
  }
  if (source === 'desktop') {
    if (!ensureMicChain() || !micToneNode) return false
    if (!ktvRecVoiceDest) ktvRecVoiceDest = audioContext.createMediaStreamDestination()
    if (ktvRecVoiceSource !== micToneNode) {
      try {
        micToneNode.connect(ktvRecVoiceDest)
        ktvRecVoiceSource = micToneNode
      } catch {
        return false
      }
    }
  }
  return true
}

export const startKtvRecording = (options?: { source?: KtvRecordingSource, startAt?: number }): boolean => {
  try {
    initAdvancedAudioFeatures()
  } catch (err) {
    console.error('Start KTV recording failed:', err)
    return false
  }
  if (ktvRecording) {
    // 旧录音器还在停止过程中：等它 stop 事件结束后再开新的
    if (!ktvRecordStartQueued) {
      ktvRecordStartQueued = true
      ktvRecordWaiters.push(() => {
        ktvRecordStartQueued = false
        startKtvRecording(options)
      })
    }
    return true
  }
  const source: KtvRecordingSource = options?.source == 'phone' ? 'phone' : 'desktop'
  if (!ensureKtvRecordDestinations(source)) return false
  try {
    ktvRecordingMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm'
    const accompaniment = ktvRecAccompDest ? createKtvRecorder(ktvRecAccompDest.stream, ktvRecordingMime) : null
    const voice = source == 'desktop' && ktvRecVoiceDest
      ? createKtvRecorder(ktvRecVoiceDest.stream, ktvRecordingMime)
      : null
    const session: KtvRecordingSession = { source, voice, accompaniment, timer: null, startedAt: 0 }
    const startNow = () => {
      if (ktvRecording !== session) return
      session.timer = null
      session.startedAt = Date.now()
      try {
        voice?.start()
        accompaniment?.start()
      } catch (err) {
        console.error('Start KTV recording failed:', err)
      }
    }
    const startAt = Number(options?.startAt)
    const delay = Number.isFinite(startAt) && startAt > 0 ? startAt - Date.now() : 0
    ktvRecording = session
    if (delay > 5) session.timer = window.setTimeout(startNow, delay)
    else startNow()
    return true
  } catch (err) {
    console.error('Start KTV recording failed:', err)
    ktvRecording = null
    return false
  }
}

export const stopKtvRecording = async(): Promise<KtvRecordingResult | null> => {
  const session = ktvRecording
  if (!session) return null
  ktvRecording = null
  if (session.timer != null) {
    clearTimeout(session.timer)
    session.timer = null
  }
  const duration = session.startedAt ? Math.max(0, (Date.now() - session.startedAt) / 1000) : 0
  const [voiceBlob, accompBlob] = await Promise.all([
    session.voice ? session.voice.stop() : Promise.resolve<Blob | null>(null),
    session.accompaniment ? session.accompaniment.stop() : Promise.resolve<Blob | null>(null),
  ])
  const voiceBuffer = await blobToBuffer(voiceBlob)
  const accompanimentBuffer = await blobToBuffer(accompBlob)
  // 收尾完成后处理排队中的开录请求
  const waiters = ktvRecordWaiters
  ktvRecordWaiters = []
  waiters.forEach(cb => { cb() })
  if (!voiceBuffer && !accompanimentBuffer) return null
  const result: KtvRecordingResult = { duration }
  if (voiceBuffer) result.voiceBuffer = voiceBuffer
  if (accompanimentBuffer) result.accompanimentBuffer = accompanimentBuffer
  return result
}

export const isKtvRecording = () => ktvRecording != null

// 临时静音/恢复电脑最终输出（内部录音分支取自 gainNode 之前，不受影响）
export const setKtvOutputMuted = (muted: boolean) => {
  ktvOutputMuted = !!muted
  if (!gainNode || !audioContext) return
  const now = audioContext.currentTime || 0
  const target = ktvOutputMuted ? 0 : 1
  try {
    gainNode.gain.cancelScheduledValues(now)
    gainNode.gain.setValueAtTime(gainNode.gain.value, now)
    gainNode.gain.linearRampToValueAtTime(target, now + 0.05)
  } catch {
    gainNode.gain.value = target
  }
}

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
