import fs from 'node:fs'
import path from 'node:path'
import { parentPort } from 'node:worker_threads'
import * as ort from 'onnxruntime-node'
import { separateStereo, encodeWav16Stereo, STEM_SAMPLE_RATE } from './dsp'
import type { StemWorkerJob, StemWorkerMessage } from './types'

const modelCache: {
  session: ort.InferenceSession | null
  modelPath: string
  outputName: string
} = {
  session: null,
  modelPath: '',
  outputName: '',
}

const getSession = async(modelPath: string) => {
  if (modelCache.session && modelCache.modelPath == modelPath) return modelCache.session
  if (modelCache.session) {
    try {
      await modelCache.session.release()
    } catch {}
    modelCache.session = null
  }
  const nextSession = await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] })
  modelCache.session = nextSession
  modelCache.modelPath = modelPath
  modelCache.outputName = nextSession.outputNames[0] ?? 'output'
  return nextSession
}

const send = (message: StemWorkerMessage) => {
  parentPort?.postMessage(message)
}

const runJob = async(job: StemWorkerJob) => {
  send({ type: 'progress', id: job.id, progress: 0, phase: 'loading-model' })
  const ortSession = await getSession(job.modelPath)
  send({ type: 'progress', id: job.id, progress: 0, phase: 'reading-audio' })

  const buffer = fs.readFileSync(job.pcmPath)
  const expectedBytes = job.frames * 2 * 4
  if (job.frames <= 0 || buffer.byteLength < expectedBytes) {
    throw new Error('输入音频数据不完整')
  }
  const raw = new Float32Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + expectedBytes))
  const left = raw.subarray(0, job.frames)
  const right = raw.subarray(job.frames, job.frames * 2)

  const runModel = async(input: Float32Array) => {
    const feeds: ort.InferenceSession.FeedsType = {
      input: new ort.Tensor('float32', input, [1, 4, 3072, 256]),
    }
    const results = await ortSession.run(feeds)
    const output = results[modelCache.outputName]
    if (!output?.data) throw new Error('分轨模型输出无效')
    return output.data as Float32Array
  }

  let lastProgress = 0
  const result = await separateStereo({ left, right }, runModel, (progress) => {
    if (progress - lastProgress < 0.01 && progress < 1) return
    lastProgress = progress
    send({ type: 'progress', id: job.id, progress, phase: 'separating' })
  })

  send({ type: 'progress', id: job.id, progress: 1, phase: 'writing' })
  fs.mkdirSync(job.outDir, { recursive: true })
  fs.writeFileSync(path.join(job.outDir, 'instrumental.wav'), encodeWav16Stereo(result.instrumentalLeft, result.instrumentalRight, STEM_SAMPLE_RATE))
  fs.writeFileSync(path.join(job.outDir, 'vocals.wav'), encodeWav16Stereo(result.vocalLeft, result.vocalRight, STEM_SAMPLE_RATE))
  send({
    type: 'done',
    id: job.id,
    frames: job.frames,
    sampleRate: STEM_SAMPLE_RATE,
    duration: job.frames / STEM_SAMPLE_RATE,
  })
}

parentPort?.on('message', (message: StemWorkerJob | undefined) => {
  if (!message || message.type != 'job') return
  void runJob(message).catch((err: any) => {
    send({ type: 'error', id: message.id, message: err?.message ?? '分轨处理失败' })
  })
})
