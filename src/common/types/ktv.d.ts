declare namespace LX {
  namespace Ktv {
    interface QueueItem {
      queueId: string
      musicInfo: LX.Music.MusicInfo
      requestedBy: string
      createdAt: number
      // 预取播放地址失败时标记，开唱前会被自动跳过
      unavailable?: boolean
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
      // 播放状态提示（获取播放地址、加载/缓存中、缓冲、播放出错原因等）
      statusText?: string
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

    // 电脑端实时播放进度时钟：progress 为服务器时间 at 时刻的进度，用于各端对齐播放
    interface PlaybackSync {
      queueId: string
      status: 'playing' | 'paused' | 'stoped'
      progress: number
      duration: number
      // 服务器采样时间戳（毫秒）
      at: number
      playbackOwner: PlaybackOwner
      browserClientId: string
      revision: number
    }

    interface LyricSettings {
      // 字号档位：0 偏小 / 1 标准 / 2 偏大
      font: number
      // 歌词偏移（秒）：-2 ~ 2，正数表示歌词提前
      offset: number
    }

    // 演唱声态：原唱 / 伴唱（纯伴奏轨）/ 导唱（伴奏 + 低音量人声轨）
    type VocalMode = 'original' | 'cut' | 'guide'

    interface StemUrls {
      instrumental: string
      vocal: string
    }

    interface StemReadyResult {
      status: 'ready'
      key: string
      urls: StemUrls
      duration: number
      frames: number
      sampleRate: number
    }

    interface StemNeedPcmResult {
      status: 'need-pcm'
      key: string
      pcmPath: string
    }

    interface StemRunCanceledResult {
      status: 'canceled'
    }

    type StemPrepareResult = StemReadyResult | StemNeedPcmResult
    type StemRunResult = StemReadyResult | StemRunCanceledResult

    interface StemEvent {
      key: string
      status: 'downloading-model' | 'processing' | 'ready' | 'error'
      progress: number
      phase?: string
      message?: string
    }

    interface CacheInfo {
      dir: string
      usedBytes: number
      maxBytes: number
      songCount: number
      stemCount: number
      audioCount: number
    }

    interface CacheStatus {
      key: string
      audio: boolean
      stem: boolean
    }

    type StemStage = 'idle' | 'caching' | 'preparing' | 'decoding' | 'downloading-model' | 'processing' | 'ready' | 'error'

    // 下发到大屏/手机端的当前歌曲分轨进度
    interface StemProgress {
      musicId: string
      status: StemStage
      progress: number
      message?: string
    }

    // 麦克风混响预设：关闭 / 明亮 / 温暖 / 空旷
    type ReverbPreset = 'off' | 'bright' | 'warm' | 'hall'

    // 气氛音效：掌声 / 喝彩 / 嘘声
    type EffectKind = 'applause' | 'cheer' | 'boo'

    // 发声方：桌面端播放器 / 浏览器端 &lt;audio&gt; / 两者同时发声
    type PlaybackOwner = 'desktop' | 'browser' | 'both'

    interface SessionSnapshot {
      sessionId: string
      hostName: string
      queue: QueueItem[]
      nowPlaying: QueueItem | null
      history: HistoryItem[]
      guests: string[]
      state: PlaybackState
      lyric: LyricSettings
      countdown: boolean
      vocalMode: VocalMode
      // 导唱模式下原唱残留占比：0 / 0.15 / 0.3 / 0.5
      guideLevel: number
      // 升降调（半音）：-6 ~ 6，0 为原调
      pitch: number
      // 麦克风音量（0~1）与静音
      micVolume: number
      micMuted: boolean
      // 伴奏音量（0~1，独立于全局 player.volume）
      musicVolume: number
      // 麦克风混响预设
      reverb: ReverbPreset
      // 发声方（桌面 / 浏览器 / 同时）
      playbackOwner: PlaybackOwner
      // 浏览器发声中实际承担播放的客户端 id；为空时由大屏页默认播放
      browserClientId: string
      // 浏览器发声时当前歌曲的浏览器播放地址（相对路径，无则为空）
      playUrl: string
      // 浏览器发声：导唱模式下人声轨播放地址（相对路径，无则为空）
      playVocalUrl: string
      // 当前歌曲已缓存封面的本地访问地址（相对路径，无缓存则为空）
      coverUrl: string
      // 是否正在录音
      recording: boolean
      // 当前录音信息（录音中才有值，用于手机按统一时间点开始本地录制）
      recordingInfo: RecordingInfo | null
      // 当前歌曲的伴奏分轨处理进度（无则 null）
      stem: StemProgress | null
      // 当前歌曲与已点队列各歌曲的伴奏分轨处理进度（按 musicId 索引，就绪/空闲的不在其中）
      stems: Record<string, StemProgress>
      // 当前演唱 / 已点队列 / 已唱历史中已有伴奏缓存的歌曲（按 musicId 索引，仅包含已就绪的）
      stemReady: Record<string, boolean>
      // 最近一次演唱的娱乐评分（无则 null）
      lastScore: ScoreResult | null
      // 实时播放进度时钟（供大屏/手机对齐播放）
      sync: PlaybackSync
      // 每人最多可点歌数：0 表示不限制，1 即「一人一首」
      maxPerMember: number
    }

    // 录音来源：手机麦克风本地录制 / 电脑麦克风
    type RecordingSource = 'phone' | 'desktop'

    // 当前录音信息
    interface RecordingInfo {
      id: string
      source: RecordingSource
      // 选择手机麦克风录音的手机客户端标识
      clientId: string
      // 统一开始时间（服务器时间戳，毫秒）
      startAt: number
      musicInfo: LX.Music.MusicInfo
    }

    // 录音条目
    interface RecordingItem {
      id: string
      musicInfo: LX.Music.MusicInfo
      size: number
      duration: number
      createdAt: number
      // 人声轨（仅录音）访问地址
      url: string
      // 伴奏轨访问地址（有同步录制伴奏时提供）
      accompanimentUrl?: string
    }

    // 桌面端管理录音用的条目：附带本机可直接播放的地址
    interface RecordingManageItem extends RecordingItem {
      localUrl: string
      localAccompanimentUrl: string
    }

    // 录音文件夹与录音列表
    interface RecordingsInfo {
      dir: string
      usedBytes: number
      maxBytes: number
      count: number
      list: RecordingManageItem[]
    }

    // 娱乐评分（音准 + 节奏合成的 0~100 分，明示非专业）
    interface ScoreResult {
      queueId: string
      musicInfo: LX.Music.MusicInfo
      score: number
      pitchScore: number
      rhythmScore: number
      hitRate: number
      at: number
    }

    // Let's Encrypt 证书申请/续期进度
    interface AcmeProgress {
      status: 'idle' | 'running' | 'success' | 'error'
      stage: 'idle' | 'preparing' | 'connecting' | 'validating' | 'dns-01' | 'issuing' | 'success' | 'error'
      message: string
      percent: number
      domain: string
      challenge: '' | 'http-01' | 'dns-01'
      dnsRecordName: string
      dnsRecordValue: string
      waitingDns: boolean
      error: string
      updatedAt: number
    }

    interface AcmePreflightResult {
      ok: boolean
      items: DiagnoseItem[]
      at: number
    }

    interface Status {
      status: boolean
      message: string
      port: string
      bindLan: boolean
      address: string[]
      hostName: string
      url: string
      fixedUrl: string
      screenUrl: string
      // 手机安装自签 CA 证书的引导页地址（辅助 HTTP 端口）
      certUrl: string
      // 证书引导页二维码（DataURL）
      certQr: string
      // 本地 CA 证书 SHA-256 指纹，用于手机端核对
      caFingerprint: string
      // 当前生效的 HTTPS 证书信息（自签或自定义）
      certMode: 'selfsigned' | 'custom' | 'acme'
      certFingerprint: string
      certSubject: string
      certIssuer: string
      // 证书到期时间戳（毫秒）
      certValidTo: number
      // 证书覆盖的域名 / IP（SAN 摘要）
      certNames: string
      // 自定义证书回退或域名不匹配等提示
      certWarning: string
      qr: string
      ticketExpireAt: number
      // 最近生成的大屏 APK 下载地址 / 大小 / 生成时间
      screenApkUrl: string
      screenApkSize: number
      screenApkAt: number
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
    | Action<'queueShuffle'>
    | Action<'queueClear'>
    | Action<'historyRemove', { historyId: string }>
    | Action<'historyClear'>
    | Action<'queueAdd', { musicInfo: LX.Music.MusicInfo, requestedBy?: string }>
    | Action<'queueReplace', { musicInfo: LX.Music.MusicInfo, requestedBy?: string }>
    | Action<'control', ControlAction>
    | Action<'effect', { kind: EffectKind }>
    | Action<'spectrum', { data: number[] }>
    | Action<'pitch', { freq: number, rms: number }>
    | Action<'setPlaybackOwner', { owner: PlaybackOwner, clientId?: string }>
    | Action<'recording', { start: boolean, source?: RecordingSource, clientId?: string }>
    | Action<'recordingSave', { recordId: string, musicInfo?: LX.Music.MusicInfo, requestedBy?: string, duration: number, voiceBuffer?: ArrayBuffer, accompanimentBuffer?: ArrayBuffer }>
    | Action<'recordings'>
    | Action<'recordingsManage'>
    | Action<'recordingsOpenDir'>
    | Action<'recordingRemove', { id: string }>
    | Action<'score', { score: number, pitchScore: number, rhythmScore: number, hitRate: number }>
    | Action<'scoreReset'>
    | Action<'songs'>
    | Action<'songsRevision'>
    | Action<'stemPrepare', { musicInfo: LX.Music.MusicInfo }>
    | Action<'stemRun', { musicInfo: LX.Music.MusicInfo, key: string, pcmPath: string, frames: number, sampleRate?: number }>
    | Action<'stemCheck', { musicInfos: LX.Music.MusicInfo[] }>
    | Action<'stemCancel'>
    | Action<'cacheCheck', { musicInfos: LX.Music.MusicInfo[] }>
    | Action<'cacheRemove', { musicInfo: LX.Music.MusicInfo }>
    | Action<'writeAudioCache', { musicInfo: LX.Music.MusicInfo, buffer: ArrayBuffer, mime: string }>
    | Action<'cachedAudioUrl', { musicInfo: LX.Music.MusicInfo }>
    | Action<'stemProgress', { stems: Record<string, StemProgress>, ready?: Record<string, boolean> }>
    | Action<'cacheInfo'>
    | Action<'cacheOpen'>
    | Action<'cacheSetMax', { maxGb: number }>
    | Action<'cacheClear'>
    | Action<'screenApkGenerate'>
    | Action<'screenApkInfo'>
    | Action<'acmeProgress'>
    | Action<'acmeApply'>
    | Action<'acmePreflight'>
    | Action<'acmeDnsContinue'>
    | Action<'acmeDnsCancel'>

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
      // 人声分轨检测到的首次起唱时间（毫秒，0 表示未检测/无人声轨）
      firstVocalAt?: number
    }

    interface RawLyricInfo {
      lyric: string
      lxlyric: string
      tlyric?: string | null
    }

    interface IndexedSong {
      musicInfo: LX.Music.MusicInfo
      initial: string
      charCount: number
    }

    interface SongIndexResult {
      items: IndexedSong[]
      total: number
      counts: Record<string, number>
    }

    // 点歌台榜单：热门 / K歌 / 新歌 / 飙升 / 抖音热歌
    type BoardType = 'hot' | 'ktv' | 'new' | 'rising' | 'douyin'

    interface BridgeRequest {
      id: string
      method: 'ping' | 'search' | 'play' | 'stop' | 'lyric' | 'precheck' | 'hot' | 'board' | 'effect' | 'getUrl' | 'pic' | 'recordStart' | 'recordStop' | 'outputMute' | 'scoreSnapshot'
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
