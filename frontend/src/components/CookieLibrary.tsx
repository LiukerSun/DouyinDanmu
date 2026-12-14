import { useEffect, useState } from 'react'
import { Button, Input } from '@heroui/react'
import Dialog from './StudioDialog'
import StudioSearch from './StudioSearch'
import { type Room, roomName, loginLabels } from '../pipeline/monitor'
import { PlusOutlined, ReloadOutlined, DownOutlined, UpOutlined, LeftOutlined, RightOutlined, DeleteOutlined, KeyOutlined, SwapOutlined } from '@ant-design/icons'
import InlineFeedback from './InlineFeedback'
import './CookieSettings.css'

type Profile = { id: string; name: string; rooms: string[]; state: keyof typeof loginLabels; checkedAt: number | null }
type Action = { action: 'save'; id?: string; name: string; cookie?: string }
  | { action: 'check' | 'remove'; id: string } | { action: 'bind'; room: string; id: string | null }

async function library(action?: Action): Promise<{ profiles: Profile[]; id?: string }> {
  const response = await fetch('/api/settings/cookies', {
    method: action ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', 'X-Settings-Request': '1' },
    body: action && JSON.stringify(action),
  })
  if (response.status === 401) window.dispatchEvent(new Event('studio:unauthorized'))
  const data = await response.json().catch(() => ({}))
  if (!response.ok || !Array.isArray(data.profiles)) throw new Error(data.error || '无法读取 Cookie 管理服务')
  return data
}

export const bindCookie = (room: string, id: string | null) => library({ action: 'bind', room, id })

function useProfiles() {
  const [profiles, setProfiles] = useState<Profile[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    library().then(data => { if (active) setProfiles(data.profiles) })
      .catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [])
  return { profiles, setProfiles, error, setError }
}

export function CookiePicker({ value, onChange, disabled, room }: {
  value: string; onChange: (id: string) => void; disabled: boolean; room?: string
}) {
  const { profiles, error } = useProfiles()
  const [query, setQuery] = useState('')
  const selected = profiles?.find(p => p.id === value)
  const matches = profiles?.filter(p => p.name.toLowerCase().includes(query.trim().toLowerCase()))
  if (error) return <InlineFeedback>{error}</InlineFeedback>
  return <div className="cookie-picker">采集账号
    {profiles && profiles.length > 10 && <input type="search" aria-label="查找采集账号" placeholder="按名称查找账号" value={query} onChange={e => setQuery(e.target.value)} />}
    <select aria-label="采集账号" title={selected && selected.name + " · " + loginLabels[selected.state]} disabled={!profiles || disabled} value={value} onChange={event => onChange(event.target.value)}>
      <option value="">{room ? '房间独立配置（默认游客）' : '沿用原配置（新房间用游客）'}</option>
      {matches && !matches.length && <option disabled>没有匹配的账号</option>}
      {profiles?.filter(p => p.id === value || matches?.includes(p)).map(p => <option key={p.id} value={p.id}>{p.name} · {loginLabels[p.state]}</option>)}
    </select>
    {profiles?.length === 0 && <small>可在侧栏「Cookie 管理」中添加账号。</small>}
  </div>
}

type Filter = 'all' | Profile['state']
type Sort = 'name' | 'rooms' | 'checkedAt'
const tabs: [Filter, string][] = [['all','全部账号'],['valid','登录有效'],['expired','已失效或未登录'],['unknown','无法确认'],['unchecked','未检测']]
const timestamp = new Intl.DateTimeFormat('zh-CN', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false })

export default function CookieLibrary({ rooms }: { rooms: Room[] }) {
  const { profiles, setProfiles, error, setError } = useProfiles()
  const [edit, setEdit] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [cookie, setCookie] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [binding, setBinding] = useState('all')
  const [sort, setSort] = useState<Sort | null>(null)
  const [ascending, setAscending] = useState(true)
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(20)
  const [expanded, setExpanded] = useState('')
  const names = new Map(rooms.map(room => [room.live_id, roomName(room)]))
  const keyword = query.trim().toLowerCase()
  const rows = (profiles || []).filter(p =>
    (filter === 'all' || filter === p.state) &&
    (binding === 'all' || (binding === 'bound') === !!p.rooms.length) &&
    (!keyword || p.name.toLowerCase().includes(keyword) || p.rooms.some(id => (id + ' ' + (names.get(id) || '')).toLowerCase().includes(keyword))))
  if (sort) rows.sort((a,b) => (ascending ? 1 : -1) * (sort === 'name' ? a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) :
    sort === 'rooms' ? a.rooms.length - b.rooms.length : (a.checkedAt || 0) - (b.checkedAt || 0)))
  const pages = Math.max(1, Math.ceil(rows.length / size))
  const current = Math.min(page, pages)
  const start = (current - 1) * size
  const reset = () => { setQuery(''); setFilter('all'); setBinding('all'); setPage(1); setSort(null) }
  const begin = (p?: Profile) => {
    setEdit(p?.id || ''); setName(p?.name || ''); setCookie(''); setError(''); setNotice('')
  }
  const run = async (action?: Action) => {
    setBusy(action?.action === 'check' ? action.id : 'saving')
    setError(''); setNotice('')
    try {
      const data = await library(action)
      setProfiles(data.profiles)
      if (action?.action === 'save') {
        setCookie(''); setEdit(null)
        if (!action.id) { reset(); setPage(Math.ceil(data.profiles.length / size)) }
        setNotice('已保存「' + action.name + '」。' + (action.id && action.cookie ? '关联的监控房间正在重连。' : ''))
        if (action.cookie && data.id) {
          setBusy(data.id)
          setProfiles((await library({ action: 'check', id: data.id })).profiles)
        }
      }
    } catch (err) { setError((err as Error).message) }
    finally { setBusy('') }
  }
  const editing = profiles?.find(p => p.id === edit)
  const heading = (key: Sort, label: string) => <th scope="col" aria-sort={sort !== key ? 'none' : ascending ? 'ascending' : 'descending'}>
    <button onClick={() => { setSort(key); setAscending(sort === key ? !ascending : key === 'name'); setPage(1) }}>
      {label} {sort !== key ? <SwapOutlined rotate={90} /> : ascending ? <UpOutlined /> : <DownOutlined />}
    </button></th>
  return <main className="account-page">
    <header className="studio-header">
      <div className="page-title"><h1>Cookie 管理</h1></div>
      <div className="header-actions">
        <Button className="refresh-button" variant="secondary" isIconOnly aria-label="刷新账号列表" isDisabled={!!busy || (!profiles && !error)} onPress={() => void run()}><ReloadOutlined /></Button>
        <Button isDisabled={!profiles || !!busy} onPress={() => begin()}><PlusOutlined />添加 Cookie</Button>
      </div>
    </header>
    {notice && <InlineFeedback success>{notice}</InlineFeedback>}
    {error && edit === null && <InlineFeedback>{error}</InlineFeedback>}
    <section className="accounts" aria-label="采集账号">
      <div className="account-tabs" role="group" aria-label="按登录状态筛选">
        {tabs.map(([id,label]) => <button key={id} aria-pressed={filter === id} onClick={() => { setFilter(id); setPage(1) }}>
          {label}<span>{profiles?.filter(p => id === 'all' || p.state === id).length ?? '–'}</span>
        </button>)}
      </div>
      <div className="account-tools">
        <StudioSearch label="搜索账号" placeholder="搜索账号名称、主播或房间号" clearLabel="清空账号搜索" value={query} onChange={q => { setQuery(q); setPage(1) }} />
        <select aria-label="绑定状态" value={binding} onChange={e => { setBinding(e.target.value); setPage(1) }}>
          <option value="all">全部绑定状态</option><option value="bound">已绑定</option><option value="free">未绑定</option>
        </select>
        {(keyword || binding !== 'all' || filter !== 'all' || sort) && <button onClick={reset}>重置</button>}
      </div>
      <div className="account-scroll" key={[current,size,filter,query,binding,sort,ascending].join(':')}>
        <table aria-label="Cookie 账号列表">
          <thead><tr><th scope="col">序号</th>{heading('name','账号名称')}<th scope="col">登录状态</th>{heading('rooms','绑定房间')}{heading('checkedAt','上次检测')}<th scope="col">操作</th></tr></thead>
          {rows.slice(start,start+size).map((p,index) => <tbody key={p.id}>
            <tr>
              <td>{start+index+1}</td>
              <th scope="row"><div className="account-name"><span aria-hidden="true">{Array.from(p.name)[0]}</span><strong>{p.name}</strong></div></th>
              <td><span className="login-badge" data-login={p.state}><i />{busy === p.id ? '检测中…' : loginLabels[p.state]}</span></td>
              <td>{p.rooms.length ? <button className="bindings" aria-expanded={expanded === p.id} onClick={() => setExpanded(expanded === p.id ? '' : p.id)}>{p.rooms.length} 间 {expanded === p.id ? <UpOutlined /> : <DownOutlined />}</button> : '未绑定'}</td>
              <td>{p.checkedAt ? timestamp.format(p.checkedAt) : '—'}</td>
              <td><div className="account-actions">
                <button disabled={!!busy} onClick={() => void run({ action: 'check', id: p.id })}>检测登录</button>
                <button disabled={!!busy} onClick={() => begin(p)}>编辑</button>
                <button title={p.rooms.length ? '请先解除房间绑定' : '删除账号'} aria-label={'删除 ' + p.name} disabled={!!busy || !!p.rooms.length}
                  onClick={() => { if (confirm('确认删除账号「' + p.name + '」的 Cookie？')) void run({ action: 'remove', id: p.id }) }}><DeleteOutlined /></button>
              </div></td>
            </tr>
            {expanded === p.id && !!p.rooms.length && <tr><td colSpan={6} className="binding-list">
              {p.rooms.map(room => <div key={room}><strong>{names.get(room) || '未在监控列表'}</strong>{room}
                <button disabled={!!busy} onClick={() => { if (confirm('确认解除 ' + room + ' 的绑定？将恢复房间原来的独立配置，未配置时使用游客。')) void run({ action: 'bind', id: null, room }) }}>解除绑定</button></div>)}
            </td></tr>}
          </tbody>)}
        </table>
        {!rows.length && <div className="account-empty"><KeyOutlined />
          <strong>{!profiles ? error ? '账号加载失败' : '正在加载账号…' : profiles.length ? '没有符合条件的账号' : '还没有采集账号'}</strong>
          {profiles && <p>{profiles.length ? '调整筛选或搜索条件。' : '添加 Cookie 后，可在多个直播间选用同一账号。'}</p>}
        </div>}
      </div>
      <footer className="account-pager">
        <span>共 {rows.length} 个账号</span>
        <select aria-label="每页账号数" value={size} onChange={e => { setSize(Number(e.target.value)); setPage(1) }}>
          {[10,20,50,100].map(n => <option value={n} key={n}>{n} 条 / 页</option>)}
        </select>
        <button aria-label="上一页" disabled={current === 1} onClick={() => setPage(current-1)}><LeftOutlined /></button>
        <span>{current} / {pages}</span>
        <button aria-label="下一页" disabled={current === pages} onClick={() => setPage(current+1)}><RightOutlined /></button>
      </footer>
    </section>
    <Dialog open={edit !== null} title={edit ? '编辑账号' : '添加 Cookie'} onChange={open => { if (!busy && !open) { setEdit(null); setCookie(''); setError('') } }}>
      <section className="cookie-library">
        <p>Cookie 以明文保存在本机，检测时会发送至抖音。</p>
        <form onSubmit={event => {
          event.preventDefault()
          void run({ action:'save', id:edit || undefined, name, cookie:cookie.trim() || undefined })
        }}>
          <label>账号名称<Input required maxLength={40} value={name} placeholder="例如 运营一号" onChange={e => setName(e.target.value)} /></label>
          <label>Cookie 请求头<Input type="password" autoComplete="new-password" required={!edit} value={cookie}
            placeholder={edit ? '留空保留原 Cookie' : '粘贴登录后的完整 Cookie 值'} onChange={e => setCookie(e.target.value)} /></label>
          {!!editing?.rooms.length && <p>替换后，使用此账号的监控房间会自动重连。共绑定 {editing.rooms.length} 间。</p>}
          {error && <InlineFeedback>{error}</InlineFeedback>}
          <div className="library-actions"><Button type="button" variant="secondary" isDisabled={!!busy} onPress={() => { setEdit(null); setCookie(''); setError('') }}>取消</Button>
            <Button type="submit" isDisabled={!!busy || !name.trim() || (!edit && !cookie.trim())}>{edit && !cookie.trim() ? '保存名称' : '保存并检测'}</Button></div>
        </form>
      </section>
    </Dialog>
  </main>
}
