declare namespace LX {
  namespace Ktv {
    interface QueueItem {
      queueId: string
      musicInfo: LX.Music.MusicInfo
      requestedBy: string
      createdAt: number
    }

    type HistoryReason = 'ended' | 'skipped'

    interface HistoryItem {
      historyId: string
      musicInfo: LX.Music.MusicInfo
      requestedBy: string
      sungAt: number
      reason: HistoryReason
    }

    interface PlaybackState {
      status: LX.Player.Status['status']
      progress: number
      duration: number
      revision: number
      media: {
        name: string
        singer: string
        picUrl: string
        queueId: string | null
      } | null
      volume: number
      mute: boolean
    }

    interface SessionSnapshot {
      sessionId: string
      hostName: string
      queue: QueueItem[]
      nowPlaying: QueueItem | null
      history: HistoryItem[]
      guests: string[]
      state: PlaybackState
    }

    interface Status {
      status: boolean
      message: string
      port: string
      bindLan: boolean
      address: string[]
      hostName: string
      url: string
      screenUrl: string
      qr: string
      ticketExpireAt: number
    }

    interface EnableServer {
      enable: boolean
      port: string
      bindLan: boolean
    }

    interface DiagnoseItem {
      id: string
      label: string
      status: 'ok' | 'warn' | 'error'
      detail: string
      suggestion?: string
    }

    interface DiagnoseResult {
      ok: boolean
      time: number
      items: DiagnoseItem[]
    }

    interface ActionBase<A> {
      action: A
    }
    interface ActionData<A, D> extends ActionBase<A> {
      data: D
    }
    type Action<A, D = undefined> = D extends undefined ? ActionBase<A> : ActionData<A, D>

    interface QueueAction {
      queueId: string
    }

    interface ControlAction {
      action: string
      value?: unknown
    }

    type Actions = Action<'status'>
    | Action<'enable', EnableServer>
    | Action<'session'>
    | Action<'diagnose'>
    | Action<'queueRemove', QueueAction>
    | Action<'queueTop', QueueAction>
    | Action<'queueClear'>
    | Action<'queueAdd', { musicInfo: LX.Music.MusicInfo, requestedBy?: string }>
    | Action<'control', ControlAction>

    interface LyricWord {
      // 相对整首歌的毫秒时间
      start: number
      end: number
      text: string
    }

    interface LyricLine {
      start: number
      end: number
      text: string
      words: LyricWord[]
    }

    interface LyricPayload {
      queueId: string | null
      musicInfoId: string | null
      hasWordByWord: boolean
      lines: LyricLine[]
    }

    interface RawLyricInfo {
      lyric: string
      lxlyric: string
      tlyric?: string | null
    }

    interface BridgeRequest {
      id: string
      method: 'ping' | 'search' | 'play' | 'stop' | 'lyric'
      params?: any
    }

    interface BridgeResponse {
      id: string
      ok: boolean
      data?: any
      message?: string
    }
  }
}
