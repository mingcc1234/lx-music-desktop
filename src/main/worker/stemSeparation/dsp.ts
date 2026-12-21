/**
 * MDX-Net 分轨所需的 STFT / iSTFT 与分块推理。
 *
 * 模型参数与 UVR MDX-Net 保持一致：
 *   sampleRate = 44100, n_fft = 6144, hop = 1024, dim_f = 3072, dim_t = 256
 * 输入/输出张量形状为 [1, 4, 3072, 256]，通道顺序 [L_re, L_im, R_re, R_im]。
 */

import { STEM_JOB_CANCELED_ERROR } from './types'

export const STEM_SAMPLE_RATE = 44100
const N_FFT = 6144
const HOP = 1024
const DIM_F = 3072
const DIM_T = 256
const CHUNK_SIZE = HOP * (DIM_T - 1) // 261120
const TRIM = N_FFT / 2 // 3072
const GEN_SIZE = CHUNK_SIZE - 2 * TRIM // 254976
const OVERLAP = 0.25
const STEP = Math.floor((1 - OVERLAP) * CHUNK_SIZE) // 195840
const TARGET_PEAK = 0.9

const FFT_N = N_FFT // 3 * 2048
const RADIX_M = 2048

// 预先计算 FFT 所需旋转因子与位反转表
const bitRev = new Uint16Array(RADIX_M)
for (let i = 0; i < RADIX_M; i++) {
  let x = i
  let r = 0
  for (let b = 0; b < 11; b++) {
    r = (r << 1) | (x & 1)
    x >>= 1
  }
  bitRev[i] = r
}
const radixCos = new Float64Array(RADIX_M / 2)
const radixSin = new Float64Array(RADIX_M / 2)
for (let k = 0; k < RADIX_M / 2; k++) {
  const phase = -2 * Math.PI * k / RADIX_M
  radixCos[k] = Math.cos(phase)
  radixSin[k] = Math.sin(phase)
}
const w1Re = new Float64Array(FFT_N)
const w1Im = new Float64Array(FFT_N)
const w2Re = new Float64Array(FFT_N)
const w2Im = new Float64Array(FFT_N)
for (let k = 0; k < FFT_N; k++) {
  const phase = -2 * Math.PI * k / FFT_N
  const c = Math.cos(phase)
  const s = Math.sin(phase)
  w1Re[k] = c
  w1Im[k] = s
  w2Re[k] = c * c - s * s
  w2Im[k] = 2 * c * s
}

// 周期 Hann 窗（对应 torch.hann_window(n_fft, periodic=True)）
const hann = new Float64Array(N_FFT)
for (let n = 0; n < N_FFT; n++) {
  hann[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / N_FFT)
}

// STFT/iSTFT 复用的临时缓冲，避免逐帧分配
const seq0Re = new Float64Array(RADIX_M)
const seq0Im = new Float64Array(RADIX_M)
const seq1Re = new Float64Array(RADIX_M)
const seq1Im = new Float64Array(RADIX_M)
const seq2Re = new Float64Array(RADIX_M)
const seq2Im = new Float64Array(RADIX_M)
const fftTmpRe = new Float64Array(FFT_N)
const fftTmpIm = new Float64Array(FFT_N)
const fftOutRe = new Float64Array(FFT_N)
const fftOutIm = new Float64Array(FFT_N)
const frameRe = new Float64Array(N_FFT)
const frameIm = new Float64Array(N_FFT)
const fullSpecRe = new Float64Array(N_FFT)
const fullSpecIm = new Float64Array(N_FFT)
const specLRe = new Float64Array(N_FFT)
const specLIm = new Float64Array(N_FFT)
const specRRe = new Float64Array(N_FFT)
const specRIm = new Float64Array(N_FFT)

// iSTFT 重叠相加的分母（与帧内容无关，可复用）
const stftTotalLen = (DIM_T - 1) * HOP + N_FFT
const istftEnv = new Float64Array(stftTotalLen)
for (let t = 0; t < DIM_T; t++) {
  const base = t * HOP
  for (let n = 0; n < N_FFT; n++) {
    const w = hann[n]
    istftEnv[base + n] += w * w
  }
}

const fft2048 = (re: Float64Array, im: Float64Array) => {
  for (let i = 0; i < RADIX_M; i++) {
    const j = bitRev[i]
    if (j > i) {
      let tmp = re[i]
      re[i] = re[j]
      re[j] = tmp
      tmp = im[i]
      im[i] = im[j]
      im[j] = tmp
    }
  }
  for (let len = 2; len <= RADIX_M; len <<= 1) {
    const half = len >> 1
    const step = RADIX_M / len
    for (let i = 0; i < RADIX_M; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = radixCos[k]
        const wi = radixSin[k]
        const a = i + j
        const b = a + half
        const tr = re[b] * wr - im[b] * wi
        const ti = re[b] * wi + im[b] * wr
        re[b] = re[a] - tr
        im[b] = im[a] - ti
        re[a] += tr
        im[a] += ti
      }
    }
  }
}

/**
 * 6144 点复数正向 DFT：N = 3 * 2048，先做 3 路 2048 点 FFT 再合并。
 */
const fft6144Forward = (inRe: Float64Array, inIm: Float64Array, outRe: Float64Array, outIm: Float64Array) => {
  for (let m = 0; m < RADIX_M; m++) {
    const i = m * 3
    seq0Re[m] = inRe[i]
    seq0Im[m] = inIm[i]
    seq1Re[m] = inRe[i + 1]
    seq1Im[m] = inIm[i + 1]
    seq2Re[m] = inRe[i + 2]
    seq2Im[m] = inIm[i + 2]
  }
  fft2048(seq0Re, seq0Im)
  fft2048(seq1Re, seq1Im)
  fft2048(seq2Re, seq2Im)
  for (let k = 0; k < FFT_N; k++) {
    const km = k & (RADIX_M - 1)
    const y0r = seq0Re[km]
    const y0i = seq0Im[km]
    const y1r = seq1Re[km]
    const y1i = seq1Im[km]
    const y2r = seq2Re[km]
    const y2i = seq2Im[km]
    const a1r = w1Re[k]
    const a1i = w1Im[k]
    const a2r = w2Re[k]
    const a2i = w2Im[k]
    const t1r = y1r * a1r - y1i * a1i
    const t1i = y1r * a1i + y1i * a1r
    const t2r = y2r * a2r - y2i * a2i
    const t2i = y2r * a2i + y2i * a2r
    outRe[k] = y0r + t1r + t2r
    outIm[k] = y0i + t1i + t2i
  }
}

/**
 * 6144 点复数逆 DFT（包含 1/N 归一化）。
 */
const fft6144Inverse = (inRe: Float64Array, inIm: Float64Array, outRe: Float64Array, outIm: Float64Array) => {
  for (let k = 0; k < FFT_N; k++) {
    fftTmpRe[k] = inRe[k]
    fftTmpIm[k] = -inIm[k]
  }
  fft6144Forward(fftTmpRe, fftTmpIm, fftOutRe, fftOutIm)
  const invN = 1 / FFT_N
  for (let k = 0; k < FFT_N; k++) {
    outRe[k] = fftOutRe[k] * invN
    outIm[k] = -fftOutIm[k] * invN
  }
}

const reflectIndex = (index: number, length: number) => {
  if (index < 0) return -index
  if (index >= length) return 2 * length - 2 - index
  return index
}

/**
 * 把一个音频块（L/R）转换到模型输入张量。
 * 左右声道同时做频域计算：Z = FFT(L + iR)，再按共轭对称拆出各自频谱。
 */
const stftChunkToTensor = (left: Float32Array, right: Float32Array, chunkLength: number, tensor: Float32Array) => {
  const frameBase = DIM_T
  for (let t = 0; t < DIM_T; t++) {
    const frameStart = t * HOP - TRIM
    for (let n = 0; n < N_FFT; n++) {
      const w = hann[n]
      const idx = reflectIndex(frameStart + n, chunkLength)
      frameRe[n] = left[idx] * w
      frameIm[n] = right[idx] * w
    }
    fft6144Forward(frameRe, frameIm, fftOutRe, fftOutIm)
    // 提取 L / R 频谱；前 3 个频点按 UVR 实现置零
    for (let f = 3; f < DIM_F; f++) {
      const k = f
      const nk = FFT_N - k
      const zr = fftOutRe[k]
      const zi = fftOutIm[k]
      const cr = fftOutRe[nk]
      const ci = -fftOutIm[nk]
      // X_L = (Z[k] + conj(Z[N-k])) / 2
      const lr = (zr + cr) * 0.5
      const li = (zi + ci) * 0.5
      // X_R = (Z[k] - conj(Z[N-k])) * (-i/2)
      const dr = zr - cr
      const di = zi - ci
      const rr = di * 0.5
      const ri = -dr * 0.5
      const idx0 = (f * DIM_T) + t
      tensor[idx0] = lr
      tensor[DIM_F * frameBase + idx0] = li
      tensor[2 * DIM_F * frameBase + idx0] = rr
      tensor[3 * DIM_F * frameBase + idx0] = ri
    }
  }
}

const istftAccumL = new Float64Array(stftTotalLen)
const istftAccumR = new Float64Array(stftTotalLen)

/**
 * 把模型输出张量还原成一块音频（L/R），包含中心裁剪后的重叠相加归一化。
 */
const istftChunkFromTensor = (tensor: Float32Array, outLeft: Float32Array, outRight: Float32Array) => {
  istftAccumL.fill(0)
  istftAccumR.fill(0)
  const channelSize = DIM_F * DIM_T
  for (let t = 0; t < DIM_T; t++) {
    // 组装 L/R 的完整共轭对称频谱
    for (let f = 0; f <= DIM_F; f++) {
      let lr = 0
      let li = 0
      let rr = 0
      let ri = 0
      if (f < DIM_F) {
        const idx = (f * DIM_T) + t
        lr = tensor[idx]
        li = tensor[channelSize + idx]
        rr = tensor[2 * channelSize + idx]
        ri = tensor[3 * channelSize + idx]
      }
      // DC 与 Nyquist 的虚部按 irfft 语义忽略
      if (f === 0 || f === DIM_F) {
        li = 0
        ri = 0
      }
      specLRe[f] = lr
      specLIm[f] = li
      specRRe[f] = rr
      specRIm[f] = ri
      if (f > 0 && f < DIM_F) {
        const mirror = FFT_N - f
        specLRe[mirror] = lr
        specLIm[mirror] = -li
        specRRe[mirror] = rr
        specRIm[mirror] = -ri
      }
    }
    // 构造 Z[k] = X_L[k] + i * X_R[k]
    for (let k = 0; k < FFT_N; k++) {
      const lr = specLRe[k]
      const li = specLIm[k]
      const rr = specRRe[k]
      const ri = specRIm[k]
      fullSpecRe[k] = lr - ri
      fullSpecIm[k] = li + rr
    }
    fft6144Inverse(fullSpecRe, fullSpecIm, frameRe, frameIm)
    const base = t * HOP
    for (let n = 0; n < N_FFT; n++) {
      const w = hann[n]
      istftAccumL[base + n] += frameRe[n] * w
      istftAccumR[base + n] += frameIm[n] * w
    }
  }
  for (let n = 0; n < CHUNK_SIZE; n++) {
    const env = istftEnv[TRIM + n]
    const scale = env > 1e-6 ? 1 / env : 0
    outLeft[n] = istftAccumL[TRIM + n] * scale
    outRight[n] = istftAccumR[TRIM + n] * scale
  }
}

// 外层分块重叠相加的对称 Hann 窗（对应 np.hanning）
const makeChunkWindow = (length: number) => {
  const win = new Float32Array(length)
  if (length <= 1) {
    win.fill(1)
    return win
  }
  const denom = length - 1
  for (let i = 0; i < length; i++) {
    win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / denom)
  }
  return win
}

export interface SeparationInput {
  left: Float32Array
  right: Float32Array
}

export interface SeparationOutput {
  instrumentalLeft: Float32Array
  instrumentalRight: Float32Array
  vocalLeft: Float32Array
  vocalRight: Float32Array
}

export type ModelRunner = (input: Float32Array) => Promise<Float32Array>

/**
 * 对整首歌进行分轨：返回 44100Hz 的双声道伴奏与人声（人声为原曲 - 伴奏残差）。
 */
export const separateStereo = async(
  input: SeparationInput,
  runModel: ModelRunner,
  onProgress?: (progress: number) => void,
  shouldCancel?: () => boolean,
): Promise<SeparationOutput> => {
  const frames = input.left.length
  if (!frames || input.right.length != frames) throw new Error('音频数据无效')

  let peak = 0
  for (let i = 0; i < frames; i++) {
    const l = Math.abs(input.left[i])
    const r = Math.abs(input.right[i])
    if (l > peak) peak = l
    if (r > peak) peak = r
  }
  if (!Number.isFinite(peak) || peak === 0) {
    return {
      instrumentalLeft: input.left.slice(),
      instrumentalRight: input.right.slice(),
      vocalLeft: new Float32Array(frames),
      vocalRight: new Float32Array(frames),
    }
  }
  const normScale = peak > TARGET_PEAK ? TARGET_PEAK / peak : 1
  const normLeft = new Float32Array(frames)
  const normRight = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    normLeft[i] = input.left[i] * normScale
    normRight[i] = input.right[i] * normScale
  }

  const pad = GEN_SIZE + TRIM - (frames % GEN_SIZE)
  const totalLen = TRIM + frames + pad
  const resultLeft = new Float32Array(totalLen)
  const resultRight = new Float32Array(totalLen)
  const divider = new Float32Array(totalLen)

  const inputTensor = new Float32Array(4 * DIM_F * DIM_T)
  const chunkLeft = new Float32Array(CHUNK_SIZE)
  const chunkRight = new Float32Array(CHUNK_SIZE)
  const outLeft = new Float32Array(CHUNK_SIZE)
  const outRight = new Float32Array(CHUNK_SIZE)

  let chunkIndex = 0
  const maxChunks = Math.ceil(totalLen / STEP)
  for (let start = 0; start < totalLen; start += STEP) {
    if (shouldCancel?.()) throw new Error(STEM_JOB_CANCELED_ERROR)
    const end = Math.min(start + CHUNK_SIZE, totalLen)
    const actual = end - start
    chunkLeft.fill(0)
    chunkRight.fill(0)
    // mixture 布局：前 TRIM 个零，随后是原曲，尾部补零
    for (let i = 0; i < actual; i++) {
      const src = start + i - TRIM
      if (src >= 0 && src < frames) {
        chunkLeft[i] = normLeft[src]
        chunkRight[i] = normRight[src]
      }
    }

    inputTensor.fill(0)
    stftChunkToTensor(chunkLeft, chunkRight, CHUNK_SIZE, inputTensor)
    const outputTensor = await runModel(inputTensor)
    if (shouldCancel?.()) throw new Error(STEM_JOB_CANCELED_ERROR)
    istftChunkFromTensor(outputTensor, outLeft, outRight)

    const window = makeChunkWindow(actual)
    for (let i = 0; i < actual; i++) {
      const w = window[i]
      resultLeft[start + i] += outLeft[i] * w
      resultRight[start + i] += outRight[i] * w
      divider[start + i] += w
    }
    chunkIndex++
    onProgress?.(Math.min(1, chunkIndex / maxChunks))
  }

  const restore = 1 / normScale
  const instrumentalLeft = new Float32Array(frames)
  const instrumentalRight = new Float32Array(frames)
  const vocalLeft = new Float32Array(frames)
  const vocalRight = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const idx = TRIM + i
    const div = divider[idx]
    const scale = div > 1e-6 ? restore / div : 0
    const instL = resultLeft[idx] * scale
    const instR = resultRight[idx] * scale
    instrumentalLeft[i] = instL
    instrumentalRight[i] = instR
    vocalLeft[i] = input.left[i] - instL
    vocalRight[i] = input.right[i] - instR
  }
  onProgress?.(1)
  return { instrumentalLeft, instrumentalRight, vocalLeft, vocalRight }
}

/**
 * 将线性 PCM 编码为 16bit 立体声 WAV。
 */
export const encodeWav16Stereo = (left: Float32Array, right: Float32Array, sampleRate = STEM_SAMPLE_RATE): Buffer => {
  const frames = left.length
  const dataSize = frames * 4
  const buffer = Buffer.allocUnsafe(44 + dataSize)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20) // PCM
  buffer.writeUInt16LE(2, 22) // stereo
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * 4, 28)
  buffer.writeUInt16LE(4, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataSize, 40)
  let offset = 44
  for (let i = 0; i < frames; i++) {
    let l = left[i]
    let r = right[i]
    l = l > 1 ? 1 : l < -1 ? -1 : l
    r = r > 1 ? 1 : r < -1 ? -1 : r
    buffer.writeInt16LE(l < 0 ? Math.round(l * 0x8000) : Math.round(l * 0x7fff), offset)
    buffer.writeInt16LE(r < 0 ? Math.round(r * 0x8000) : Math.round(r * 0x7fff), offset + 2)
    offset += 4
  }
  return buffer
}

// 供自测/调试使用：不经过模型的 STFT -> iSTFT 重建
export const reconstructForTest = (left: Float32Array, right: Float32Array) => {
  const tensor = new Float32Array(4 * DIM_F * DIM_T)
  stftChunkToTensor(left, right, CHUNK_SIZE, tensor)
  const outL = new Float32Array(CHUNK_SIZE)
  const outR = new Float32Array(CHUNK_SIZE)
  istftChunkFromTensor(tensor, outL, outR)
  return { left: outL, right: outR }
}
