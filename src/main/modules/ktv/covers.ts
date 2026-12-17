import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import * as stems from './stems'

// 歌曲封面缓存：与歌曲音频、伴奏、歌词同放在「歌名 - 歌手」文件夹内，文件名为 封面.<ext>
const COVER_FILE_PREFIX = '封面'
const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
}
const inflight = new Map<string, Promise<string>>()

const getLegacyCoverDir = () => {
  const dataPath = (global as any).lxDataPath
  if (!dataPath) return ''
  return path.join(dataPath, 'ktv', 'cache', 'covers')
}

const isImageBuffer = (buf: Buffer) => {
  if (buf.length < 12) return false
  // JPEG
  if (buf[0] == 0xff && buf[1] == 0xd8) return true
  // PNG
  if (buf[0] == 0x89 && buf[1] == 0x50 && buf[2] == 0x4e && buf[3] == 0x47) return true
  // GIF
  if (buf.toString('ascii', 0, 3) == 'GIF') return true
  // WebP
  if (buf.toString('ascii', 0, 4) == 'RIFF' && buf.toString('ascii', 8, 12) == 'WEBP') return true
  return false
}

const getExtByContentType = (type: string) => {
  const lower = type.toLowerCase()
  if (lower.includes('png')) return 'png'
  if (lower.includes('webp')) return 'webp'
  if (lower.includes('gif')) return 'gif'
  return 'jpg'
}

const getExtByBuffer = (buf: Buffer, contentType: string) => {
  if (buf[0] == 0xff && buf[1] == 0xd8) return 'jpg'
  if (buf[0] == 0x89 && buf[1] == 0x50 && buf[2] == 0x4e && buf[3] == 0x47) return 'png'
  if (buf.toString('ascii', 0, 3) == 'GIF') return 'gif'
  if (buf.toString('ascii', 0, 4) == 'RIFF' && buf.toString('ascii', 8, 12) == 'WEBP') return 'webp'
  return getExtByContentType(contentType)
}

// 已缓存封面的访问地址（相对路径，无缓存时返回空字符串）
export const getCachedCoverUrl = (musicInfo: LX.Music.MusicInfo | null | undefined): string => {
  const target = stems.getSongCacheTarget(musicInfo)
  if (!target?.meta.coverFile) return ''
  try {
    const stat = fs.statSync(path.join(target.dir, target.meta.coverFile))
    if (!stat.isFile() || stat.size <= 0) return ''
  } catch {
    return ''
  }
  return `/ktv/cover/${target.key}`
}

export const resolveCoverFile = (key: string): { file: string, type: string } | null => {
  const target = stems.getSongCacheTargetByKey(key)
  if (!target?.meta.coverFile) return null
  const file = path.join(target.dir, target.meta.coverFile)
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size <= 0) return null
    const ext = path.extname(file).slice(1).toLowerCase()
    return { file, type: target.meta.coverType ?? MIME_BY_EXT[ext] ?? 'image/jpeg' }
  } catch {
    return null
  }
}

// 下载并缓存封面到歌曲文件夹，返回缓存访问地址；已缓存或下载失败返回对应结果/空字符串
export const ensureCover = async(
  musicInfo: LX.Music.MusicInfo | null | undefined,
  remoteUrl: string | null | undefined,
): Promise<string> => {
  if (!musicInfo?.id) return ''
  const cachedUrl = getCachedCoverUrl(musicInfo)
  if (cachedUrl) return cachedUrl
  const url = String(remoteUrl ?? '').trim()
  if (!url) return ''
  const key = stems.getSongCacheKey(musicInfo)
  if (!key) return ''
  const existing = inflight.get(key)
  if (existing) return await existing
  const task = (async(): Promise<string> => {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
      })
      if (!res.ok) return ''
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length < 128 || buf.length > 10 * 1024 * 1024 || !isImageBuffer(buf)) return ''
      const contentType = res.headers.get('content-type') ?? ''
      const ext = getExtByBuffer(buf, contentType)
      const target = await stems.ensureSongCacheTarget(musicInfo)
      if (!target) return ''
      const fileName = `${COVER_FILE_PREFIX}.${ext}`
      const filePath = path.join(target.dir, fileName)
      const tmpPath = `${filePath}.download`
      await fsp.writeFile(tmpPath, buf)
      await fsp.rename(tmpPath, filePath)
      await stems.patchSongCacheMeta(target.key, {
        coverFile: fileName,
        coverSize: buf.length,
        coverType: MIME_BY_EXT[ext] ?? (contentType || 'image/jpeg'),
      })
      return `/ktv/cover/${target.key}`
    } catch {
      return ''
    }
  })()
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

// 删除单首歌曲的封面缓存
export const removeCoverCache = async(musicInfo: LX.Music.MusicInfo | null | undefined): Promise<number> => {
  const target = stems.getSongCacheTarget(musicInfo)
  if (!target?.meta.coverFile) return 0
  const filePath = path.join(target.dir, target.meta.coverFile)
  let size = 0
  try {
    size = fs.statSync(filePath).size
    await fsp.rm(filePath, { force: true })
  } catch {
    size = 0
  }
  await stems.patchSongCacheMeta(target.key, {
    coverFile: undefined,
    coverSize: undefined,
    coverType: undefined,
  })
  return size
}

// 清空旧版独立封面缓存目录（新版封面在歌曲文件夹内，随清空缓存一并删除）
export const clearCoverCache = async(): Promise<number> => {
  const dir = getLegacyCoverDir()
  if (!dir) return 0
  let freedBytes = 0
  try {
    for (const name of await fsp.readdir(dir)) {
      const filePath = path.join(dir, name)
      try {
        freedBytes += fs.statSync(filePath).size
        await fsp.rm(filePath, { force: true, recursive: true })
      } catch {}
    }
  } catch {}
  return freedBytes
}
