<template>
  <div :class="$style.ktv">
    <div :class="$style.header">
      <h2 :class="$style.title">{{ $t('ktv') }}</h2>
      <div :class="$style.headerActions">
        <span v-if="copyTip" :class="$style.headerTip">{{ copyTip }}</span>
        <base-btn v-if="ktv.status.status" min @click="handleDiagnose">自检</base-btn>
        <base-btn min @click="refreshStatus">刷新二维码</base-btn>
      </div>
    </div>

    <div v-if="!appSetting['ktv.enable']" :class="$style.empty">
      <p>K歌服务未开启</p>
      <base-btn @click="openSetting">去设置里开启</base-btn>
    </div>

    <div v-else-if="!ktv.status.status" :class="$style.empty">
      <p>K歌服务未启动</p>
      <p v-if="ktv.status.message" :class="$style.error">{{ ktv.status.message }}</p>
      <template v-if="appSetting['ktv.httpsCertMode'] === 'acme' && ktv.acmeProgress.status !== 'idle'">
        <p>Let's Encrypt 证书申请（{{ ktv.acmeProgress.percent }}%）：{{ ktv.acmeProgress.message || '等待申请…' }}</p>
        <p v-if="ktv.acmeProgress.error" :class="$style.error">失败原因：{{ ktv.acmeProgress.error }}</p>
      </template>
      <base-btn @click="refreshStatus">重试</base-btn>
    </div>

    <div v-else :class="$style.body">
      <div :class="$style.left">
        <div :class="$style.card">
          <p :class="$style.cardTitle">手机扫码或输入地址点歌（HTTPS）</p>
          <img :class="$style.qr" :src="ktv.status.qr" alt="KTV QR" />
          <p :class="$style.url">{{ ktv.status.fixedUrl }}</p>
          <p :class="$style.tip">同一网络下（局域网或公网），手机浏览器打开上方地址就能进入；建议收藏，以后不用再扫码。<span v-show="ktv.status.certMode === 'selfsigned'">首次使用手机麦克风录音前，请先扫描下方二维码安装并信任本地证书。</span><span v-show="ktv.status.certMode !== 'selfsigned'">公网访问请确认域名与证书一致。</span></p>
          <div :class="$style.screenActions">
            <base-btn min @click="copyFixedUrl">复制点歌地址</base-btn>
          </div>
          <p v-if="fixedCopyTip" :class="$style.copyTip">{{ fixedCopyTip }}</p>
        </div>

        <div :class="$style.card">
          <p :class="$style.cardTitle">{{ ktv.status.certMode === 'acme' ? "手机录音 · Let's Encrypt 证书" : ktv.status.certMode === 'custom' ? '手机录音 · 自定义 HTTPS 证书' : '手机录音 · 安装证书' }}</p>
          <p v-if="ktv.status.certMode === 'acme' && ktv.acmeProgress.status === 'running'" :class="$style.tip">正在申请/续期 Let's Encrypt 证书（{{ ktv.acmeProgress.percent }}%）：{{ ktv.acmeProgress.message }}</p>
          <div v-show="ktv.status.certMode !== 'selfsigned'">
            <p :class="$style.tip">{{ ktv.status.certMode === 'acme' ? "当前使用 Let's Encrypt 自动申请的证书，手机无需安装本地 CA；请通过 https:// 开头且与证书域名一致的公网地址访问。" : '当前使用自定义证书，手机无需安装本地 CA；请通过 https:// 开头且与证书域名一致的公网地址访问（需完成端口映射或反向代理）。' }}</p>
            <p :class="$style.url">{{ ktv.status.certSubject }}</p>
            <p :class="$style.tip">颁发者：{{ ktv.status.certIssuer || '-' }}</p>
            <p :class="$style.tip">有效期至：{{ formatCertDate(ktv.status.certValidTo) }}</p>
            <p v-if="ktv.status.certNames" :class="$style.fingerprint">证书覆盖：{{ ktv.status.certNames }}</p>
            <p v-if="ktv.status.certFingerprint" :class="$style.fingerprint">证书指纹（SHA-256）：{{ ktv.status.certFingerprint }}</p>
            <p v-if="ktv.status.certWarning" :class="$style.error">{{ ktv.status.certWarning }}</p>
          </div>
          <div v-show="ktv.status.certMode === 'selfsigned'">
            <img v-if="ktv.status.certQr" :class="$style.qrSmall" :src="ktv.status.certQr" alt="证书安装 QR" />
            <p :class="$style.tip">手机浏览器只在 HTTPS 安全连接下允许使用麦克风。用手机扫这个码，按页面提示安装并信任「LX Music KTV」本地证书，再打开上面的点歌地址即可</p>
            <p :class="$style.url">{{ ktv.status.certUrl }}</p>
            <div :class="$style.screenActions">
              <base-btn min outline @click="copyCertUrl">复制证书页地址</base-btn>
            </div>
            <p v-if="certCopyTip" :class="$style.copyTip">{{ certCopyTip }}</p>
            <p v-if="ktv.status.caFingerprint" :class="$style.fingerprint">CA 证书指纹（SHA-256）：{{ ktv.status.caFingerprint }}</p>
            <p v-if="ktv.status.certWarning" :class="$style.error">{{ ktv.status.certWarning }}</p>
          </div>
        </div>

        <div :class="$style.card">
          <p :class="$style.cardTitle">电视 / 投影大屏</p>
          <p :class="$style.tip">在电视或投影仪的浏览器里打开下面地址，就能看到逐字歌词和待机二维码</p>
          <p :class="$style.url">{{ ktv.status.screenUrl }}</p>
          <div :class="$style.screenActions">
            <base-btn min @click="copyScreenUrl">复制投屏地址</base-btn>
            <base-btn min outline @click="openScreen">在新窗口预览</base-btn>
            <base-btn min outline :disabled="apkGenerating" @click="generateScreenApk">{{ apkGenerating ? '生成中…' : '生成大屏APK' }}</base-btn>
          </div>
          <p :class="$style.tip">大屏 APK 为安卓电视 / 投影盒子安装包，只内置当前连接信息，安装后打开即进入当前大屏页面</p>
          <p v-if="apkTip" :class="$style.copyTip">{{ apkTip }}</p>
          <template v-if="screenApkUrl">
            <p :class="$style.url">{{ screenApkUrl }}</p>
            <div :class="$style.screenActions">
              <base-btn min outline @click="copyScreenApkUrl">复制下载地址</base-btn>
            </div>
            <p v-if="apkCopyTip" :class="$style.copyTip">{{ apkCopyTip }}</p>
          </template>
        </div>
      </div>

      <div :class="$style.right">
        <div :class="$style.card">
          <p :class="$style.cardTitle">正在演唱</p>
          <template v-if="nowPlaying">
            <p :class="$style.songName">
              {{ nowPlaying.musicInfo.name }}
              <span v-if="hasStem(nowPlaying.musicInfo)" :class="$style.stemReady">有伴奏</span>
            </p>
            <p :class="$style.singer">{{ nowPlaying.musicInfo.singer }}</p>
            <p :class="$style.by">点歌：{{ nowPlaying.requestedBy }}</p>
            <p v-if="nextSong" :class="$style.next">下一首：{{ nextSong.musicInfo.name }}<template v-if="nextSong.musicInfo.singer"> · {{ nextSong.musicInfo.singer }}</template></p>
            <div :class="$style.progressBar">
              <div :class="$style.progressInner" :style="{ width: progressPercent }" />
            </div>
            <p :class="$style.time">{{ formatTime(state.progress) }} / {{ formatTime(state.duration) }}</p>
            <div :class="$style.controls">
              <base-btn min @click="control('play')">播放</base-btn>
              <base-btn min @click="control('pause')">暂停</base-btn>
              <base-btn min @click="control('replay')">重唱</base-btn>
              <base-btn min @click="control('next')">切歌</base-btn>
              <base-btn min outline :title="'切换演唱声态（快捷键 V）'" @click="cycleVocalMode">{{ vocalModeText }}</base-btn>
            </div>
            <p v-if="stemTip" :class="$style.tip">{{ stemTip }}</p>
            <p v-if="ktv.session?.lastScore" :class="$style.score">上一首娱乐评分：{{ ktv.session.lastScore.score }} 分（非专业评判）</p>
            <p :class="$style.shortcutTip">快捷键：空格 播放/暂停 · ← 重唱 · → 切歌 · V 切换声态</p>
          </template>
          <p v-else :class="$style.tip">队列空闲，用手机或下方搜索点一首歌吧</p>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">电脑麦克风</p>
            <span :class="$style.channelState">现场演唱使用</span>
          </div>
          <div :class="$style.micRow">
            <span :class="$style.deviceLabel">人声音量</span>
            <input
              :class="$style.micRange"
              type="range"
              min="0"
              max="100"
              step="1"
              :value="globalMicVolumePercent"
              aria-label="人声音量"
              @input="handleGlobalMicVolumeInput"
              @change="commitGlobalMicVolume"
            />
            <span :class="$style.micValue">{{ globalMicVolumePercent }}%</span>
          </div>
          <p :class="$style.tip">现场演唱使用电脑麦克风，可在这里调节人声音量；手机麦克风仅用于录音，可在手机「录音」页选择录音来源。</p>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">软件点歌</p>
            <base-btn min outline :disabled="hotLoading" @click="loadHotSongs">{{ hotLoading ? '加载中…' : '热门歌曲' }}</base-btn>
          </div>
          <div :class="$style.searchRow">
            <base-input v-model="searchKeyword" :class="$style.searchInput" placeholder="输入歌名或歌手，回车搜索" @submit="handleSearch" />
            <base-btn min :disabled="searching" @click="handleSearch">{{ searching ? '搜索中…' : '搜索' }}</base-btn>
          </div>
          <p v-if="songTip" :class="$style.copyTip">{{ songTip }}</p>
          <ul v-if="songResults.length" :class="[$style.queue, $style.songList]">
            <li v-for="item in songResults" :key="item.id" :class="$style.queueItem">
              <span :class="$style.queueName">
                {{ item.name }}
                <span :class="$style.queueSinger"> - {{ item.singer }}</span>
              </span>
              <span v-if="hasStem(item)" :class="$style.stemReady">有伴奏</span>
              <span :class="$style.queueActions">
                <base-btn min outline @click="addSong(item)">点歌</base-btn>
                <base-btn min outline @click="addSong(item, true)">置顶</base-btn>
              </span>
            </li>
          </ul>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">缓存（歌曲 {{ cacheInfo.songCount }} 首）</p>
            <div :class="$style.cacheActions">
              <base-btn min outline @click="refreshCachedSongs">刷新</base-btn>
              <base-btn min outline @click="openCacheFolder">打开缓存文件夹</base-btn>
              <base-btn min outline @click="clearCache">清空缓存</base-btn>
            </div>
          </div>
          <div :class="$style.cacheStats">
            <span>已缓存音频 {{ cacheInfo.audioCount }} 首</span>
            <span>已有伴奏 {{ cacheInfo.stemCount }} 首</span>
            <span>占用 {{ formatBytes(cacheInfo.usedBytes) }} / 上限 {{ formatBytes(cacheInfo.maxBytes) }}</span>
          </div>
          <div v-if="cachedSongs.length" :class="$style.stemPanel">
            <p :class="$style.stemPanelText">
              <template v-if="idleActive">空闲自动处理中：已就绪 {{ cachedDone }}/{{ cachedSongs.length }} · 《{{ idleSongName }}》{{ idleStageText }}</template>
              <template v-else-if="cachedPending > 0">已就绪 {{ cachedDone }}/{{ cachedSongs.length }} 首，空闲时会自动缓存原曲并分轨剩余 {{ cachedPending }} 首</template>
              <template v-else>已缓存 {{ cachedSongs.length }} 首全部完成原曲缓存与伴奏分轨</template>
            </p>
            <div :class="$style.stemBar"><div :class="$style.stemFill" :style="{ width: overallPercent }" /></div>
          </div>
          <div :class="$style.cacheRow">
            <span :class="$style.deviceLabel">缓存上限（GB）</span>
            <base-input :model-value="cacheMaxInput" type="number" :class="$style.cacheInput" placeholder="0.5-100" @update:model-value="handleCacheMaxInput" />
          </div>
          <p v-if="cacheInfo.dir" :class="$style.cachePath" :title="cacheInfo.dir">{{ cacheInfo.dir }}</p>
          <p :class="$style.tip">只有点过的歌和收藏的歌才会缓存到这里（搜索和热门结果不会自动缓存），下次启动仍保留；空闲时自动为这些歌曲缓存原曲并生成伴奏分轨，原曲与伴奏都按「歌名 - 歌手」存放在同一缓存文件夹中。默认上限 5 GB，可调 0.5~100 GB，超出上限时自动淘汰最早生成的缓存；清空缓存会同时清空歌曲缓存、原曲音频、伴奏、歌词和封面缓存（收藏保留），也可逐条删除单首歌曲的缓存</p>
          <p v-if="cacheTip" :class="$style.copyTip">{{ cacheTip }}</p>
          <p v-if="!cachedSongs.length" :class="$style.tip">还没有缓存的歌曲</p>
          <ul v-else :class="[$style.queue, $style.cachedList]">
            <li v-for="item in cachedSongs" :key="item.id" :class="$style.queueItem">
              <span :class="$style.queueName">
                {{ item.name }}
                <span :class="$style.queueSinger"> - {{ item.singer }}</span>
              </span>
              <span v-if="hasAudio(item)" :class="$style.audioReady">已缓存</span>
              <span v-if="hasStem(item)" :class="$style.stemReady">有伴奏</span>
              <span v-else-if="queueStem(item.id).text" :class="[$style.queueStem, { [$style.queueStemError]: queueStem(item.id).error }]">{{ queueStem(item.id).text }}</span>
              <span :class="$style.queueActions">
                <base-btn min outline @click="addSong(item)">点歌</base-btn>
                <base-btn min outline @click="removeCacheSong(item)">删除</base-btn>
              </span>
            </li>
          </ul>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">录音文件（{{ recordings.length }}）</p>
            <div :class="$style.cacheActions">
              <base-btn min outline @click="refreshRecordings(false)">刷新</base-btn>
              <base-btn min outline @click="openRecordingsFolder">打开录音文件夹</base-btn>
            </div>
          </div>
          <div :class="$style.cacheStats">
            <span>共 {{ recordings.length }} 首</span>
            <span>占用 {{ formatBytes(recordingsUsedBytes) }} / 上限 {{ formatBytes(recordingsMaxBytes) }}</span>
          </div>
          <p v-if="recordingsDir" :class="$style.cachePath" :title="recordingsDir">{{ recordingsDir }}</p>
          <p :class="$style.tip">录音的人声轨与伴奏轨统一保存在上面的录音文件夹中，最多保留最近 500MB，超出后自动淘汰最早的录音；可直接在下方播放、拖动进度、切换「加伴奏」或删除。</p>
          <p v-if="recordingsTip" :class="$style.copyTip">{{ recordingsTip }}</p>
          <p v-if="!recordings.length" :class="$style.tip">还没有录音</p>
          <ul v-else :class="[$style.queue, $style.recordingList]">
            <li v-for="item in recordings" :key="item.id" :class="$style.recordingItem">
              <div :class="$style.recordingRow">
                <span :class="$style.queueName">
                  {{ item.musicInfo?.name || '未知歌曲' }}
                  <span :class="$style.queueSinger"> - {{ item.musicInfo?.singer || '未知歌手' }}</span>
                </span>
                <span :class="$style.recordingMeta">{{ formatTime(item.duration) }} · {{ formatBytes(item.size) }} · {{ formatRecordDate(item.createdAt) }}</span>
                <span :class="$style.queueActions">
                  <base-btn min :outline="!(recordingPlay.id === item.id && recordingPlay.mode === 'voice' && recordingPlay.playing)" @click="playRecording(item, false)">回放</base-btn>
                  <base-btn v-if="item.accompanimentUrl" min :outline="!(recordingPlay.id === item.id && recordingPlay.mode === 'accompaniment' && recordingPlay.playing)" @click="playRecording(item, true)">加伴奏</base-btn>
                  <base-btn min outline @click="removeRecording(item)">删除</base-btn>
                </span>
              </div>
              <div v-if="recordingPlay.id === item.id" :class="$style.recordingPlayer">
                <span :class="$style.recordingTime">{{ formatTime(recordingPlay.currentTime) }}</span>
                <input
                  :class="$style.recordingRange"
                  type="range"
                  min="0"
                  :max="recordingPlay.duration || item.duration || 0"
                  step="0.1"
                  :value="recordingPlay.currentTime"
                  aria-label="录音播放进度"
                  @input="handleRecordingSeek"
                />
                <span :class="$style.recordingTime">{{ formatTime(recordingPlay.duration || item.duration || 0) }}</span>
              </div>
            </li>
          </ul>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">发声渠道</p>
            <span :class="$style.channelState">{{ playbackOwner === 'browser' ? '仅大屏浏览器播放' : playbackOwner === 'both' ? '电脑 + 大屏同时播放' : '电脑播放' }}</span>
          </div>
          <div :class="$style.channelActions">
            <base-btn min :outline="playbackOwner !== 'desktop'" @click="setPlaybackOwner('desktop')">仅电脑</base-btn>
            <base-btn min :outline="playbackOwner !== 'both'" @click="setPlaybackOwner('both')">电脑 + 大屏</base-btn>
            <base-btn min :outline="playbackOwner !== 'browser'" @click="setPlaybackOwner('browser')">仅大屏浏览器</base-btn>
          </div>
          <div v-if="playbackOwner !== 'browser'" :class="$style.deviceRow">
            <span :class="$style.deviceLabel">电脑输出设备</span>
            <base-selection v-model="mediaDeviceId" :class="$style.deviceSelect" :list="mediaDevices" item-key="deviceId" item-name="label" @change="handleMediaDeviceChange" />
          </div>
          <p v-if="playbackOwner === 'browser'" :class="$style.channelTip">仅电视/大屏浏览器发声，手机默认不发声（可在手机遥控面板按需单独开启本机播放歌曲）。大屏浏览器若限制自动播放，大屏页会弹框提示，点击即可出声；输出设备可在设置或大屏页右上角选择。</p>
          <p v-else-if="playbackOwner === 'both'" :class="$style.channelTip">电脑与大屏浏览器同时发声，两路各自解码同一首歌，延迟最低；手机默认不发声，可在手机遥控面板单独开启本机播放歌曲。大屏浏览器若限制自动播放，大屏页会弹框提示，点击即可出声。</p>
          <p v-else :class="$style.channelTip">电脑发声由本程序通过电脑输出设备播放，大屏浏览器与手机默认不发声；手机可在遥控面板单独开启本机播放歌曲。</p>
          <p v-if="channelTip" :class="$style.copyTip">{{ channelTip }}</p>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">已点队列（{{ queue.length }}）</p>
            <div :class="$style.cacheActions">
              <base-btn v-if="queue.length > 1" min outline @click="shuffleQueue">打乱</base-btn>
              <base-btn min :outline="!onePerMember" @click="toggleOnePerMember">{{ onePerMember ? '一人一首：开' : '一人一首' }}</base-btn>
              <base-btn v-if="queue.length" min outline @click="clearQueue">清空队列</base-btn>
            </div>
          </div>
          <p v-if="!queue.length" :class="$style.tip">还没有人点歌</p>
          <ul :class="$style.queue">
            <li v-for="(item, index) in queue" :key="item.queueId" :class="$style.queueItem">
              <span :class="$style.index">{{ index + 1 }}</span>
              <span :class="$style.queueName">
                {{ item.musicInfo.name }}
                <span :class="$style.queueSinger"> - {{ item.musicInfo.singer }}</span>
              </span>
              <span v-if="hasStem(item.musicInfo)" :class="$style.stemReady">有伴奏</span>
              <span v-else-if="queueStem(item.musicInfo.id).text" :class="[$style.queueStem, { [$style.queueStemError]: queueStem(item.musicInfo.id).error }]">{{ queueStem(item.musicInfo.id).text }}</span>
              <span :class="$style.queueBy">{{ item.requestedBy }}</span>
              <span :class="$style.queueActions">
                <base-btn v-if="index > 0" min outline @click="moveTop(item)">置顶</base-btn>
                <base-btn min outline @click="remove(item)">删除</base-btn>
              </span>
            </li>
          </ul>
        </div>

        <div :class="$style.card">
          <div :class="$style.cardHead">
            <p :class="$style.cardTitle">已唱历史（最近 {{ history.length }} 首）</p>
            <base-btn v-if="history.length" min outline @click="clearHistory">清空历史</base-btn>
          </div>
          <p v-if="!history.length" :class="$style.tip">还没有唱完的歌</p>
          <ul :class="$style.queue">
            <li v-for="item in history" :key="item.historyId" :class="$style.queueItem">
              <span :class="$style.queueName">
                {{ item.musicInfo.name }}
                <span :class="$style.queueSinger"> - {{ item.musicInfo.singer }}</span>
              </span>
              <span v-if="hasStem(item.musicInfo)" :class="$style.stemReady">有伴奏</span>
              <span :class="$style.queueBy">{{ item.requestedBy }}</span>
              <span :class="$style.queueActions">
                <base-btn min outline @click="removeHistoryItem(item)">删除</base-btn>
                <base-btn min outline @click="queueAgain(item)">再来一次</base-btn>
              </span>
            </li>
          </ul>
        </div>

        <div v-if="ktv.diagnose" :class="$style.card">
          <p :class="$style.cardTitle">设备自检</p>
          <ul :class="$style.diagnose">
            <li v-for="item in ktv.diagnose.items" :key="item.id" :class="$style.diagnoseItem">
              <span :class="[$style.badge, $style['badge-' + item.status]]">{{ statusText(item.status) }}</span>
              <span :class="$style.diagnoseLabel">{{ item.label }}</span>
              <span :class="$style.diagnoseDetail">{{ item.detail }}</span>
              <span v-if="item.suggestion" :class="$style.diagnoseSuggestion">下一步：{{ item.suggestion }}</span>
            </li>
          </ul>
          <div :class="$style.diagnoseActions">
            <base-btn min @click="copyDiagnose">复制自检报告</base-btn>
            <span v-if="diagnoseTip" :class="$style.copyTip">{{ diagnoseTip }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import { computed, ref, reactive, watch, onMounted, onBeforeUnmount } from '@common/utils/vueTools'
import { appSetting, updateSetting } from '@renderer/store/setting'
import { ktv } from '@renderer/store/ktv'
import { ktvStems, ktvIdleStem, prepareKtvStems, checkStemReady, resetKtvStemCacheState } from '@renderer/core/ktv/stems'
import { searchMusic, getHotSongs, loadCachedSongs } from '@renderer/core/ktv/catalog'
import { sendKtvAction } from '@renderer/utils/ipc'
import { useRouter } from '@common/utils/vueRouter'
import { debounce } from '@common/utils'

export default {
  name: 'Ktv',
  setup() {
    const router = useRouter()
    let refreshTimer = null
    let copyTipTimer = null

    const state = computed(() => ktv.session?.state ?? {
      status: 'stoped',
      progress: 0,
      duration: 0,
      media: null,
      volume: 0,
      mute: false,
    })
    const nowPlaying = computed(() => ktv.session?.nowPlaying ?? null)
    const globalMicVolumePercent = ref(Math.round(Math.min(1, Math.max(0, ktv.session?.micVolume ?? 1)) * 100))
    watch(() => ktv.session?.micVolume, (value) => {
      if (typeof value !== 'number') return
      globalMicVolumePercent.value = Math.round(Math.min(1, Math.max(0, value)) * 100)
    })
    const handleGlobalMicVolumeInput = (event) => {
      globalMicVolumePercent.value = Math.min(100, Math.max(0, Math.round(Number(event.target.value) || 0)))
    }
    const commitGlobalMicVolume = (event) => {
      const value = Math.min(100, Math.max(0, Math.round(Number(event.target?.value ?? globalMicVolumePercent.value) || 0)))
      globalMicVolumePercent.value = value
      void sendKtvAction('control', { action: 'micVolume', value: value / 100 }).catch(() => {})
    }
    const queue = computed(() => ktv.session?.queue ?? [])
    const history = computed(() => ktv.session?.history ?? [])
    const nextSong = computed(() => queue.value[0] ?? null)
    const cachedSongs = computed(() => ktv.cachedSongs)
    const hasStem = (musicInfo) => !!(musicInfo?.id && ktvStems.readyBySongId[musicInfo.id])
    const hasAudio = (musicInfo) => !!(musicInfo?.id && ktvStems.audioReadyBySongId[musicInfo.id])
    const cachedDone = computed(() => cachedSongs.value.filter(item => hasStem(item) && hasAudio(item)).length)
    const cachedPending = computed(() => cachedSongs.value.length - cachedDone.value)
    const idleActive = computed(() => ktvIdleStem.active && !!ktvIdleStem.currentId)
    const idleSongName = computed(() => {
      if (!ktvIdleStem.currentName) return ''
      return ktvIdleStem.currentSinger ? `${ktvIdleStem.currentName} - ${ktvIdleStem.currentSinger}` : ktvIdleStem.currentName
    })
    const idleStageText = computed(() => {
      const percent = Math.round(Math.min(1, Math.max(0, ktvIdleStem.percent || 0)) * 100)
      switch (ktvIdleStem.status) {
        case 'caching': return ` 正在缓存原曲 ${percent}%`
        case 'downloading-model': return ` 下载分轨模型 ${percent}%`
        case 'decoding': return ' 正在解码音频，准备分轨…'
        case 'processing': return ` 伴奏分轨中 ${percent}%`
        case 'preparing': return ' 正在准备分轨…'
        case 'error': return ` 处理失败：${ktvIdleStem.message || '请稍后重试'}`
        default: return ' 处理中…'
      }
    })
    const overallPercent = computed(() => {
      const total = cachedSongs.value.length
      if (!total) return '0%'
      let done = cachedDone.value
      if (idleActive.value) {
        const state = ktvStems.bySongId[ktvIdleStem.currentId]
        if (state && state.status != 'idle' && state.status != 'ready' && state.status != 'error') {
          done += Math.min(1, Math.max(0, state.progress || 0))
        }
      }
      return `${Math.min(100, done / total * 100).toFixed(1)}%`
    })
    const refreshCachedSongs = async() => {
      try {
        const list = await loadCachedSongs()
        void checkStemReady(list)
        void refreshCacheInfo()
      } catch (err) {
        showSongTip(err?.message || '读取已缓存歌曲失败')
      }
    }
    // 统一缓存：占用统计、上限设置、打开缓存文件夹、清空歌曲与伴奏缓存
    const cacheInfo = ref({ dir: '', usedBytes: 0, maxBytes: 0, songCount: 0, stemCount: 0, audioCount: 0 })
    const cacheMaxInput = ref(String(appSetting['ktv.cacheMaxSize'] ?? 5))
    const cacheTip = ref('')
    let cacheTipTimer = null
    const showCacheTip = (text) => {
      cacheTip.value = text || ''
      if (cacheTipTimer) clearTimeout(cacheTipTimer)
      if (!text) return
      cacheTipTimer = setTimeout(() => {
        cacheTip.value = ''
      }, 4000)
    }
    const formatBytes = (bytes) => {
      const num = Number(bytes) || 0
      if (num >= 1024 ** 3) return `${(num / 1024 ** 3).toFixed(2)} GB`
      if (num >= 1024 ** 2) return `${(num / 1024 ** 2).toFixed(1)} MB`
      if (num >= 1024) return `${(num / 1024).toFixed(1)} KB`
      return `${num} B`
    }
    const refreshCacheInfo = async() => {
      try {
        const info = await sendKtvAction('cacheInfo')
        if (info) cacheInfo.value = info
      } catch {}
    }
    const openCacheFolder = async() => {
      try {
        const result = await sendKtvAction('cacheOpen')
        if (result && result.ok === false) showCacheTip(result.message || '打开缓存文件夹失败')
      } catch (err) {
        showCacheTip(err?.message || '打开缓存文件夹失败')
      }
    }
    const applyCacheMax = debounce(async(value) => {
      const num = Number(value)
      if (!String(value ?? '').trim() || !Number.isFinite(num)) return
      try {
        const result = await sendKtvAction('cacheSetMax', { maxGb: num })
        if (result?.info) cacheInfo.value = result.info
        if (!result?.ok) {
          showCacheTip(result?.message || '设置缓存上限失败')
          return
        }
        showCacheTip(result.message || '缓存上限已更新')
        resetKtvStemCacheState()
        await refreshCachedSongs()
      } catch (err) {
        showCacheTip(err?.message || '设置缓存上限失败')
      }
    }, 600)
    const handleCacheMaxInput = (value) => {
      cacheMaxInput.value = String(value ?? '')
      if (!cacheMaxInput.value.trim()) return
      applyCacheMax(cacheMaxInput.value.trim())
    }
    const clearCache = async() => {
      if (!window.confirm('确定清空所有歌曲缓存和伴奏分轨缓存吗？收藏会保留，当前正在使用的伴奏可能中断，空闲时会重新分轨。')) return
      try {
        const result = await sendKtvAction('cacheClear')
        if (result?.info) cacheInfo.value = result.info
        showCacheTip(result?.message || '已清空缓存')
        resetKtvStemCacheState()
        await refreshCachedSongs()
      } catch (err) {
        showCacheTip(err?.message || '清空缓存失败')
      }
    }
    // 删除单首缓存歌曲：同时清理原曲、伴奏、歌词、封面缓存并从缓存列表移除（收藏也会取消）
    const removeCacheSong = async(item) => {
      if (!item?.id) return
      if (!window.confirm(`确定删除《${item.name || '未知歌曲'}》的缓存吗？将同时删除其原曲、伴奏、歌词和封面缓存，若已收藏也会一并取消收藏。`)) return
      try {
        const result = await sendKtvAction('cacheRemove', { musicInfo: JSON.parse(JSON.stringify(item)) })
        if (result && result.ok === false) {
          showCacheTip(result.message || '删除缓存失败')
          return
        }
        if (result?.info) cacheInfo.value = result.info
        showCacheTip(result?.message || '已删除缓存')
        resetKtvStemCacheState()
        await refreshCachedSongs()
      } catch (err) {
        showCacheTip(err?.message || '删除缓存失败')
      }
    }
    const removeHistoryItem = async(item) => {
      if (!item?.historyId) return
      try {
        const result = await sendKtvAction('historyRemove', { historyId: item.historyId })
        if (result && result.ok === false) showSongTip(result.message || '删除历史失败')
      } catch (err) {
        showSongTip(err?.message || '删除历史失败')
      }
    }
    const clearHistory = async() => {
      if (!history.value.length) return
      if (!window.confirm('确定清空所有已唱历史吗？')) return
      try {
        const result = await sendKtvAction('historyClear')
        if (result && result.ok === false) showSongTip(result.message || '清空历史失败')
      } catch (err) {
        showSongTip(err?.message || '清空历史失败')
      }
    }
    watch(() => appSetting['ktv.cacheMaxSize'], val => {
      if (val == null) return
      if (String(val) != cacheMaxInput.value) cacheMaxInput.value = String(val)
    })
    watch(() => Object.values(ktvStems.readyBySongId).filter(Boolean).length, () => {
      void refreshCacheInfo()
    })
    watch(() => Object.values(ktvStems.audioReadyBySongId).filter(Boolean).length, () => {
      void refreshCacheInfo()
    })
    const copyTip = ref('')
    const fixedCopyTip = ref('')
    const certCopyTip = ref('')
    const diagnoseTip = ref('')
    // 桌面端点歌：搜索结果只写入 KTV 队列，不直接操作普通播放器
    const searchKeyword = ref('')
    const searching = ref(false)
    const hotLoading = ref(false)
    const songResults = ref([])
    const songTip = ref('')
    let songTipTimer = null
    const showSongTip = (text) => {
      songTip.value = text || ''
      if (songTipTimer) clearTimeout(songTipTimer)
      if (!text) return
      songTipTimer = setTimeout(() => {
        songTip.value = ''
      }, 3000)
    }
    const handleSearch = async() => {
      const keyword = String(searchKeyword.value || '').trim()
      if (!keyword) {
        showSongTip('请输入歌名或歌手')
        return
      }
      if (searching.value) return
      searching.value = true
      try {
        const list = await searchMusic(keyword)
        songResults.value = list
        showSongTip(list.length ? `找到 ${list.length} 首，点击点歌加入队列` : '没有找到相关歌曲')
      } catch (err) {
        showSongTip(err?.message || '搜索失败，请稍后重试')
      } finally {
        searching.value = false
      }
    }
    const loadHotSongs = async() => {
      if (hotLoading.value) return
      hotLoading.value = true
      try {
        const list = await getHotSongs()
        songResults.value = list
        showSongTip(list.length ? `热门推荐 ${list.length} 首` : '热门榜暂时没有歌曲')
      } catch (err) {
        showSongTip(err?.message || '热门歌曲加载失败')
      } finally {
        hotLoading.value = false
      }
    }
    const addSong = async(item, top = false) => {
      try {
        const result = await sendKtvAction('queueAdd', {
          musicInfo: JSON.parse(JSON.stringify(item)),
          requestedBy: '电脑端',
        })
        if (!result || result.ok === false) {
          showSongTip(result?.message || '点歌失败')
          return
        }
        void refreshCachedSongs()
        if (top && result.queueId) {
          const topResult = await sendKtvAction('queueTop', { queueId: result.queueId })
          if (topResult && topResult.ok === false) {
            showSongTip(topResult.message || '置顶失败')
            return
          }
          showSongTip(result.duplicated ? '已在队列中，已置顶' : `已点歌并置顶：${item.name}`)
          return
        }
        showSongTip(result.duplicated ? (result.message || '这首歌已经在队列里了') : `已加入队列：${item.name}`)
      } catch (err) {
        showSongTip(err?.message || '点歌失败')
      }
    }
    watch(songResults, list => {
      void checkStemReady(list)
    })
    watch(() => {
      const list = []
      if (ktv.session?.nowPlaying) list.push(ktv.session.nowPlaying.musicInfo)
      for (const item of ktv.session?.queue ?? []) list.push(item.musicInfo)
      for (const item of ktv.session?.history ?? []) list.push(item.musicInfo)
      return list
    }, list => {
      void checkStemReady(list)
    }, { immediate: true })
    watch(() => ktv.status.status, running => {
      if (running) void refreshCachedSongs()
    })
    const progressPercent = computed(() => {
      const duration = state.value.duration
      if (!duration) return '0%'
      const percent = Math.min(100, Math.max(0, state.value.progress / duration * 100))
      return `${percent.toFixed(1)}%`
    })

    const playbackOwner = computed(() => ktv.session?.playbackOwner ?? 'desktop')
    const channelTip = ref('')
    const setPlaybackOwner = (owner) => {
      if (playbackOwner.value === owner) return
      void sendKtvAction('setPlaybackOwner', { owner }).then(result => {
        if (result && result.ok === false) {
          channelTip.value = result.message || '切换发声渠道失败'
          return
        }
        if (owner === 'browser') {
          channelTip.value = '已切换为仅大屏浏览器发声：请确保大屏页已打开并点击解锁声音'
        } else if (owner === 'both') {
          channelTip.value = '已切换为电脑 + 大屏同时发声：两路各自播放同一首歌，延迟最低'
        } else {
          channelTip.value = '已切换为电脑发声'
        }
      }).catch(err => {
        channelTip.value = err?.message || '切换发声渠道失败'
      })
    }

    // 电脑输出设备列表与当前选择
    const mediaDevices = ref([])
    const mediaDeviceId = ref(appSetting['player.mediaDeviceId'] || 'default')
    const loadMediaDevices = async() => {
      let list = []
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        list = devices
          .filter(device => device.kind === 'audiooutput')
          .map((device, index) => ({
            deviceId: device.deviceId,
            label: device.label || (device.deviceId === 'default' ? '系统默认' : `输出设备 ${index + 1}`),
          }))
      } catch {}
      if (!list.some(item => item.deviceId === 'default')) list.unshift({ deviceId: 'default', label: '系统默认' })
      const current = appSetting['player.mediaDeviceId']
      if (current && !list.some(item => item.deviceId === current)) list.push({ deviceId: current, label: '当前设备（可能已断开）' })
      mediaDevices.value = list
    }
    void loadMediaDevices()
    navigator.mediaDevices?.addEventListener('devicechange', loadMediaDevices)
    watch(() => appSetting['player.mediaDeviceId'], val => {
      mediaDeviceId.value = val
    })
    const handleMediaDeviceChange = () => {
      updateSetting({ 'player.mediaDeviceId': mediaDeviceId.value })
      channelTip.value = '已切换电脑输出设备'
    }

    const refreshStatus = () => {
      void sendKtvAction('status').then(status => {
        Object.assign(ktv.status, status)
      })
    }
    const refreshSession = () => {
      void sendKtvAction('session').then(session => {
        ktv.session = session
      })
    }
    const openSetting = () => {
      void router.push({ path: '/setting', query: { name: 'SettingKTV' } })
    }
    const showTip = (text) => {
      copyTip.value = text || ''
      if (copyTipTimer) clearTimeout(copyTipTimer)
      if (!text) return
      copyTipTimer = setTimeout(() => {
        copyTip.value = ''
      }, 3000)
    }
    const control = (action) => {
      void sendKtvAction('control', { action }).then(result => {
        if (result && result.ok === false && result.message) showTip(result.message)
      }).catch(err => {
        showTip(err?.message || '操作失败')
      })
    }
    // 演唱声态：原唱 → 伴唱 → 导唱 循环切换（G4 大屏/键盘切伴奏的桌面等价入口）
    const vocalModeText = computed(() => {
      switch (ktv.session?.vocalMode) {
        case 'original': return '原唱'
        case 'guide': return '导唱'
        default: return '伴唱'
      }
    })
    const cycleVocalMode = () => {
      const current = ktv.session?.vocalMode ?? 'cut'
      const order = ['original', 'cut', 'guide']
      const next = order[(order.indexOf(current) + 1) % order.length]
      void sendKtvAction('control', { action: 'vocalMode', value: next })
      if (next != 'original') {
        const musicInfo = nowPlaying.value?.musicInfo
        if (musicInfo) void prepareKtvStems(musicInfo, 0)
      }
    }
    const queueStem = (musicId) => {
      const stem = ktvStems.bySongId[musicId]
      if (!stem || stem.status == 'idle' || stem.status == 'ready') return { text: '', error: false }
      const percent = Math.round(Math.min(1, Math.max(0, stem.progress || 0)) * 100)
      switch (stem.status) {
        case 'downloading-model':
          return { text: `伴奏模型下载中 ${percent}%`, error: false }
        case 'caching':
          return { text: `正在缓存原曲 ${percent}%`, error: false }
        case 'processing':
          return { text: `伴奏分轨处理中 ${percent}%`, error: false }
        case 'decoding':
          return { text: '正在解码音频，准备分轨…', error: false }
        case 'error':
          return { text: `伴奏分轨失败：${stem.message ?? '请稍后重试'}`, error: true }
        default:
          return { text: '伴奏分轨准备中…', error: false }
      }
    }
    const stemTip = computed(() => {
      const song = nowPlaying.value?.musicInfo
      const mode = ktv.session?.vocalMode ?? 'original'
      if (!song || mode == 'original') return ''
      const stem = ktvStems.bySongId[song.id]
      if (!stem) return '伴奏分轨准备中…'
      switch (stem.status) {
        case 'ready': return ''
        case 'downloading-model': return `首次使用，正在下载分轨模型 ${Math.round(stem.progress * 100)}%`
        case 'processing': return `伴奏分轨处理中 ${Math.round(stem.progress * 100)}%`
        case 'decoding': return '正在解码音频，准备分轨…'
        case 'error': return `伴奏分轨失败：${stem.message ?? '请稍后重试'}`
        default: return '伴奏分轨准备中…'
      }
    })
    // 本地键盘操作：仅当 K歌页面挂载时生效，不注册全局热键；mod+ 组合键交给全局热键处理
    const handleKeydown = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const tag = event.target?.tagName
      if (tag == 'INPUT' || tag == 'TEXTAREA' || tag == 'SELECT') return
      let action = ''
      switch (event.code) {
        case 'Space':
          if (tag == 'BUTTON') return
          action = state.value.status == 'playing' ? 'pause' : 'play'
          break
        case 'ArrowRight': action = 'next'; break
        case 'ArrowLeft':
        case 'Enter': action = 'replay'; break
        case 'KeyV': cycleVocalMode(); return
        default: return
      }
      event.preventDefault()
      control(action)
    }
    const moveTop = (item) => {
      void sendKtvAction('queueTop', { queueId: item.queueId }).then(result => {
        if (result && result.ok === false) showTip(result.message || '置顶失败')
      })
    }
    const remove = (item) => {
      void sendKtvAction('queueRemove', { queueId: item.queueId }).then(result => {
        if (result && result.ok === false) showTip(result.message || '删除失败')
      })
    }
    const clearQueue = () => {
      void sendKtvAction('queueClear').then(result => {
        showTip(result?.message ?? '')
      })
    }
    const onePerMember = computed(() => Number(appSetting['ktv.maxPerMember']) === 1)
    const shuffleQueue = () => {
      void sendKtvAction('queueShuffle').then(result => {
        showTip(result?.message ?? '')
      })
    }
    const toggleOnePerMember = () => {
      const enabled = !onePerMember.value
      updateSetting({ 'ktv.maxPerMember': enabled ? 1 : 0 })
      showTip(enabled ? '已开启一人一首：每人最多同时点 1 首' : '已关闭一人一首')
    }
    const queueAgain = (item) => {
      void sendKtvAction('queueAdd', { musicInfo: JSON.parse(JSON.stringify(item.musicInfo)), requestedBy: item.requestedBy }).then(result => {
        showTip(result?.message ?? '')
      })
    }
    const copyFixedUrl = async() => {
      try {
        await navigator.clipboard.writeText(ktv.status.fixedUrl)
        fixedCopyTip.value = '点歌地址已复制，手机收藏后长期可用'
      } catch {
        fixedCopyTip.value = '复制失败，请手动选择地址复制'
      }
    }
    const copyCertUrl = async() => {
      try {
        await navigator.clipboard.writeText(ktv.status.certUrl)
        certCopyTip.value = '证书安装页地址已复制'
      } catch {
        certCopyTip.value = '复制失败，请手动选择地址复制'
      }
    }
    const copyScreenUrl = async() => {
      try {
        await navigator.clipboard.writeText(ktv.status.screenUrl)
        copyTip.value = '投屏地址已复制'
      } catch {
        copyTip.value = '复制失败，请手动选择地址复制'
      }
    }
    const openScreen = () => {
      window.open(ktv.status.screenUrl, '_blank')
    }
    // 生成内置当前连接信息的大屏 APK，并展示下载地址
    const apkGenerating = ref(false)
    const apkTip = ref('')
    const apkCopyTip = ref('')
    const screenApkUrl = computed(() => ktv.status.screenApkUrl || '')
    const generateScreenApk = async() => {
      if (apkGenerating.value) return
      apkGenerating.value = true
      apkTip.value = ''
      apkCopyTip.value = ''
      try {
        const result = await sendKtvAction('screenApkGenerate')
        if (!result || result.ok === false) {
          apkTip.value = result?.message || '生成大屏 APK 失败'
          return
        }
        if (result.data) {
          ktv.status.screenApkUrl = result.data.url || ''
          ktv.status.screenApkSize = result.data.size || 0
          ktv.status.screenApkAt = result.data.at || 0
        }
        apkTip.value = '大屏 APK 已生成，在电视或手机浏览器打开下方下载地址安装即可'
      } catch (err) {
        apkTip.value = err?.message || '生成大屏 APK 失败'
      } finally {
        apkGenerating.value = false
      }
    }
    const copyScreenApkUrl = async() => {
      if (!screenApkUrl.value) return
      try {
        await navigator.clipboard.writeText(screenApkUrl.value)
        apkCopyTip.value = 'APK 下载地址已复制'
      } catch {
        apkCopyTip.value = '复制失败，请手动选择地址复制'
      }
    }
    const handleDiagnose = () => {
      ktv.diagnosing = true
      void sendKtvAction('diagnose').then(result => {
        ktv.diagnose = result
      }).finally(() => {
        ktv.diagnosing = false
      })
    }
    // 诊断导出：把自检结果拼成纯文本，便于复制粘贴给家人/反馈问题时使用
    const copyDiagnose = async() => {
      if (!ktv.diagnose) return
      const lines = [`K歌设备自检 ${new Date().toLocaleString()}`]
      for (const item of ktv.diagnose.items) {
        lines.push(`[${statusText(item.status)}] ${item.label}：${item.detail}${item.suggestion ? `（下一步：${item.suggestion}）` : ''}`)
      }
      try {
        await navigator.clipboard.writeText(lines.join('\n'))
        diagnoseTip.value = '自检报告已复制'
      } catch {
        diagnoseTip.value = '复制失败，请手动记录'
      }
      setTimeout(() => {
        diagnoseTip.value = ''
      }, 3000)
    }
    const formatTime = (time) => {
      if (!time || !Number.isFinite(time)) return '00:00'
      const total = Math.max(0, Math.floor(time))
      const minute = String(Math.floor(total / 60)).padStart(2, '0')
      const second = String(total % 60).padStart(2, '0')
      return `${minute}:${second}`
    }
    const formatCertDate = (time) => {
      if (!time) return '-'
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? '-' : date.toLocaleDateString()
    }
    const formatRecordDate = (time) => {
      if (!time) return '-'
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString('zh-CN', { hour12: false })
    }
    // 录音文件管理：列表、播放（支持拖动进度与叠加伴奏）、打开文件夹、删除
    const recordings = ref([])
    const recordingsDir = ref('')
    const recordingsUsedBytes = ref(0)
    const recordingsMaxBytes = ref(0)
    const recordingsTip = ref('')
    let recordingsTipTimer = null
    const recordingPlay = reactive({ id: '', mode: '', playing: false, currentTime: 0, duration: 0 })
    let recVoiceAudio = null
    let recAccompAudio = null
    const showRecordingsTip = (text) => {
      recordingsTip.value = text || ''
      if (recordingsTipTimer) clearTimeout(recordingsTipTimer)
      recordingsTipTimer = setTimeout(() => {
        recordingsTip.value = ''
      }, 3000)
    }
    const syncRecordingProgress = () => {
      if (!recVoiceAudio || !recordingPlay.id) return
      recordingPlay.currentTime = recVoiceAudio.currentTime || 0
      const dur = recVoiceAudio.duration
      if (Number.isFinite(dur) && dur > 0) recordingPlay.duration = dur
    }
    const ensureRecordingAudios = () => {
      if (!recVoiceAudio) {
        recVoiceAudio = new Audio()
        recVoiceAudio.preload = 'auto'
        recVoiceAudio.addEventListener('loadedmetadata', syncRecordingProgress)
        recVoiceAudio.addEventListener('durationchange', syncRecordingProgress)
        recVoiceAudio.addEventListener('timeupdate', syncRecordingProgress)
        recVoiceAudio.addEventListener('ended', () => {
          if (recordingPlay.id) stopRecordingPlayer()
        })
        recVoiceAudio.addEventListener('error', () => {
          if (!recordingPlay.id) return
          stopRecordingPlayer()
          showRecordingsTip('录音播放失败')
        })
      }
      if (!recAccompAudio) {
        recAccompAudio = new Audio()
        recAccompAudio.preload = 'auto'
      }
    }
    const stopRecordingPlayer = () => {
      if (recVoiceAudio) recVoiceAudio.pause()
      if (recAccompAudio) recAccompAudio.pause()
      recordingPlay.id = ''
      recordingPlay.mode = ''
      recordingPlay.playing = false
      recordingPlay.currentTime = 0
    }
    const playRecording = async(item, withAccompaniment) => {
      if (!item?.localUrl) {
        showRecordingsTip('录音地址不可用，请确认 K歌 服务已启动')
        return
      }
      const mode = withAccompaniment && item.localAccompanimentUrl ? 'accompaniment' : 'voice'
      const same = recordingPlay.id === item.id && recordingPlay.mode === mode
      if (same && recordingPlay.playing) {
        stopRecordingPlayer()
        return
      }
      ensureRecordingAudios()
      if (same && recVoiceAudio.src) {
        try {
          await recVoiceAudio.play()
          if (recordingPlay.id !== item.id || recordingPlay.mode !== mode) return
          recordingPlay.playing = true
          if (mode === 'accompaniment' && recAccompAudio.src) {
            try { recAccompAudio.currentTime = recVoiceAudio.currentTime } catch {}
            recAccompAudio.play().catch(() => {})
          }
        } catch {
          stopRecordingPlayer()
          showRecordingsTip('录音播放失败')
        }
        return
      }
      stopRecordingPlayer()
      recordingPlay.id = item.id
      recordingPlay.mode = mode
      recordingPlay.currentTime = 0
      recordingPlay.duration = Number(item.duration) || 0
      recVoiceAudio.src = item.localUrl
      const useAccomp = mode === 'accompaniment' && !!item.localAccompanimentUrl
      if (useAccomp) {
        recAccompAudio.src = item.localAccompanimentUrl
        recAccompAudio.currentTime = 0
      } else {
        recAccompAudio.pause()
        recAccompAudio.removeAttribute('src')
      }
      try {
        const playPromise = recVoiceAudio.play()
        if (useAccomp) recAccompAudio.play().catch(() => {})
        await playPromise
        if (recordingPlay.id !== item.id || recordingPlay.mode !== mode) return
        recordingPlay.playing = true
        if (useAccomp) {
          try {
            if (Math.abs(recAccompAudio.currentTime - recVoiceAudio.currentTime) > 0.25) {
              recAccompAudio.currentTime = recVoiceAudio.currentTime
            }
          } catch {}
        }
      } catch {
        stopRecordingPlayer()
        showRecordingsTip('录音播放失败')
      }
    }
    const handleRecordingSeek = (event) => {
      const value = Math.max(0, Number(event.target?.value) || 0)
      if (recVoiceAudio) {
        try { recVoiceAudio.currentTime = value } catch {}
      }
      if (recAccompAudio && recordingPlay.mode === 'accompaniment' && recAccompAudio.src) {
        try { recAccompAudio.currentTime = value } catch {}
      }
      recordingPlay.currentTime = value
    }
    const refreshRecordings = async(silent = true) => {
      try {
        const data = await sendKtvAction('recordingsManage')
        recordsRefreshApply(data)
      } catch (err) {
        if (!silent) showRecordingsTip(err?.message || '读取录音列表失败')
      }
    }
    const recordsRefreshApply = (data) => {
      recordings.value = data?.list ?? []
      recordingsDir.value = data?.dir ?? ''
      recordingsUsedBytes.value = Number(data?.usedBytes) || 0
      recordingsMaxBytes.value = Number(data?.maxBytes) || 0
      if (recordingPlay.id && !recordings.value.some(item => item.id === recordingPlay.id)) {
        stopRecordingPlayer()
      }
    }
    const openRecordingsFolder = async() => {
      try {
        const result = await sendKtvAction('recordingsOpenDir')
        if (result && result.ok === false) showRecordingsTip(result.message || '打开录音文件夹失败')
      } catch (err) {
        showRecordingsTip(err?.message || '打开录音文件夹失败')
      }
    }
    const removeRecording = async(item) => {
      if (!item?.id) return
      if (!window.confirm(`确定删除《${item.musicInfo?.name || '未知歌曲'}》的录音吗？删掉后无法恢复。`)) return
      if (recordingPlay.id === item.id) stopRecordingPlayer()
      try {
        const result = await sendKtvAction('recordingRemove', { id: item.id })
        if (result && result.ok === false) {
          showRecordingsTip(result.message || '删除录音失败')
          return
        }
        showRecordingsTip(result?.message || '已删除')
        await refreshRecordings(true)
      } catch (err) {
        showRecordingsTip(err?.message || '删除录音失败')
      }
    }
    watch(() => ktv.session?.recording, (val, old) => {
      if (old === true && val === false) void refreshRecordings(true)
    })
    watch(() => ktv.status?.status, (val, old) => {
      if (val && !old) void refreshRecordings(true)
    })
    const statusText = (status) => {
      switch (status) {
        case 'ok': return '正常'
        case 'warn': return '注意'
        default: return '异常'
      }
    }

    const refreshAcmeProgress = () => {
      void sendKtvAction('acmeProgress').then(data => {
        if (data) Object.assign(ktv.acmeProgress, data)
      }).catch(() => {})
    }
    let acmePollTimer = null

    onMounted(() => {
      refreshStatus()
      refreshSession()
      refreshAcmeProgress()
      acmePollTimer = setInterval(() => {
        if (appSetting['ktv.httpsCertMode'] === 'acme') refreshAcmeProgress()
      }, 2000)
      void refreshCachedSongs()
      void refreshCacheInfo()
      void refreshRecordings(true)
      refreshTimer = setInterval(refreshStatus, 60000)
      window.addEventListener('keydown', handleKeydown)
    })
    onBeforeUnmount(() => {
      if (refreshTimer) clearInterval(refreshTimer)
      if (acmePollTimer) clearInterval(acmePollTimer)
      if (copyTipTimer) clearTimeout(copyTipTimer)
      if (songTipTimer) clearTimeout(songTipTimer)
      if (cacheTipTimer) clearTimeout(cacheTipTimer)
      if (recordingsTipTimer) clearTimeout(recordingsTipTimer)
      stopRecordingPlayer()
      if (recVoiceAudio) recVoiceAudio.src = ''
      if (recAccompAudio) recAccompAudio.src = ''
      window.removeEventListener('keydown', handleKeydown)
      navigator.mediaDevices?.removeEventListener('devicechange', loadMediaDevices)
    })

    return {
      appSetting,
      ktv,
      state,
      nowPlaying,
      globalMicVolumePercent,
      handleGlobalMicVolumeInput,
      commitGlobalMicVolume,
      queue,
      history,
      nextSong,
      cachedSongs,
      hasStem,
      hasAudio,
      cachedDone,
      cachedPending,
      idleActive,
      idleSongName,
      idleStageText,
      overallPercent,
      refreshCachedSongs,
      cacheInfo,
      cacheMaxInput,
      cacheTip,
      formatBytes,
      recordings,
      recordingsDir,
      recordingsUsedBytes,
      recordingsMaxBytes,
      recordingsTip,
      recordingPlay,
      formatRecordDate,
      refreshRecordings,
      openRecordingsFolder,
      playRecording,
      handleRecordingSeek,
      removeRecording,
      openCacheFolder,
      handleCacheMaxInput,
      clearCache,
      removeCacheSong,
      removeHistoryItem,
      clearHistory,
      copyTip,
      fixedCopyTip,
      certCopyTip,
      progressPercent,
      refreshStatus,
      openSetting,
      control,
      moveTop,
      remove,
      clearQueue,
      shuffleQueue,
      onePerMember,
      toggleOnePerMember,
      queueAgain,
      copyFixedUrl,
      copyCertUrl,
      copyScreenUrl,
      openScreen,
      apkGenerating,
      apkTip,
      apkCopyTip,
      screenApkUrl,
      generateScreenApk,
      copyScreenApkUrl,
      handleDiagnose,
      copyDiagnose,
      diagnoseTip,
      formatTime,
      formatCertDate,
      statusText,
      vocalModeText,
      cycleVocalMode,
      stemTip,
      queueStem,
      playbackOwner,
      channelTip,
      setPlaybackOwner,
      mediaDevices,
      mediaDeviceId,
      handleMediaDeviceChange,
      searchKeyword,
      searching,
      hotLoading,
      songResults,
      songTip,
      handleSearch,
      loadHotSongs,
      addSong,
    }
  },
}
</script>

<style lang="less" module>
.ktv {
  display: flex;
  flex-direction: column;
  height: 100%;
  padding: 16px 20px;
  box-sizing: border-box;
  overflow: hidden;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: none;
  margin-bottom: 12px;
}
.title {
  font-size: 18px;
  font-weight: 600;
}
.headerActions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.headerTip {
  font-size: 12px;
  opacity: .7;
}
.body {
  flex: auto;
  display: flex;
  gap: 16px;
  min-height: 0;
  overflow: hidden;
}
.left {
  flex: none;
  width: 260px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.right {
  flex: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: auto;
  min-width: 0;
}
.card {
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--color-primary-light-500-alpha-700);
  background-color: var(--color-primary-light-300-alpha-700);
  transition: border-color .2s ease;
}
.left .card {
  text-align: center;
}
.cardTitle {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 10px;
  opacity: .9;
}
.cardHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;

  .cardTitle {
    margin-bottom: 0;
  }
}
.searchRow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.searchInput {
  flex: auto;
  min-width: 0;
}
.songList {
  max-height: 220px;
  margin-top: 8px;
}
.next {
  margin-top: 6px;
  font-size: 12px;
  opacity: .75;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.screenActions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.qr {
  width: 210px;
  height: 210px;
  border-radius: 8px;
  background-color: #fff;
}
.qrSmall {
  width: 160px;
  height: 160px;
  border-radius: 8px;
  background-color: #fff;
}
.fingerprint {
  margin-top: 8px;
  font-size: 10px;
  line-height: 1.5;
  text-align: left;
  word-break: break-all;
  opacity: .5;
}
.url {
  margin-top: 8px;
  font-size: 12px;
  word-break: break-all;
  opacity: .75;
}
.tip {
  margin-top: 8px;
  font-size: 12px;
  opacity: .6;
}
.error {
  color: #e46;
}
.empty {
  flex: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  opacity: .85;
}
.songName {
  font-size: 20px;
  font-weight: 600;
}
.singer {
  margin-top: 4px;
  opacity: .8;
}
.by {
  margin-top: 6px;
  font-size: 12px;
  opacity: .6;
}
.progressBar {
  margin-top: 12px;
  height: 6px;
  border-radius: 3px;
  background-color: var(--color-primary-light-500-alpha-700);
  overflow: hidden;
}
.progressInner {
  height: 100%;
  border-radius: 3px;
  background-color: var(--color-primary);
  transition: width .25s linear;
}
.time {
  margin-top: 6px;
  font-size: 12px;
  opacity: .7;
  text-align: right;
}
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.score {
  display: inline-block;
  margin-top: 8px;
  padding: 2px 10px;
  border-radius: 999px;
  background-color: rgba(255, 210, 90, .12);
  color: var(--color-primary);
  font-size: 12px;
  opacity: .9;
}
.shortcutTip {
  margin-top: 8px;
  font-size: 11px;
  line-height: 1.5;
  opacity: .45;
}
.queue {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow: auto;
}
.queueItem {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 8px;
  background-color: var(--color-primary-light-400-alpha-700);
  transition: background-color .15s ease;
}

.queueItem:hover {
  background-color: var(--color-primary-light-500-alpha-700);
}
.index {
  flex: none;
  width: 22px;
  text-align: center;
  opacity: .6;
}
.queueName {
  flex: auto;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.queueSinger {
  opacity: .6;
}
.queueStem {
  flex: none;
  max-width: 170px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  color: #ffd25a;
}
.queueStemError {
  color: #ff7b7b;
}
.stemReady {
  flex: none;
  padding: 1px 7px;
  border-radius: 9px;
  border: 1px solid rgba(7, 197, 86, .45);
  background-color: rgba(7, 197, 86, .14);
  color: #22b35e;
  font-size: 11px;
  line-height: 1.5;
  font-weight: 500;
  white-space: nowrap;
}
.audioReady {
  flex: none;
  padding: 1px 7px;
  border-radius: 9px;
  border: 1px solid rgba(64, 158, 255, .4);
  background-color: rgba(64, 158, 255, .12);
  color: #4a9bf5;
  font-size: 11px;
  line-height: 1.5;
  font-weight: 500;
  white-space: nowrap;
}
.stemPanel {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background-color: var(--color-primary-light-400-alpha-700);
}
.stemPanelText {
  font-size: 12px;
  line-height: 1.5;
  opacity: .85;
}
.stemBar {
  margin-top: 6px;
  height: 5px;
  border-radius: 3px;
  background-color: var(--color-primary-light-500-alpha-700);
  overflow: hidden;
}
.stemFill {
  height: 100%;
  border-radius: 3px;
  background-color: var(--color-primary);
  transition: width .25s linear;
}
.cachedList {
  max-height: 260px;
  margin-top: 8px;
}
.recordingList {
  max-height: 320px;
  margin-top: 8px;
  overflow-y: auto;
}
.recordingItem {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background-color: var(--color-primary-light-400-alpha-700);
}
.recordingRow {
  display: flex;
  align-items: center;
  gap: 10px;
}
.recordingMeta {
  flex: none;
  font-size: 12px;
  opacity: .65;
  white-space: nowrap;
}
.recordingPlayer {
  display: flex;
  align-items: center;
  gap: 8px;
}
.recordingTime {
  flex: none;
  min-width: 38px;
  font-size: 12px;
  opacity: .75;
}
.recordingRange {
  flex: 1;
  min-width: 0;
}
.cacheActions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.cacheStats {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 13px;
  opacity: .85;
}
.cacheRow {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}
.cacheInput {
  width: 110px;
}
.cachePath {
  margin-top: 8px;
  font-size: 11px;
  opacity: .5;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.queueBy {
  flex: none;
  max-width: 120px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  opacity: .6;
}
.queueActions {
  flex: none;
  display: flex;
  gap: 6px;
}
.diagnose {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.diagnoseItem {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.badge {
  flex: none;
  padding: 1px 8px;
  border-radius: 10px;
  font-size: 12px;
  color: #fff;
}
.badge-ok {
  background-color: #07c556;
}
.badge-warn {
  background-color: #e6a23c;
}
.badge-error {
  background-color: #e46;
}
.diagnoseLabel {
  flex: none;
  font-weight: 600;
}
.diagnoseDetail {
  flex: auto;
  opacity: .8;
}
.diagnoseSuggestion {
  flex-basis: 100%;
  font-size: 12px;
  opacity: .7;
}
.diagnoseActions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}
.copyTip {
  font-size: 12px;
  opacity: .7;
}
.channelState {
  flex: none;
  font-size: 12px;
  opacity: .65;
}
.channelActions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.deviceRow {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}
.micList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}
.micRow {
  display: flex;
  align-items: center;
  gap: 10px;
}
.micName {
  flex: none;
  width: 110px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
}
.micRange {
  flex: auto;
  min-width: 0;
  accent-color: var(--color-primary);
}
.micValue {
  flex: none;
  width: 44px;
  text-align: right;
  font-size: 12px;
  opacity: .75;
}
.deviceLabel {
  flex: none;
  font-size: 12px;
  opacity: .7;
}
.deviceSelect {
  --selection-width: 220px;
}
.channelTip {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  opacity: .65;
}
</style>
