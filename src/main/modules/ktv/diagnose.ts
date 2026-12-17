import http from 'node:http'
import { getAddress } from '@common/utils/nodejs'
import { request } from './bridge'

const checkLanReachable = async(ip: string, port: string): Promise<boolean> => new Promise(resolve => {
  const req = http.get({
    host: ip,
    port,
    path: '/ktv/api/health',
    timeout: 1500,
  }, (res) => {
    res.resume()
    resolve(res.statusCode == 200)
  })
  req.on('timeout', () => {
    req.destroy()
    resolve(false)
  })
  req.on('error', () => {
    resolve(false)
  })
})

/**
 * 网络与设备自检：给出「下一步该做什么」，家庭场景没有 IT 支持
 */
export const diagnose = async(status: LX.Ktv.Status): Promise<LX.Ktv.DiagnoseResult> => {
  const items: LX.Ktv.DiagnoseItem[] = []
  const push = (item: LX.Ktv.DiagnoseItem) => {
    items.push(item)
  }

  if (status.status) {
    push({
      id: 'server',
      label: 'K歌服务',
      status: 'ok',
      detail: `已在端口 ${status.port} 启动`,
    })
  } else {
    push({
      id: 'server',
      label: 'K歌服务',
      status: 'error',
      detail: status.message || '服务未启动',
      suggestion: '在设置页开启「K歌服务」，或换一个未被占用的端口',
    })
  }

  if (!status.bindLan) {
    push({
      id: 'bind',
      label: '局域网访问',
      status: 'warn',
      detail: '当前仅允许本机访问，手机扫码会打不开',
      suggestion: '在设置页打开「允许来自局域网的访问」',
    })
  } else {
    push({
      id: 'bind',
      label: '局域网访问',
      status: 'ok',
      detail: '已监听 0.0.0.0，局域网设备可以连接',
    })
  }

  const addresses = getAddress()
  if (!addresses.length) {
    push({
      id: 'address',
      label: '局域网地址',
      status: 'warn',
      detail: '没有检测到可用的局域网 IPv4 地址',
      suggestion: '确认电脑已连接 Wi-Fi 或网线，然后重新开启 K歌服务',
    })
  } else {
    push({
      id: 'address',
      label: '局域网地址',
      status: 'ok',
      detail: addresses.join('、'),
    })
  }

  if (status.status && status.bindLan && addresses.length) {
    const reachable = await checkLanReachable(addresses[0], status.port)
    push({
      id: 'reachable',
      label: '本机局域网连通性',
      status: reachable ? 'ok' : 'warn',
      detail: reachable ? '通过局域网地址可以访问服务' : '通过局域网地址访问服务失败',
      suggestion: reachable ? undefined : '检查端口是否被其他程序占用，或重新开启服务',
    })
  }

  let bridgeOk = false
  if (status.status) {
    bridgeOk = await request<boolean>('ping', undefined, 3000).then(() => true).catch(() => false)
  }
  push({
    id: 'renderer',
    label: '桌面播放器连接',
    status: bridgeOk ? 'ok' : (status.status ? 'error' : 'warn'),
    detail: bridgeOk ? '主窗口已就绪，可以搜索与播放' : '主窗口未就绪，暂时无法搜索和播放',
    suggestion: bridgeOk ? undefined : '保持 LX Music 主窗口打开，不要关闭窗口或退出应用',
  })

  if (process.platform == 'win32') {
    push({
      id: 'firewall',
      label: 'Windows 防火墙',
      status: 'warn',
      detail: '首次开启服务时系统可能弹出防火墙提示',
      suggestion: '若手机打不开页面，请在防火墙提示中勾选「专用网络」并允许访问；也可手动为 LX Music 添加入站规则',
    })
  }

  if (global.lx.appSetting['ktv.requireInvite']) {
    const leftMinutes = Math.max(0, Math.round((status.ticketExpireAt - Date.now()) / 60000))
    push({
      id: 'ticket',
      label: '扫码门禁',
      status: leftMinutes > 0 ? 'ok' : 'warn',
      detail: leftMinutes > 0 ? `已开启扫码进入，当前二维码还有约 ${leftMinutes} 分钟有效` : '已开启扫码进入，但当前二维码已过期',
      suggestion: leftMinutes > 0 ? undefined : '刷新 K歌页面即可生成新的二维码',
    })
  } else {
    push({
      id: 'ticket',
      label: '访问方式',
      status: 'ok',
      detail: '未开启扫码门禁，同一局域网内打开地址即可进入',
      suggestion: '如需限制访客，可在设置中开启「只允许扫码进入」',
    })
  }

  return {
    ok: !items.some(item => item.status == 'error'),
    time: Date.now(),
    items,
  }
}
