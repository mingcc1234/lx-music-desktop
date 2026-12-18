import { reactive } from '@common/utils/vueTools'

export const ktv = reactive<{
  status: LX.Ktv.Status
  session: LX.Ktv.SessionSnapshot | null
  diagnose: LX.Ktv.DiagnoseResult | null
  diagnosing: boolean
  notice: string
  // 主机播放器当前播放的是否为 KTV 会话中的歌曲（由 playKtvMusic/普通播放切换维护）
  hostPlaying: boolean
  // 已缓存的歌（点过/收藏的歌本地缓存索引，跨启动保留）
  cachedSongs: LX.Music.MusicInfo[]
  // 收藏歌单 id（按收藏顺序，空闲缓存/分轨时排在最后）
  favoriteIds: string[]
  // 当前在线（正在当作话筒）的手机
  phoneMics: LX.Ktv.PhoneMicInfo[]
  // Let's Encrypt 证书申请/续期进度
  acmeProgress: LX.Ktv.AcmeProgress
}>({
  status: {
    status: false,
    message: '',
    port: '',
    bindLan: false,
    address: [],
    hostName: '',
    url: '',
    fixedUrl: '',
    screenUrl: '',
    certUrl: '',
    certQr: '',
    caFingerprint: '',
    certMode: 'selfsigned',
    certFingerprint: '',
    certSubject: '',
    certIssuer: '',
    certValidTo: 0,
    certNames: '',
    certWarning: '',
    qr: '',
    ticketExpireAt: 0,
    screenApkUrl: '',
    screenApkSize: 0,
    screenApkAt: 0,
  },
  session: null,
  diagnose: null,
  diagnosing: false,
  notice: '',
  hostPlaying: false,
  cachedSongs: [],
  favoriteIds: [],
  phoneMics: [],
  acmeProgress: {
    status: 'idle',
    stage: 'idle',
    message: '',
    percent: 0,
    domain: '',
    challenge: '',
    dnsRecordName: '',
    dnsRecordValue: '',
    waitingDns: false,
    error: '',
    updatedAt: 0,
  },
})
