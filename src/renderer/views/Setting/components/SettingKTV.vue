<template lang="pug">
dt#ktv {{ $t('setting__ktv') }}
dd.gap-top
  div
    .p
      base-checkbox(id="setting_ktv_enable" :model-value="appSetting['ktv.enable']" :label="$t('setting__ktv_enable')" @update:model-value="updateSetting({ 'ktv.enable': $event })")
    .p.gap-top
      base-checkbox(id="setting_ktv_bind_lan" :model-value="appSetting['ktv.bindLan']" :label="$t('setting__ktv_bind_lan')" @update:model-value="updateSetting({ 'ktv.bindLan': $event })")
    .p.gap-top
      .p.small {{ $t('setting__ktv_playback_channel') }}
      div
        base-btn.gap-left(min :outline="playbackOwner !== 'desktop'" :disabled="!ktv.status.status" @click="setPlaybackOwner('desktop')") {{ $t('setting__ktv_playback_channel_desktop') }}
        base-btn.gap-left(min :outline="playbackOwner !== 'both'" :disabled="!ktv.status.status" @click="setPlaybackOwner('both')") {{ $t('setting__ktv_playback_channel_both') }}
        base-btn.gap-left(min :outline="playbackOwner !== 'browser'" :disabled="!ktv.status.status" @click="setPlaybackOwner('browser')") {{ $t('setting__ktv_playback_channel_browser') }}
      .p.small(v-if="!ktv.status.status") {{ $t('setting__ktv_playback_channel_disabled') }}
      .p.small {{ $t('setting__ktv_playback_channel_hint') }}
    .p.gap-top(v-if="playbackOwner !== 'browser'")
      .p.small {{ $t('setting__ktv_output_device') }}
      div
        base-selection.gap-left(v-model="mediaDeviceId" :class="$style.deviceSelect" :list="mediaDevices" item-key="deviceId" item-name="label" @change="handleMediaDeviceChange")
    .p.small(v-else) {{ $t('setting__ktv_browser_device_hint') }}
    .p.gap-top
      base-checkbox(id="setting_ktv_require_invite" :model-value="appSetting['ktv.requireInvite']" :label="$t('setting__ktv_require_invite')" @update:model-value="updateSetting({ 'ktv.requireInvite': $event })")
    .p.small {{ $t('setting__ktv_require_invite_tip') }}
    .p.gap-top
      base-checkbox(id="setting_ktv_countdown" :model-value="appSetting['ktv.countdown']" :label="$t('setting__ktv_countdown')" @update:model-value="updateSetting({ 'ktv.countdown': $event })")
    .p.small {{ $t('setting__ktv_countdown_tip') }}
    .p.gap-top
      base-checkbox(id="setting_ktv_scoring" :model-value="appSetting['ktv.scoring']" :label="$t('setting__ktv_scoring')" @update:model-value="updateSetting({ 'ktv.scoring': $event })")
    .p.small {{ $t('setting__ktv_scoring_tip') }}
    .p.gap-top
      .p.small {{ $t('setting__ktv_mic_device') }}
      div
        base-selection.gap-left(:class="$style.deviceSelect" :model-value="micDeviceId" :list="micDevices" item-key="deviceId" item-name="label" @change="setMicDeviceId")
    .p.small {{ $t('setting__ktv_mic_device_hint') }}
    .p.gap-top.small
      | {{ $t('setting__ktv_address') }}
      span.select {{ addressText }}
    .p.small(v-if="ktv.status.message") {{ ktv.status.message }}
    .p
      .p.small {{ $t('setting__ktv_port') }}
      div
        base-input.gap-left(:class="$style.portInput" :model-value="appSetting['ktv.port']" type="number" :placeholder="$t('setting__ktv_port_tip')" @update:model-value="setPort")
    .p.gap-top
      .p.small {{ $t('setting__ktv_public_host') }}
      div
        base-input.gap-left(:class="$style.hostInput" :model-value="appSetting['ktv.publicHost']" :placeholder="$t('setting__ktv_public_host_tip')" @update:model-value="setPublicHost")
    .p.small {{ $t('setting__ktv_public_host_hint') }}
    .p.gap-top
      .p.small HTTPS 证书
      div
        base-btn.gap-left(min :outline="httpsCertMode !== 'selfsigned'" @click="setHttpsCertMode('selfsigned')") 自动生成自签证书
        base-btn.gap-left(min :outline="httpsCertMode !== 'acme'" @click="setHttpsCertMode('acme')") 自动申请 Let's Encrypt 证书
        base-btn.gap-left(min :outline="httpsCertMode !== 'custom'" @click="setHttpsCertMode('custom')") 使用自定义证书
      .p.small(v-show="httpsCertMode === 'selfsigned'") 自动生成本地根 CA 与服务端证书；手机扫描 KTV 页「安装证书」二维码安装并信任后即可使用麦克风。
      div(v-show="httpsCertMode === 'acme'")
        .p.small 自动向 Let's Encrypt 申请并续期 HTTPS 证书，浏览器与手机无需安装本地证书。
        .p.small(v-if="acmeChallengeType === 'http-01'") 需要先把上方的「对外域名」填写为已解析到本机公网 IP 的域名（例如 https://mingmingcc.cc），并在路由器把公网 80 端口映射到本机 HTTP 验证端口、443（或对外地址里的端口）映射到 K歌 服务端口。
        .p.small(v-if="acmeChallengeType === 'http-01'") 注意：HTTP-01 域名验证固定通过公网 80 端口访问，与对外地址里填的端口（例如 :23333）无关；即使对外地址带端口，也必须映射公网 80 端口。若本机测试通过但申请仍超时，通常是宽带运营商封禁了 80 端口，请改用 DNS-01。
        .p.small(v-else) DNS-01 方式无需开放公网 80 端口：申请时程序会给出需要添加的 TXT 记录，添加到域名 DNS 解析并生效后即可完成验证；每次申请/续期需要手动添加一次 TXT 记录。
        .p.small 当前对外域名：{{ acmeDomain || '未填写（请先填写上方的对外域名）' }}
        .p.small 域名验证方式
        div
          base-btn.gap-left(min :outline="acmeChallengeType !== 'http-01'" @click="setAcmeChallengeType('http-01')") HTTP-01（需公网 80 端口）
          base-btn.gap-left(min :outline="acmeChallengeType !== 'dns-01'" @click="setAcmeChallengeType('dns-01')") DNS-01（手动添加 TXT 记录）
        .p.small Let's Encrypt 账户邮箱（可选，用于证书到期提醒）
        div
          base-input.gap-left(:class="$style.hostInput" :model-value="acmeEmailInput" placeholder="例如 you@example.com" @update:model-value="handleAcmeEmailInput")
        template(v-if="acmeChallengeType === 'http-01'")
          .p.small HTTP 验证端口（公网 80 端口需映射到本机该端口）
          div
            base-input.gap-left(:class="$style.numInput" :model-value="acmeHttpPortInput" type="number" placeholder="80" @update:model-value="handleAcmeHttpPortInput")
        .p.small(v-if="acmeChallengeType === 'http-01'") 开启后首次申请约需 10~60 秒；失败时会自动回退自签证书并显示原因；证书到期前 30 天内自动续期并热加载，无需重启。
        .p.small 请确认域名已解析到本机公网 IP；国内网络无法连接 Let's Encrypt 时，可在「设置 → 网络」开启代理后点击下方按钮重新申请。
        div
          base-btn(min :disabled="acmeBusy" @click="testAcmeCertificate") {{ acmePreflightRunning ? '检查中…' : '申请前测试' }}
          base-btn.gap-left(min :disabled="acmeBusy" @click="applyAcmeCertificate") {{ acmeApplying || acmeProgress.status === 'running' ? '正在申请…' : acmePreflightRunning ? '正在检查…' : '立即申请 / 续期证书' }}
          span(v-if="acmeApplyTip" :class="$style.acmeApplyTip") {{ acmeApplyTip }}
        div(v-if="acmePreflight" :class="$style.preflight")
          .preflightHead 申请前检查结果（{{ formatProgressTime(acmePreflight.at) }}）
          ul.preflightList
            li(v-for="item in acmePreflight.items" :key="item.id" :class="[$style.preflightItem, $style['preflightItem--' + item.status]]")
              span.preflightBadge {{ item.status === 'ok' ? '通过' : item.status === 'warn' ? '注意' : '失败' }}
              span.preflightLabel {{ item.label }}
              span.preflightDetail {{ item.detail }}
              span.preflightSuggestion(v-if="item.suggestion") 建议：{{ item.suggestion }}
        div(v-if="acmeProgress.status !== 'idle' || acmeProgress.stage !== 'idle'" :class="[$style.acmeProgress, $style['acmeProgress--' + acmeProgress.status]]")
          .acmeProgressHead
            span {{ acmeProgressTitle }}
            span {{ acmeProgress.percent }}%
          .acmeProgressBar
            .acmeProgressFill(:style="{ width: Math.max(0, Math.min(100, Number(acmeProgress.percent) || 0)) + '%' }")
          .acmeProgressMessage {{ acmeProgress.message || '等待申请…' }}
          .acmeProgressMessage(v-if="acmeProgress.error") 失败原因：{{ acmeProgress.error }}
          .acmeProgressTime(v-if="acmeProgress.updatedAt") 更新于 {{ formatProgressTime(acmeProgress.updatedAt) }}
          div(v-if="acmeProgress.status === 'error' && acmeChallengeType === 'http-01'" :class="$style.acmeSwitchAction")
            base-btn(min @click="switchToDnsChallenge") 改用 DNS-01 验证方式
        .p.small(v-else) 证书申请进度：尚未开始申请
        div(v-if="acmeProgress.waitingDns && acmeProgress.dnsRecordValue" :class="$style.dnsChallenge")
          .dnsTitle 请在域名 DNS 服务商添加以下 TXT 记录：
          .dnsRow
            .dnsLine 主机记录：{{ acmeDnsHostShort }}
            base-btn(min outline @click="copyAcmeText(acmeDnsHostShort, '主机记录')") 复制主机记录
          .dnsRow
            .dnsLine 完整子域名：{{ acmeProgress.dnsRecordName }}
            base-btn(min outline @click="copyAcmeText(acmeProgress.dnsRecordName, '完整子域名')") 复制完整子域名
          .dnsRow
            .dnsLine 记录类型：TXT
          .dnsRow
            .dnsLine 记录值：{{ acmeProgress.dnsRecordValue }}
            base-btn(min outline @click="copyAcmeText(acmeProgress.dnsRecordValue, '记录值')") 复制记录值
          .dnsGuide
            .dnsGuideTitle 添加步骤（以阿里云「云解析 DNS」为例）：
            ol.dnsGuideList
              li 登录阿里云「云解析 DNS」→ 找到 {{ acmeDnsGuideDomain }} → 添加记录
              li 记录类型选择 TXT
              li 主机记录填 {{ acmeDnsHostShort }}（如果控制台要求完整子域名则填 {{ acmeProgress.dnsRecordName }}）
              li 记录值粘贴上面复制的「记录值」
              li TTL 保持默认或 10 分钟
            .dnsHint 其它 DNS 服务商同理：添加一条 TXT 记录，主机名为 {{ acmeDnsHostShort }}（完整子域名 {{ acmeProgress.dnsRecordName }}），值为上方记录值。
          .dnsActions
            base-btn(min :disabled="acmeDnsSubmitting" @click="continueAcmeDns") {{ acmeDnsSubmitting ? '提交中…' : '我已添加解析，继续验证' }}
            base-btn.gap-left(min outline @click="cancelAcmeDns") 取消申请
          .dnsHint 添加后通常几分钟内生效；程序每 5 秒会自动检测 TXT 记录，检测到后自动继续验证。
      div(v-show="httpsCertMode === 'custom'")
        .p.small 证书文件（PEM，可包含完整证书链）
        div
          base-input.gap-left(:class="$style.hostInput" :model-value="appSetting['ktv.httpsCertPath']" placeholder="例如 C:/certs/fullchain.pem" @update:model-value="setHttpsCertPath")
          base-btn.gap-left(min @click="selectHttpsCert") 选择文件
        .p.small 私钥文件（PEM）
        div
          base-input.gap-left(:class="$style.hostInput" :model-value="appSetting['ktv.httpsKeyPath']" placeholder="例如 C:/certs/privkey.pem" @update:model-value="setHttpsKeyPath")
          base-btn.gap-left(min @click="selectHttpsKey") 选择文件
        .p.small 修改后会自动重启 K歌 服务；需配合「对外域名/公网地址」使用 https:// 且域名与证书一致，并确保路由器与防火墙已放通端口。
      .p.small 当前证书：{{ certSummary }}
      .p.small(v-show="!!ktv.status.certWarning" :class="$style.certWarning") 提示：{{ ktv.status.certWarning }}
    .p.gap-top
      .p.small {{ $t('setting__ktv_max_per_member') }}
      div
        base-input.gap-left(:class="$style.numInput" :model-value="appSetting['ktv.maxPerMember']" type="number" :placeholder="$t('setting__ktv_max_per_member_tip')" @update:model-value="setMaxPerMember")
    .p.small {{ $t('setting__ktv_max_per_member_hint') }}
    .p.gap-top
      base-btn(min @click="openKtvPage") {{ $t('setting__ktv_open_page') }}
    .p.gap-top(v-if="ktv.status.qr")
      img(:class="$style.qr" :src="ktv.status.qr" alt="KTV QR")
      .p.small {{ ktv.status.url }}
</template>

<script>
import { computed, ref, onBeforeUnmount, watch } from '@common/utils/vueTools'
import { ktv } from '@renderer/store/ktv'
import { appSetting, updateSetting } from '@renderer/store/setting'
import { debounce } from '@common/utils'
import { useRouter } from '@common/utils/vueRouter'
import { sendKtvAction, showSelectDialog } from '@renderer/utils/ipc'

export default {
  name: 'SettingKTV',
  setup() {
    const router = useRouter()
    const setPort = debounce(port => {
      updateSetting({ 'ktv.port': port.trim() })
    }, 500)
    const setPublicHost = debounce(host => {
      updateSetting({ 'ktv.publicHost': host.trim() })
    }, 500)
    const setMaxPerMember = debounce(value => {
      const num = Math.max(0, Math.floor(Number(value) || 0))
      updateSetting({ 'ktv.maxPerMember': num })
    }, 500)

    // HTTPS 证书配置：自动自签 / Let's Encrypt 自动申请 / 自定义证书与私钥文件
    const normalizeCertMode = (val) => val === 'custom' ? 'custom' : val === 'acme' ? 'acme' : 'selfsigned'
    const httpsCertMode = ref(normalizeCertMode(appSetting['ktv.httpsCertMode']))
    watch(() => appSetting['ktv.httpsCertMode'], val => {
      httpsCertMode.value = normalizeCertMode(val)
    })
    const setHttpsCertMode = (mode) => {
      if (httpsCertMode.value === mode) return
      updateSetting({ 'ktv.httpsCertMode': mode })
    }
    const acmeEmailInput = ref(String(appSetting['ktv.acmeEmail'] ?? ''))
    const acmeHttpPortInput = ref(String(appSetting['ktv.acmeHttpPort'] ?? 80))
    watch(() => appSetting['ktv.acmeEmail'], val => {
      const next = String(val ?? '')
      if (next !== acmeEmailInput.value) acmeEmailInput.value = next
    })
    watch(() => appSetting['ktv.acmeHttpPort'], val => {
      const next = String(val ?? 80)
      if (next !== acmeHttpPortInput.value) acmeHttpPortInput.value = next
    })
    const applyAcmeEmail = debounce(value => {
      const next = String(value ?? '').trim()
      if (next !== appSetting['ktv.acmeEmail']) updateSetting({ 'ktv.acmeEmail': next })
    }, 1200)
    const handleAcmeEmailInput = (value) => {
      acmeEmailInput.value = String(value ?? '')
      applyAcmeEmail(acmeEmailInput.value)
    }
    const applyAcmeHttpPort = debounce(value => {
      const num = Number(String(value ?? '').trim())
      if (!Number.isInteger(num) || num < 1 || num > 65535) return
      if (num !== appSetting['ktv.acmeHttpPort']) updateSetting({ 'ktv.acmeHttpPort': num })
    }, 800)
    const handleAcmeHttpPortInput = (value) => {
      acmeHttpPortInput.value = String(value ?? '')
      if (!acmeHttpPortInput.value.trim()) return
      applyAcmeHttpPort(acmeHttpPortInput.value.trim())
    }
    const acmeDomain = computed(() => {
      const raw = String(appSetting['ktv.publicHost'] ?? '').trim()
      if (!raw) return ''
      try {
        return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname
      } catch {
        return raw.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0]
      }
    })
    const acmeProgress = computed(() => ktv.acmeProgress)
    const acmeChallengeType = computed(() => appSetting['ktv.acmeChallengeType'] === 'dns-01' ? 'dns-01' : 'http-01')
    const setAcmeChallengeType = (mode) => {
      if (acmeChallengeType.value === mode) return
      updateSetting({ 'ktv.acmeChallengeType': mode })
      acmePreflight.value = null
      acmeApplyTip.value = ''
    }
    const acmeProgressTitle = computed(() => {
      if (acmeProgress.value.waitingDns) return '等待添加 DNS TXT 记录'
      switch (acmeProgress.value.status) {
        case 'running': return "正在申请 Let's Encrypt 证书"
        case 'success': return "Let's Encrypt 证书已就绪"
        case 'error': return "Let's Encrypt 证书申请失败"
        default: return "Let's Encrypt 证书"
      }
    })
    const formatProgressTime = (time) => {
      if (!time) return '-'
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? '-' : date.toLocaleTimeString()
    }
    const acmeApplying = ref(false)
    const acmeApplyTip = ref('')
    const acmePreflight = ref(null)
    const acmePreflightRunning = ref(false)
    const acmeBusy = computed(() => acmeApplying.value || acmePreflightRunning.value || acmeProgress.value.status === 'running')
    const refreshKtvStatus = () => {
      void sendKtvAction('status').then((status) => {
        if (status) Object.assign(ktv.status, status)
      }).catch(() => {})
    }
    const refreshAcmeProgress = () => {
      void sendKtvAction('acmeProgress').then(data => {
        if (data) Object.assign(ktv.acmeProgress, data)
      }).catch(() => {})
    }
    const runAcmePreflight = async() => {
      acmePreflightRunning.value = true
      try {
        const result = await sendKtvAction('acmePreflight')
        acmePreflight.value = result || null
        return result?.ok === true
      } catch (err) {
        acmeApplyTip.value = err?.message || '申请前检查失败'
        return false
      } finally {
        acmePreflightRunning.value = false
      }
    }
    const testAcmeCertificate = async() => {
      if (acmeBusy.value) return
      acmeApplyTip.value = ''
      const ok = await runAcmePreflight()
      acmeApplyTip.value = ok ? '检查通过，可以申请证书' : '检查未通过，请先处理下方标红的问题'
    }
    const applyAcmeCertificate = async() => {
      if (acmeBusy.value) return
      acmeApplyTip.value = ''
      const passed = await runAcmePreflight()
      if (!passed) {
        acmeApplyTip.value = '申请前检查未通过，请先处理下方标红的问题'
        return
      }
      acmeApplying.value = true
      try {
        const result = await sendKtvAction('acmeApply')
        if (!result || result.ok === false) {
          acmeApplyTip.value = result?.message || '申请失败'
        } else {
          acmeApplyTip.value = result.message || '证书申请成功'
        }
      } catch (err) {
        acmeApplyTip.value = err?.message || '申请失败'
      } finally {
        acmeApplying.value = false
        refreshAcmeProgress()
        refreshKtvStatus()
      }
    }
    const switchToDnsChallenge = () => {
      updateSetting({ 'ktv.acmeChallengeType': 'dns-01' })
      acmePreflight.value = null
      acmeApplyTip.value = '已切换为 DNS-01 验证方式，请点击「立即申请 / 续期证书」并按提示添加 TXT 记录'
    }
    const acmeDnsSubmitting = ref(false)
    const acmeDnsHostShort = computed(() => {
      const full = acmeProgress.value.dnsRecordName || ''
      const domain = acmeProgress.value.domain || ''
      if (domain && full.endsWith(`.${domain}`)) return full.slice(0, -(domain.length + 1))
      return full
    })
    const acmeDnsGuideDomain = computed(() => acmeProgress.value.domain || acmeDomain.value || '你的域名')
    const copyAcmeText = async(text, label) => {
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        acmeApplyTip.value = `${label}已复制`
      } catch {
        acmeApplyTip.value = `复制失败，请手动选择${label}复制`
      }
    }
    const continueAcmeDns = async() => {
      if (acmeDnsSubmitting.value) return
      acmeDnsSubmitting.value = true
      acmeApplyTip.value = ''
      try {
        const result = await sendKtvAction('acmeDnsContinue')
        if (result && result.ok === false) acmeApplyTip.value = result.message || '操作失败'
      } catch (err) {
        acmeApplyTip.value = err?.message || '操作失败'
      } finally {
        acmeDnsSubmitting.value = false
        refreshAcmeProgress()
      }
    }
    const cancelAcmeDns = async() => {
      try {
        await sendKtvAction('acmeDnsCancel')
      } catch {}
      refreshAcmeProgress()
    }
    refreshAcmeProgress()
    // 事件推送偶发丢失时用轮询兜底，保证能持续看到进度；申请结束后同步刷新证书信息
    let acmePollTimer = null
    let lastAcmeStatus = ''
    const startAcmePoll = () => {
      if (acmePollTimer) return
      lastAcmeStatus = ktv.acmeProgress.status
      acmePollTimer = setInterval(() => {
        if (httpsCertMode.value !== 'acme') return
        void sendKtvAction('acmeProgress').then(data => {
          if (!data) return
          Object.assign(ktv.acmeProgress, data)
          if (lastAcmeStatus === 'running' && data.status !== 'running') refreshKtvStatus()
          lastAcmeStatus = data.status
        }).catch(() => {})
      }, 1500)
    }
    startAcmePoll()
    watch(() => appSetting['ktv.httpsCertMode'], val => {
      if (val === 'acme') refreshAcmeProgress()
    })
    const setHttpsCertPath = debounce(value => {
      updateSetting({ 'ktv.httpsCertPath': String(value ?? '').trim() })
    }, 800)
    const setHttpsKeyPath = debounce(value => {
      updateSetting({ 'ktv.httpsKeyPath': String(value ?? '').trim() })
    }, 800)
    const selectHttpsFile = (key) => {
      void showSelectDialog({
        title: key === 'ktv.httpsCertPath' ? '选择 HTTPS 证书文件' : '选择 HTTPS 私钥文件',
        defaultPath: appSetting[key] || undefined,
        properties: ['openFile'],
        filters: [
          { name: 'PEM 证书 / 私钥', extensions: ['pem', 'crt', 'cer', 'key', 'txt'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      }).then(result => {
        if (result.canceled || !result.filePaths?.length) return
        updateSetting({ [key]: result.filePaths[0] })
      }).catch(() => {})
    }
    const selectHttpsCert = () => { selectHttpsFile('ktv.httpsCertPath') }
    const selectHttpsKey = () => { selectHttpsFile('ktv.httpsKeyPath') }
    const certSummary = computed(() => {
      if (!ktv.status.status) return ktv.status.message || 'K歌服务未启动'
      if (!ktv.status.certFingerprint) return '未就绪'
      const modeText = ktv.status.certMode === 'acme' ? "Let's Encrypt 证书" : ktv.status.certMode === 'custom' ? '自定义证书' : '自签证书'
      const daysLeft = ktv.status.certValidTo ? Math.max(0, Math.ceil((ktv.status.certValidTo - Date.now()) / 86400000)) : 0
      const expire = ktv.status.certValidTo ? `，有效期至 ${new Date(ktv.status.certValidTo).toLocaleDateString()}${daysLeft ? `（剩余 ${daysLeft} 天）` : ''}` : ''
      const issuer = ktv.status.certIssuer ? `（颁发者 ${ktv.status.certIssuer}）` : ''
      return `${modeText}：${ktv.status.certSubject || '未知主题'}${issuer}${expire}`
    })
    // 进入设置页时刷新一次状态，保证证书信息是最新的
    void sendKtvAction('status').then((status) => {
      if (status) Object.assign(ktv.status, status)
    }).catch(() => {})

    // 麦克风输入设备列表（需先授予麦克风权限才能拿到设备名）
    const micDevices = ref([])
    const micDeviceId = ref(appSetting['ktv.micDeviceId'])
    const getMicDevices = async() => {
      const list = [{ deviceId: '', label: '系统默认' }]
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        devices.filter(device => device.kind === 'audioinput').forEach((device, index) => {
          list.push({ deviceId: device.deviceId, label: device.label || `麦克风 ${index + 1}` })
        })
      } catch {
        // 枚举失败时仅保留「系统默认」
      }
      micDevices.value = list
    }
    void getMicDevices()
    navigator.mediaDevices.addEventListener('devicechange', getMicDevices)

    // 发声渠道与电脑输出设备
    const playbackOwner = computed(() => ktv.session?.playbackOwner ?? 'desktop')
    const refreshSession = () => {
      if (!ktv.status.status) return
      void sendKtvAction('session').then(session => {
        if (session) ktv.session = session
      }).catch(() => {})
    }
    refreshSession()
    watch(() => ktv.status.status, running => {
      if (running) refreshSession()
    })
    const setPlaybackOwner = (owner) => {
      if (!ktv.status.status) return
      void sendKtvAction('setPlaybackOwner', { owner }).catch(() => {})
    }
    const mediaDevices = ref([])
    const mediaDeviceId = ref(appSetting['player.mediaDeviceId'] || 'default')
    const loadOutputDevices = async() => {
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
    void loadOutputDevices()
    navigator.mediaDevices.addEventListener('devicechange', loadOutputDevices)
    watch(() => appSetting['player.mediaDeviceId'], val => {
      mediaDeviceId.value = val
    })
    const handleMediaDeviceChange = () => {
      updateSetting({ 'player.mediaDeviceId': mediaDeviceId.value })
    }

    onBeforeUnmount(() => {
      if (acmePollTimer) clearInterval(acmePollTimer)
      navigator.mediaDevices.removeEventListener('devicechange', getMicDevices)
      navigator.mediaDevices.removeEventListener('devicechange', loadOutputDevices)
    })

    const setMicDeviceId = (deviceId) => {
      micDeviceId.value = deviceId
      updateSetting({ 'ktv.micDeviceId': deviceId })
    }
    watch(() => appSetting['ktv.micDeviceId'], val => {
      micDeviceId.value = val
    })

    const addressText = computed(() => {
      if (!ktv.status.address.length) return '-'
      return ktv.status.address.map(ip => `${ip}:${ktv.status.port}`).join(' / ')
    })

    const openKtvPage = () => {
      void router.push('/ktv')
    }

    return {
      appSetting,
      updateSetting,
      ktv,
      openKtvPage,
      addressText,
      setPort,
      setPublicHost,
      httpsCertMode,
      setHttpsCertMode,
      setHttpsCertPath,
      setHttpsKeyPath,
      acmeEmailInput,
      acmeHttpPortInput,
      handleAcmeEmailInput,
      handleAcmeHttpPortInput,
      acmeDomain,
      acmeProgress,
      acmeProgressTitle,
      formatProgressTime,
      acmeChallengeType,
      setAcmeChallengeType,
      switchToDnsChallenge,
      acmeDnsSubmitting,
      acmeDnsHostShort,
      acmeDnsGuideDomain,
      copyAcmeText,
      continueAcmeDns,
      cancelAcmeDns,
      acmeApplying,
      acmeApplyTip,
      acmePreflight,
      acmePreflightRunning,
      acmeBusy,
      testAcmeCertificate,
      applyAcmeCertificate,
      selectHttpsCert,
      selectHttpsKey,
      certSummary,
      setMaxPerMember,
      micDevices,
      micDeviceId,
      setMicDeviceId,
      playbackOwner,
      setPlaybackOwner,
      mediaDevices,
      mediaDeviceId,
      handleMediaDeviceChange,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.portInput[disabled] {
  opacity: .8 !important;
}
.certWarning {
  color: #e6a23c;
}
.hostInput {
  width: 260px;
}
.numInput {
  width: 120px;
}
.deviceSelect {
  width: 200px;
}
.qr {
  width: 140px;
  height: 140px;
  border-radius: 8px;
  background-color: #fff;
}
.acmeApplyTip {
  margin-left: 10px;
  font-size: 12px;
  opacity: .75;
  word-break: break-all;
}
.preflight {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-primary-light-500-alpha-700);
  background-color: var(--color-primary-light-300-alpha-700);
}
.preflightHead {
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
}
.preflightList {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.preflightItem {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 1.5;
}
.preflightBadge {
  flex: none;
  padding: 0 6px;
  border-radius: 8px;
  background-color: #07c556;
  color: #fff;
  font-size: 11px;
}
.preflightItem--warn .preflightBadge {
  background-color: #e6a23c;
}
.preflightItem--error .preflightBadge {
  background-color: #e46;
}
.preflightLabel {
  flex: none;
  font-weight: 600;
}
.preflightDetail {
  flex: 1 1 auto;
  opacity: .8;
  word-break: break-all;
}
.preflightSuggestion {
  flex-basis: 100%;
  font-size: 11px;
  opacity: .65;
  word-break: break-all;
}
.acmeProgress {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-primary-light-500-alpha-700);
  background-color: var(--color-primary-light-300-alpha-700);
}
.acmeProgressHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
}
.acmeProgressBar {
  margin-top: 6px;
  height: 5px;
  border-radius: 3px;
  background-color: var(--color-primary-light-500-alpha-700);
  overflow: hidden;
}
.acmeProgressFill {
  height: 100%;
  border-radius: 3px;
  background-color: var(--color-primary);
  transition: width .2s linear;
}
.acmeProgress--success .acmeProgressFill {
  background-color: #07c556;
}
.acmeProgress--error .acmeProgressFill {
  background-color: #e6a23c;
}
.acmeProgressMessage {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.5;
  opacity: .8;
  word-break: break-all;
}
.acmeProgress--error .acmeProgressMessage {
  color: #e6a23c;
}
.acmeProgressTime {
  margin-top: 4px;
  font-size: 11px;
  opacity: .5;
}
.acmeSwitchAction {
  margin-top: 6px;
}
.dnsChallenge {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(230, 162, 60, .5);
  background-color: rgba(230, 162, 60, .1);
}
.dnsTitle {
  font-size: 12px;
  font-weight: 600;
}
.dnsRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.dnsLine {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  word-break: break-all;
  font-family: monospace;
}
.dnsGuide {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed rgba(230, 162, 60, .45);
}
.dnsGuideTitle {
  font-size: 12px;
  font-weight: 600;
}
.dnsGuideList {
  margin: 6px 0 0;
  padding-left: 20px;
  font-size: 12px;
  line-height: 1.7;
}
.dnsActions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}
.dnsHint {
  margin-top: 6px;
  font-size: 11px;
  line-height: 1.6;
  opacity: .7;
  word-break: break-all;
}
</style>
