import { atom, Button, Collapsible, Input, plugin, read, Row, Select, set, Stack, Switch, Text } from 'orca'
import { alertEvents, channels, type RemoteRequest, type RemoteSettings } from './protocol'

const saved = atom<RemoteSettings | null>(null)
const draft = atom<Extract<RemoteRequest, { action: 'save' }> | null>(null)
const pending = atom(false)
const message = atom('')
const clearArmed = atom(false)
let generation = 0

export function resetRemote() {
  generation++
  set(saved, null)
  set(draft, null)
  set(message, '')
  set(clearArmed, false)
  set(pending, false)
}

export function RemotePanel({ l }: { l: (en: string, zh: string) => string }) {
  const current = read(saved)
  const form = read(draft)
  const waiting = read(pending)
  const locked = waiting || current?.envLocked === true
  const channel = form?.channel
  const sameChannel = current?.channel === channel
  const channelNames = { webhook: 'Webhook', telegram: 'Telegram', bark: 'Bark', ntfy: 'ntfy',
    feishu: l('Feishu', '飞书'), dingtalk: l('DingTalk', '钉钉') }
  const eventNames = { stall: l('Stall', '会话停滞'), safety_monitor: l('Safety monitor', '安全监控'),
    watermark_critical: l('Critical context usage', '上下文临界'), keepalive_exhausted: l('Keepalive exhausted', '保活次数耗尽') }
  const hint = (exists: boolean) => sameChannel && exists ? l('Saved · leave blank to keep', '已保存，留空保留') : ''
  const change = (patch: Partial<NonNullable<typeof form>>) => {
    if (form) set(draft, { ...form, ...patch })
    set(clearArmed, false)
    set(message, '')
  }
  const request = async (input: RemoteRequest) => {
    if (read(pending)) return
    const id = ++generation
    set(pending, true)
    set(clearArmed, false)
    set(message, '')
    try {
      const result = await plugin.request('monitor.remoteNotify', input, { timeoutMs: 20_000 })
      if (id !== generation) return
      const { channel, enabled, events } = result
      set(saved, result)
      set(draft, { action: 'save', channel, enabled, events })
      if (input.action === 'test') set(message, l('Test sent.', '测试消息已发送。'))
      if (input.action === 'save') set(message, l('Saved.', '已保存。'))
    } catch {
      if (id === generation) set(message, input.action === 'get'
        ? l('Remote notifications are unavailable on this installation.', '当前安装无法读取远程告警设置。')
        : l('Request failed. Check the channel settings and retry.', '请求失败，请核对渠道配置后重试。'))
    } finally {
      if (id === generation) set(pending, false)
    }
  }
  const dirty = form && current && (!sameChannel || form.enabled !== current.enabled ||
    form.events.join() !== current.events.join() || !!(form.url || form.target || form.token))
  return <Collapsible title={l('Remote notifications', '远程告警')} onChange={open => {
    if (open) void request({ action: 'get' })
    else resetRemote()
  }}>
    <Stack gap="xs">
      {current && form && channel && <>
        <Text size="xs" muted>{l('Global settings · ', '全局设置 · ') +
          (current.configured ? l('Configured', '已配置') : l('Incomplete', '配置不完整'))}</Text>
        {current.envLocked && <Text size="xs">{l('Managed by environment variables.', '环境变量已接管，设置只读。')}</Text>}
        <Switch label={l('Enable remote notifications', '启用远程告警')} checked={form.enabled}
          disabled={locked} onChange={enabled => change({ enabled })} />
        <Select label={l('Channel', '通知渠道')} value={channel} disabled={locked}
          options={channels.map(value => ({ value, label: channelNames[value] }))}
          onChange={value => {
            const next = channels.find(c => c === value)
            if (next) change({ channel: next, url: '', target: '', token: '' })
          }} />
        {!sameChannel && <Text size="xs">{l('Saving a new channel clears the previous credentials.', '保存新渠道会清除原渠道的凭据。')}</Text>}
        {channel !== 'telegram' && <Input type="password" label={channel === 'bark' || channel === 'ntfy'
          ? l('Server URL (optional)', '服务器地址（可选）') : 'Webhook URL'}
          placeholder={hint(current.hasUrl)} value={form.url ?? ''} maxLength={512} disabled={locked}
          onChange={url => change({ url })} />}
        <Input type="password" label={channel === 'bark' ? l('Device key', '设备密钥') : channel === 'telegram'
          ? l('Bot token', '机器人令牌') : l('Token or signing secret (optional)', '令牌或签名密钥（可选）')}
          placeholder={hint(current.hasToken)} value={form.token ?? ''} maxLength={256} disabled={locked}
          onChange={token => change({ token })} />
        {(channel === 'telegram' || channel === 'ntfy') && <Input type="password"
          label={channel === 'ntfy' ? l('Topic', '主题') : l('Chat ID', '聊天 ID')}
          placeholder={hint(current.hasTarget)} value={form.target ?? ''} maxLength={128} disabled={locked}
          onChange={target => change({ target })} />}
        {alertEvents.map(event => <Switch key={event} label={eventNames[event]} disabled={locked}
          checked={form.events.includes(event)} onChange={on => change({
            events: alertEvents.filter(e => e === event ? on : form.events.includes(e))
          })} />)}
        <Text size="xs" muted>{l('Testing sends the project name to the saved channel, even when alerts are off.',
          '测试会向已保存的渠道发送项目名，即使告警已关闭。')}</Text>
        <Row wrap gap="xs">
          <Button size="sm" disabled={locked || !dirty} onPress={() => request(form)}>{l('Save alerts', '保存告警')}</Button>
          <Button size="sm" variant="outline" disabled={waiting || !!dirty || !current.configured}
            onPress={() => request({ action: 'test' })}>{l('Send test', '发送测试')}</Button>
          <Button size="sm" variant="ghost" disabled={locked || !!dirty}
            onPress={() => read(clearArmed) ? request({ ...form, clear: true }) : set(clearArmed, true)}>
            {read(clearArmed) ? l('Confirm disable and clear', '确认关闭并清除') : l('Clear credentials', '清除凭据')}
          </Button>
        </Row>
      </>}
      {!!read(message) && <Text size="sm">{read(message)}</Text>}
      <Button size="sm" variant="outline" disabled={waiting} onPress={() => request({ action: 'get' })}>
        {waiting ? l('Working…', '处理中…') : l('Reload alert settings', '重新读取告警设置')}
      </Button>
    </Stack>
  </Collapsible>
}
