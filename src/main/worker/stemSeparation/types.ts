export interface StemWorkerJob {
  type: 'job'
  id: string
  pcmPath: string
  frames: number
  modelPath: string
  outDir: string
}

export type StemWorkerMessage =
  | { type: 'progress', id: string, progress: number, phase?: string }
  | { type: 'done', id: string, frames: number, sampleRate: number, duration: number }
  | { type: 'error', id: string, message: string }
