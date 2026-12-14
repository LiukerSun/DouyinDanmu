import { loginLabels, type CollectorAuthStatus } from '../pipeline/monitor'

export default function CollectorIdentity({ status, profile }: { status?: CollectorAuthStatus; profile?: { profile_name?: string; login_state?: keyof typeof loginLabels } }) {
  const identity = profile?.profile_name
    ? { label: profile.profile_name, detail: '上次检测结果 · ' + loginLabels[profile.login_state || 'unchecked'] + '。可在 Cookie 管理中重新检测。' }
    : status === 'configured'
    ? { label: '已配置登录凭据', detail: '可在房间配置中检测当前登录状态。' }
    : status === 'anonymous'
      ? { label: '游客采集', detail: '本直播间使用游客身份采集；礼物是否下发以实际采集为准。' }
      : status === 'configuration_error'
        ? { label: '登录凭据配置错误', detail: '请检查登录凭据配置，并重新连接直播间。' }
        : { label: '身份状态待确认', detail: '正在等待采集服务返回当前会话身份。' }
  return <div data-login={profile?.login_state} className={'collector-identity ' + (status || 'unknown')} aria-label="采集身份">
    <span><i />{identity.label}</span><p>{identity.detail}</p>
  </div>
}
