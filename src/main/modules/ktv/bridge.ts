import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { sendEvent } from '@main/modules/winMain'

interface PendingTask {
  resolve: (data: any) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const pending = new Map<string, PendingTask>()
let seq = 0

/**
 * 向渲染进程发起一次 RPC 调用。渲染进程未就绪时会在超时后失败，避免主进程卡死。
 */
export async function request<T = any>(method: LX.Ktv.BridgeRequest['method'], params?: any, timeout = 8000): Promise<T> {
  const id = `${Date.now()}_${++seq}`
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('渲染进程未响应，请保持 LX Music 主窗口打开'))
    }, timeout)
    pending.set(id, { resolve, reject, timer })
    sendEvent(KTV_RENDERER_EVENT_NAME.request, { id, method, params } satisfies LX.Ktv.BridgeRequest)
  })
}

export const handleResponse = (response: LX.Ktv.BridgeResponse) => {
  if (!response || typeof response.id != 'string') return
  const task = pending.get(response.id)
  if (!task) return
  pending.delete(response.id)
  clearTimeout(task.timer)
  if (response.ok) task.resolve(response.data)
  else task.reject(new Error(response.message ?? 'renderer error'))
}

export const resetBridge = () => {
  for (const [id, task] of pending) {
    clearTimeout(task.timer)
    task.reject(new Error('bridge reset'))
    pending.delete(id)
  }
}
