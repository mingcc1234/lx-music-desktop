import { reactive } from '@common/utils/vueTools'

export const ktv = reactive<{
  status: LX.Ktv.Status
  session: LX.Ktv.SessionSnapshot | null
  diagnose: LX.Ktv.DiagnoseResult | null
  diagnosing: boolean
  notice: string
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
    qr: '',
    ticketExpireAt: 0,
  },
  session: null,
  diagnose: null,
  diagnosing: false,
  notice: '',
})
