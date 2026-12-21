import { app, shell } from 'electron'
import { mainHandle, mainOn } from '@common/mainIpc'
import { KTV_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { handleResponse } from './bridge'
import { startServer, stopServer, getStatus, getKtvBaseUrl, getLocalRecordingBaseUrl, applyAcmeCertificateNow, sendSpectrum, sendPitch, notifyRecordingsChanged, broadcastMaxPerMember } from './server'
import { generateScreenApk, getScreenApkInfo } from './screenApk'
import { getAcmeProgress, runAcmePreflight, confirmAcmeDnsChallenge, cancelAcmeDnsChallenge } from './acme'
import { diagnose } from './diagnose'
import * as session from './session'
import * as recordings from './recordings'
import * as stems from './stems'
import * as songs from './songs'
import { clearLyricDiskCache, removeLyricDiskCache } from './lyric'
import { clearCoverCache, removeCoverCache } from './covers'

let isRegistered = false

export default () => {
  if (isRegistered) return
  isRegistered = true
  session.initPlaybackOwner()
  // 设置页修改每人限点时同步给手机/大屏
  global.lx.event_app.on('updated_config', (keys) => {
    if (keys.includes('ktv.maxPerMember')) broadcastMaxPerMember()
  })
  // 退出前落盘，确保队列/配置项与已缓存歌曲列表完整保存
  app.on('before-quit', () => {
    session.flushPersist()
    songs.flush()
  })

  mainHandle<LX.Ktv.Actions, any>(KTV_RENDERER_EVENT_NAME.action, async({ params }) => {
    switch (params.action) {
      case 'enable':
        return params.data.enable
          ? startServer(params.data.port, params.data.bindLan)
          : stopServer()
      case 'status':
        return getStatus()
      case 'session':
        return session.getSnapshot()
      case 'songs': {
        // 先取列表（会顺带加载持久化收藏），再取版本号，避免首次返回的版本号落后
        const list = songs.getAll()
        return {
          revision: songs.getRevision(),
          list,
          favoriteIds: songs.getFavorites().map(item => item.id),
        }
      }
      case 'songsRevision':
        // 顺带触发缓存文件夹存在性检查：用户在资源管理器手动删除文件夹后同步移除界面列表项
        songs.getAll()
        return songs.getRevision()
      case 'diagnose':
        return diagnose(getStatus())
      case 'queueRemove':
        return session.removeFromQueue(params.data.queueId)
      case 'queueTop':
        return session.moveToTop(params.data.queueId)
      case 'queueShuffle':
        return session.shuffleQueue()
      case 'queueClear':
        return session.clearQueue()
      case 'historyRemove':
        return session.removeHistory(params.data.historyId)
      case 'historyClear':
        return session.clearHistory()
      case 'queueAdd': {
        const result = session.addToQueue(params.data.musicInfo, params.data.requestedBy ?? '电脑端')
        if (result.ok) songs.addSong(params.data.musicInfo)
        return result
      }
      case 'queueReplace': {
        const result = session.replaceOldestAndAdd(params.data.musicInfo, params.data.requestedBy ?? '电脑端')
        if (result.ok) songs.addSong(params.data.musicInfo)
        return result
      }
      case 'control':
        return session.control(params.data.action, params.data.value)
      case 'effect':
        return session.playEffect(params.data.kind)
      case 'spectrum':
        sendSpectrum(params.data.data)
        return { ok: true }
      case 'pitch':
        sendPitch(params.data.freq, params.data.rms)
        return { ok: true }
      case 'setPlaybackOwner':
        return session.setPlaybackOwner(params.data.owner, params.data.clientId)
      case 'recording':
        return session.setRecording(params.data.start, {
          source: params.data.source,
          clientId: params.data.clientId,
        })
      case 'recordingSave': {
        const data = params.data
        const recordId = data.recordId
        if (!recordId) return { ok: false, message: '录音标识缺失' }
        if (!recordings.hasMeta(recordId) && data.musicInfo) recordings.begin(recordId, data.musicInfo, data.requestedBy)
        let saved = false
        if (data.voiceBuffer && data.voiceBuffer.byteLength > 0) {
          saved = await recordings.savePart(recordId, 'voice', Buffer.from(data.voiceBuffer), data.duration) || saved
        }
        if (data.accompanimentBuffer && data.accompanimentBuffer.byteLength > 0) {
          saved = await recordings.savePart(recordId, 'accompaniment', Buffer.from(data.accompanimentBuffer), data.duration) || saved
        }
        if (saved) notifyRecordingsChanged()
        return saved ? { ok: true, message: '录音已保存' } : { ok: false, message: '录音保存失败' }
      }
      case 'recordings':
        return { ok: true, data: await recordings.list() }
      case 'recordingsManage': {
        const list = await recordings.list()
        const info = await recordings.getInfo()
        const base = getLocalRecordingBaseUrl()
        return {
          ...info,
          count: list.length,
          list: list.map(item => ({
            ...item,
            localUrl: base ? `${base}/${encodeURIComponent(item.id)}` : '',
            localAccompanimentUrl: base && item.accompanimentUrl ? `${base}/${encodeURIComponent(item.id)}/accompaniment` : '',
          })),
        }
      }
      case 'recordingsOpenDir': {
        const dir = recordings.getDirPath()
        const err = await shell.openPath(dir)
        return err ? { ok: false, message: `打开录音文件夹失败：${err}` } : { ok: true, message: '已打开录音文件夹' }
      }
      case 'recordingRemove':
        return recordings.remove(params.data.id)
      case 'score':
        return session.applyScore(params.data)
      case 'scoreReset':
        return session.clearScore()
      case 'stemPrepare':
        return stems.prepare(params.data.musicInfo)
      case 'stemRun': {
        try {
          return await stems.run(params.data)
        } catch (err: any) {
          // 取消属于正常流程，返回结果而非抛错，避免 Electron 记录 IPC 处理错误
          if (err?.message === '分轨任务已取消') return { status: 'canceled' }
          throw err
        }
      }
      case 'stemCheck':
        return stems.checkCachedStems(params.data.musicInfos)
      case 'stemCancel':
        stems.cancelActive()
        return { ok: true }
      case 'cacheCheck':
        return stems.getCacheStatus(params.data.musicInfos)
      case 'writeAudioCache':
        return await stems.writeAudioCache(params.data.musicInfo, Buffer.from(params.data.buffer), params.data.mime)
      case 'cachedAudioUrl':
        return stems.getCachedAudioUrl(params.data.musicInfo)
      case 'stemProgress':
        return session.setStemProgress(params.data.stems, params.data.ready)
      case 'cacheInfo':
        return await stems.getCacheInfo()
      case 'cacheOpen':
        return await stems.openCacheDir()
      case 'cacheSetMax':
        return await stems.setCacheMax(params.data.maxGb)
      case 'cacheClear': {
        // 歌曲缓存、伴奏缓存与歌词/封面缓存一起清空（收藏保留在缓存列表中）
        const result = await stems.clearCache()
        const lyricBytes = await clearLyricDiskCache()
        const coverBytes = await clearCoverCache()
        songs.clearCache()
        songs.flush()
        return {
          ...result,
          freedBytes: (result.freedBytes ?? 0) + lyricBytes + coverBytes,
          info: await stems.getCacheInfo(),
        }
      }
      case 'cacheRemove': {
        const musicInfo = params.data?.musicInfo
        if (!musicInfo?.id) return { ok: false, message: '歌曲信息不完整' }
        await stems.removeCachedByMusicInfo(musicInfo)
        await removeCoverCache(musicInfo)
        await removeLyricDiskCache(musicInfo)
        songs.removeSong(musicInfo.id)
        songs.flush()
        return { ok: true, message: `已删除缓存：${musicInfo.name || '未知歌曲'}`, info: await stems.getCacheInfo() }
      }
      case 'screenApkGenerate': {
        const current = getStatus()
        if (!current.status) return { ok: false, message: 'K歌服务未启动，无法生成大屏 APK' }
        return generateScreenApk({
          screenUrl: current.screenUrl,
          hostName: current.hostName,
          baseUrl: getKtvBaseUrl(),
        })
      }
      case 'screenApkInfo': {
        const current = getStatus()
        if (!current.status) return null
        return getScreenApkInfo(getKtvBaseUrl())
      }
      case 'acmeProgress':
        return getAcmeProgress()
      case 'acmeApply':
        return await applyAcmeCertificateNow()
      case 'acmePreflight': {
        const rawHost = String(global.lx.appSetting?.['ktv.publicHost'] ?? '').trim()
        const email = String(global.lx.appSetting?.['ktv.acmeEmail'] ?? '').trim()
        const portRaw = Number(global.lx.appSetting?.['ktv.acmeHttpPort'])
        const httpPort = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : 80
        const challengeType = global.lx.appSetting?.['ktv.acmeChallengeType'] === 'dns-01' ? 'dns-01' : 'http-01'
        return await runAcmePreflight({ publicHost: rawHost, email, httpPort, challengeType })
      }
      case 'acmeDnsContinue':
        return confirmAcmeDnsChallenge()
      case 'acmeDnsCancel':
        return cancelAcmeDnsChallenge()
    }
  })

  mainHandle<LX.Ktv.BridgeResponse>(KTV_RENDERER_EVENT_NAME.response, async({ params }) => {
    handleResponse(params)
  })

  mainOn(KTV_RENDERER_EVENT_NAME.ended, () => {
    session.handleEnded()
  })

  // 播放状态镜像进 K歌 会话，避免渲染进程额外上报
  global.lx.event_app.on('player_status', session.handlePlayerStatus)
}
