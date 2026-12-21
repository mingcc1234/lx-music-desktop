export const STEM_JOB_CANCELED_ERROR = '__stem_job_canceled__'

export interface StemWorkerJob {
  type: 'job'
  id: string
  pcmPath: string
  frames: number
  modelPath: string
  outDir: string
}

export interface StemWorkerCancel {
  type: 'cancel'
  id: string
}

export type StemWorkerRequest = StemWorkerJob | StemWorkerCancel

export type StemWorkerMessage =
  | { type: 'progress', id: string, progress: number, phase?: string }
  | { type: 'done', id: string, frames: number, sampleRate: number, duration: number }
  | { type: 'canceled', id: string }
  | { type: 'error', id: string, message: string }
