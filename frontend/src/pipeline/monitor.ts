export const loginLabels = { unchecked: '未检测', valid: '登录有效', expired: '已失效或未登录', unknown: '无法确认' }
export type CollectorAuthStatus = 'configured' | 'anonymous' | 'configuration_error'

export type Stats = { chat: number; gift: number; gift_quantity?: number; enter: number; like: number; online: number; total: number }
export type Room = {
  live_id: string; source: string; title: string; enabled: boolean; status: string; detail: string; stats: Stats; metadata_stale: boolean
  metadata: null | {
    room_id: string; title: string; live_status: 'live' | 'offline' | 'unknown'; checked_at_ms: number; live_started_at_ms: number | null
    anchor: { id: string; nickname: string; avatar_url: string; display_id: string; signature: string; follower_count?: number | null }
  }
}
export type MaintenanceStatus = {
  compression_enabled: boolean
  reencode: { scope: string; done: boolean }[]
  vacuum_pending: boolean
  vacuum_queued: boolean
  vacuum_running: boolean
}
export type Health = { frames: number; events: number; quarantine: number; rabbitmq: boolean; redis: boolean; database: boolean; transport?: 'local'; cache_backend?: 'sqlite'; version?: string; database_bytes?: number; wal_bytes?: number; maintenance?: MaintenanceStatus; collector: { online: boolean; spool_bytes?: number; spool_quarantine?: { files: number; bytes: number }; room_auth?: Record<string, { auth_status: CollectorAuthStatus; profile_name?: string; login_state?: keyof typeof loginLabels }> } }
export const statusLabels: Record<string, string> = { connecting: '连接中', collecting: '采集中', reconnecting: '重连中', waiting_live: '等待开播', stopped: '已停止', failed: '连接失败', backpressured: '缓冲已满' }
export const formatNumber = (value: number) => value.toLocaleString('zh-CN')
export const formatBytes = (value: number) => {
  if (value < 1024) return value + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value, unit = -1
  do { size /= 1024; unit++ } while (size >= 1024 && unit < units.length - 1)
  return size.toFixed(1) + ' ' + units[unit]
}
export const roomName = (room: Room) => room.metadata?.anchor.nickname || room.live_id
export const douyinRoomUrl = (room: Room) => room.metadata?.anchor.id === room.live_id
  ? `https://live.douyin.com/?anchor_id=${room.live_id}`
  : `https://live.douyin.com/${room.live_id}`
export const isStale = (room: Room) => !room.metadata || room.metadata_stale || Date.now() - room.metadata.checked_at_ms > 180000
export const isLive = (room: Room) => !isStale(room) && room.metadata?.live_status === 'live'
export const needsAttention = (room: Room) => room.enabled && ['failed', 'backpressured', 'reconnecting'].includes(room.status)
export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api' + path, { ...options, signal: options?.signal ?? AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json', ...options?.headers } })
  if (response.status === 401) window.dispatchEvent(new Event('studio:unauthorized'))
  let data
  try { data = await response.json() } catch { throw new Error('服务暂不可用，请稍后重试') }
  if (!response.ok) throw new Error(data.error || '请求失败')
  return data
}
export function parseRoomInput(input: string) {
  const tokens = input.trim().split(/[\s,，;；、。]+/).filter(Boolean)
  const ids: string[] = [], invalid: string[] = []
  for (const token of tokens) {
    let id = /^\d{1,32}$/.test(token) ? token : ''
    if (!id) {
      try {
        const url = new URL(/^(?:live|www)\.douyin\.com[/?]/.test(token) ? 'https://' + token : token)
        const host = url.hostname, path = url.pathname
        if (['http:', 'https:'].includes(url.protocol) && host === 'live.douyin.com') {
          id = path.match(/^\/([A-Za-z0-9_][A-Za-z0-9._]{0,31})\/?$/)?.[1] || ''
          if (path === '/') {
            const anchors = url.searchParams.getAll('anchor_id')
            if (anchors.length === 1 && /^\d{1,32}$/.test(anchors[0])) id = anchors[0]
          }
        } else if (['http:', 'https:'].includes(url.protocol) && host === 'www.douyin.com') {
          id = path.match(/^\/root\/live\/([A-Za-z0-9_][A-Za-z0-9._]{0,31})\/?$/)?.[1] || ''
        }
      } catch { /* Invalid input is reported below. */ }
    }
    if (id) { if (!ids.includes(id)) ids.push(id) } else invalid.push(token)
  }
  return { ids, invalid }
}
