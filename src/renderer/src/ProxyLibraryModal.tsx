import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Popconfirm, Segmented, Select, Space, Table, Tabs, Tag, Typography, message as antdMessage } from 'antd'
import { useEffect, useState } from 'react'
import { t, translateMessage } from '../../shared/i18n'
import type { BrowserProfileView, ExistingProxyCandidate, ProxyLibraryEntry, ProxyLibraryInput, ProxyLibraryProfile, ProxyLibraryView } from '../../shared/types'

type ProxyMode = 'library' | 'bind'

interface Props {
  mode: ProxyMode
  profiles: BrowserProfileView[]
  onClose: () => void
  onProfilesChanged: (profiles: BrowserProfileView[]) => void
}

function endpoint(proxy: Pick<ProxyLibraryEntry['proxy'], 'protocol' | 'host' | 'port'>): string {
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host
  return proxy.protocol === 'direct' ? t("本地网络") : `${proxy.protocol.toUpperCase()} ${host}:${proxy.port}`
}

function profileName(profile: Pick<ProxyLibraryProfile, 'serialNumber' | 'name'>): string {
  return `#${profile.serialNumber} · ${profile.name}`
}

function editable(profile: Pick<ProxyLibraryProfile, 'status'>): boolean {
  return profile.status === 'closed' || profile.status === 'error'
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return translateMessage(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''))
}

const blankInput: ProxyLibraryInput = {
  name: '', group: '', proxy: { protocol: 'http', host: '', port: 8080, username: '', password: '', passwordStored: false }
}

export function ProxyLibraryModal({ mode, profiles, onClose, onProfilesChanged }: Props) {
  const [message, messageHolder] = antdMessage.useMessage()
  const [modal, modalHolder] = Modal.useModal()
  const [view, setView] = useState<ProxyLibraryView>({ entries: [], existing: [] })
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [tab, setTab] = useState('library')
  const [libraryPage, setLibraryPage] = useState(1)
  const [recentIds, setRecentIds] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [legacySelected, setLegacySelected] = useState<string[]>([])
  const [editing, setEditing] = useState<ProxyLibraryEntry | 'new' | null>(null)
  const [importing, setImporting] = useState(false)
  const [importText, setImportText] = useState('')
  const [importGroup, setImportGroup] = useState('')
  const [bindMode, setBindMode] = useState<'same' | 'each'>('same')
  const [sameId, setSameId] = useState('')
  const [mapping, setMapping] = useState<Record<string, string>>({})
  const [form] = Form.useForm<ProxyLibraryInput>()

  function showView(result: ProxyLibraryView): void {
    setView(result)
    setLoadError('')
    setSelected(keys => keys.filter(id => result.entries.some(entry => entry.id === id)))
    setLegacySelected(keys => keys.filter(id => result.existing.some(entry => entry.id === id)))
  }

  useEffect(() => {
    let active = true
    setBusy(true)
    void window.browserApi.proxyLibrary.list().then(result => {
      if (active) setView(result)
    }).catch(error => {
      if (active) setLoadError(errorText(error))
    }).finally(() => {
      if (active) setBusy(false)
    })
    return () => { active = false }
  }, [])

  async function run(action: () => Promise<void | ProxyLibraryView>): Promise<void> {
    setBusy(true)
    try {
      const updatedView = await action()
      showView(updatedView ?? await window.browserApi.proxyLibrary.list())
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  function edit(entry: ProxyLibraryEntry | 'new'): void {
    form.setFieldsValue(entry === 'new' ? blankInput : {
      name: entry.name, group: entry.group, proxy: { ...entry.proxy }
    })
    setEditing(entry)
  }

  async function save(input: ProxyLibraryInput): Promise<void> {
    if (!editing) return
    const id = editing === 'new' ? undefined : editing.id
    await run(async () => {
      onProfilesChanged(await window.browserApi.proxyLibrary.save(input, id))
      setEditing(null)
      void message.success(t("代理已保存"))
    })
  }

  const groups = [...new Set(view.entries.map(entry => entry.group).filter(Boolean))]
  const recent = new Set(recentIds)
  const rows = view.entries.filter(entry => (!group || entry.group === group) &&
    `${entry.name} ${entry.proxy.host} ${entry.check?.ip ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((first, second) => Number(recent.has(second.id)) - Number(recent.has(first.id)))
  const sourceOptions = view.entries.map(entry => ({ value: entry.id, label: `${entry.name} · ${endpoint(entry.proxy)}` }))
  const candidates = view.existing.filter(item => legacySelected.includes(item.id))
  const refs = candidates.flatMap(item => item.profiles)
  const assigned = (profile: BrowserProfileView): string => bindMode === 'same' ? sameId : mapping[profile.id] ?? ''
  const canBind = profiles.length > 0 && profiles.every(profile => editable(profile) && assigned(profile))
  const currentProxy = (profile: BrowserProfileView): string =>
    view.entries.find(entry => entry.id === profile.proxyLibraryId)?.name ?? endpoint(profile.proxy)

  function collect(bind: boolean): void {
    void run(async () => {
      const result = await window.browserApi.proxyLibrary.collect(
        refs.map(({ id, updatedAt }) => ({ id, updatedAt })), bind
      )
      onProfilesChanged(result.profiles)
      setLegacySelected([])
      setSearch('')
      setGroup('')
      setLibraryPage(1)
      setRecentIds(result.proxyIds)
      setTab('library')
      void message.success(bind ? t("代理已入库并绑定环境") : t("代理已加入代理库"))
      return result.view
    })
  }

  function showProfiles(entry: ProxyLibraryEntry): void {
    modal.info({
      title: t("关联环境 · {0}", entry.name),
      content: <div className="proxy-library-profile-list">{entry.profiles.map(profile => (
        <div key={profile.id}>{profileName(profile)}{!editable(profile) && <Tag>{t("运行中")}</Tag>}</div>
      ))}</div>
    })
  }

  const library = (
    <Space orientation="vertical" size="middle" className="full-width">
      <Space wrap>
        <Input.Search allowClear value={search} placeholder={t("搜索名称、主机或出口 IP")}
          onChange={event => { setSearch(event.target.value); setLibraryPage(1) }} />
        <Select value={group} style={{ minWidth: 135 }}
          options={[{ value: '', label: t("全部分组") }, ...groups.map(value => ({ value, label: value }))]}
          onChange={value => { setGroup(value); setLibraryPage(1) }} />
        <Button disabled={busy} onClick={() => void run(async () => undefined)}>{t("刷新")}</Button>
        <Button disabled={busy || !selected.length || selected.length > 100}
          onClick={() => void run(() => window.browserApi.proxyLibrary.test(selected))}>{t("批量检测代理")}</Button>
        <Button disabled={busy} onClick={() => { setImportText(''); setImportGroup(''); setImporting(true) }}>{t("批量导入代理")}</Button>
        <Button type="primary" disabled={busy} onClick={() => edit('new')}>{t("添加代理")}</Button>
      </Space>
      <Table size="small" rowKey="id" dataSource={rows} loading={busy}
        pagination={{ current: libraryPage, onChange: setLibraryPage, pageSize: 8, hideOnSinglePage: true }} scroll={{ x: 740 }}
        rowSelection={{ selectedRowKeys: selected, preserveSelectedRowKeys: true, onChange: keys => setSelected(keys.map(String)) }}
        columns={[
          { title: t("代理名称"), width: '40%', render: (_: unknown, entry: ProxyLibraryEntry) => (
            <div><Typography.Text strong>{entry.name}</Typography.Text>
              <div><Typography.Text type="secondary">{endpoint(entry.proxy)}</Typography.Text></div>
            </div>
          ) },
          { title: t("分组"), dataIndex: 'group', render: (value: string) => value || '—' },
          { title: t("连接状态"), render: (_: unknown, entry: ProxyLibraryEntry) => (
            entry.check ? <div>
              <Tag color={entry.check.ok ? 'success' : 'error'}>{entry.check.ok ? t("可用") : t("检测失败")}</Tag>
              {entry.check.ok ? <div>{entry.check.ip || '—'} · {entry.check.latencyMs} ms</div>
                : <Typography.Text type="secondary">{translateMessage(entry.check.error)}</Typography.Text>}
            </div> : <Typography.Text type="secondary">{t("未检测")}</Typography.Text>
          ) },
          { title: t("关联环境"), render: (_: unknown, entry: ProxyLibraryEntry) => (
            <Button type="link" size="small" disabled={!entry.profiles.length} onClick={() => showProfiles(entry)}>{entry.profiles.length}</Button>
          ) },
          { title: t("操作"), render: (_: unknown, entry: ProxyLibraryEntry) => (
            <Space size="small">
              <Button size="small" disabled={busy} onClick={() => edit(entry)}>{t("编辑")}</Button>
              <Popconfirm title={t("删除这条代理？")} onConfirm={() => run(() => window.browserApi.proxyLibrary.remove(entry.id))}
                disabled={busy || entry.profiles.length > 0}>
                <Button size="small" danger disabled={busy || entry.profiles.length > 0}>{t("删除")}</Button>
              </Popconfirm>
            </Space>
          ) }
        ]} />
    </Space>
  )

  const existing = (
    <Space orientation="vertical" size="middle" className="full-width">
      <Alert type="info" showIcon
        message={t("在 {0} 个环境中找到 {1} 条可整理的代理", view.existing.reduce((count, entry) => count + entry.profiles.length, 0), view.existing.length)}
        description={t("仅入库会保留环境内的配置。入库并绑定后，可以在代理库统一维护。")} />
      <Space wrap>
        <Button disabled={busy} onClick={() => void run(async () => undefined)}>{t("刷新")}</Button>
        <Button disabled={busy || refs.length === 0 || candidates.every(item => item.alreadySaved)} onClick={() => collect(false)}>{t("仅加入代理库")}</Button>
        <Button type="primary" disabled={busy || refs.length === 0 || refs.some(profile => !editable(profile))}
          onClick={() => collect(true)}>{t("加入代理库并绑定")}</Button>
      </Space>
      {refs.some(profile => !editable(profile)) && <Alert type="warning" showIcon message={t("先关闭所选环境，再绑定代理")} />}
      <Table size="small" rowKey="id" dataSource={view.existing} loading={busy} pagination={{ pageSize: 8, hideOnSinglePage: true }}
        rowSelection={{ selectedRowKeys: legacySelected, preserveSelectedRowKeys: true, onChange: keys => setLegacySelected(keys.map(String)) }}
        columns={[
          { title: t("代理地址"), width: '34%', render: (_: unknown, item: ExistingProxyCandidate) => (
            <div>{item.label}{item.alreadySaved && <div><Tag color="success">{t("已在库中")}</Tag></div>}</div>
          ) },
          { title: t("关联环境"), render: (_: unknown, item: ExistingProxyCandidate) => (
            <Space size={[4, 6]} wrap>{item.profiles.map(profile => (
              <Tag key={profile.id} color={editable(profile) ? undefined : 'processing'}>{profileName(profile)}</Tag>
            ))}</Space>
          ) }
        ]} />
    </Space>
  )

  const bind = (
    <Space orientation="vertical" size="middle" className="full-width">
      {!view.entries.length && <Alert type="info" showIcon message={t("请先在代理管理中添加代理")} />}
      {profiles.some(profile => !editable(profile)) && <Alert type="warning" showIcon message={t("先关闭所选环境，再绑定代理")} />}
      <Segmented value={bindMode} onChange={setBindMode} options={[
        { label: t("使用同一代理"), value: 'same' },
        { label: t("分别选择代理"), value: 'each' }
      ]} />
      {bindMode === 'same' && <Select className="full-width" showSearch optionFilterProp="label"
        placeholder={t("请选择代理")} value={sameId || undefined} onChange={setSameId} options={sourceOptions} />}
      <Table size="small" rowKey="id" dataSource={profiles} pagination={{ pageSize: 8, hideOnSinglePage: true }}
        columns={[
          { title: t("浏览器环境"), render: (_: unknown, profile: BrowserProfileView) => profileName(profile) },
          { title: t("当前代理"), render: (_: unknown, profile: BrowserProfileView) => currentProxy(profile) },
          { title: t("目标代理"), width: '40%', render: (_: unknown, profile: BrowserProfileView) => bindMode === 'same'
            ? view.entries.find(entry => entry.id === sameId)?.name ?? '—'
            : <Select className="full-width" showSearch optionFilterProp="label" placeholder={t("请选择代理")}
                value={mapping[profile.id]} onChange={value => setMapping(current => ({ ...current, [profile.id]: value }))}
                options={sourceOptions} /> }
        ]} />
    </Space>
  )

  return <>
    {messageHolder}
    {modalHolder}
    <Modal open width={960} title={mode === 'library' ? t("代理管理") : t("批量换绑代理")}
      onCancel={onClose} closable={!busy} mask={{ closable: !busy }} keyboard={!busy}
      footer={mode === 'library' ? null : undefined} confirmLoading={busy}
      okText={t("确认换绑")} okButtonProps={{ disabled: !canBind || Boolean(loadError) }}
      cancelButtonProps={{ disabled: busy }}
      onOk={() => void run(async () => {
        onProfilesChanged(await window.browserApi.proxyLibrary.bind(
          profiles.map(profile => ({ profileId: profile.id, proxyId: assigned(profile) }))
        ))
        void message.success(t("代理已换绑"))
        onClose()
      })}>
      {loadError && <Alert showIcon type="error" message={loadError} action={
        <Button size="small" onClick={() => void run(async () => undefined)}>{t("刷新")}</Button>
      } />}
      {mode === 'library' ? <Tabs activeKey={tab} onChange={setTab} items={[
        { key: 'library', label: t("代理库"), children: library },
        { key: 'existing', label: t("整理现有代理"), children: existing }
      ]} /> : bind}
    </Modal>
    <Modal forceRender open={Boolean(editing)} title={editing === 'new' ? t("添加代理") : t("编辑代理")}
      confirmLoading={busy} onOk={() => form.submit()} onCancel={() => { if (!busy) setEditing(null) }}>
      <Form form={form} layout="vertical" onFinish={input => void save(input)} initialValues={blankInput}>
        {editing && editing !== 'new' && editing.profiles.length > 0 && <Alert showIcon type="info"
          message={t("此代理关联 {0} 个环境。修改连接参数前，请关闭这些环境。", editing.profiles.length)}
          action={<Button type="link" onClick={() => showProfiles(editing)}>{t("查看")}</Button>} />}
        <Form.Item name="name" label={t("代理名称")}><Input maxLength={160} /></Form.Item>
        <Form.Item name="group" label={t("分组")}><Input maxLength={60} /></Form.Item>
        <Space align="start" wrap>
          <Form.Item name={['proxy', 'protocol']} label={t("代理协议")} rules={[{ required: true }]}>
            <Select style={{ width: 95 }} options={[
              { value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' }, { value: 'socks5', label: 'SOCKS5' }
            ]} />
          </Form.Item>
          <Form.Item name={['proxy', 'host']} label={t("主机")} rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name={['proxy', 'port']} label={t("端口")} rules={[{ required: true }]}><InputNumber min={1} max={65535} /></Form.Item>
        </Space>
        <Form.Item name={['proxy', 'username']} label={t("用户名")}><Input autoComplete="off" /></Form.Item>
        <Form.Item name={['proxy', 'password']} label={t("密码")}><Input.Password autoComplete="new-password" /></Form.Item>
        {editing && editing !== 'new' && editing.proxy.passwordStored &&
          <Form.Item name={['proxy', 'passwordStored']} valuePropName="checked">
            <Checkbox>{t("密码留空时保留已保存的密码")}</Checkbox>
          </Form.Item>}
      </Form>
    </Modal>
    <Modal open={importing} title={t("批量导入代理")} confirmLoading={busy} okButtonProps={{ disabled: !importText.trim() }}
      onCancel={() => { if (!busy) setImporting(false) }} onOk={() => void run(async () => {
        const result = await window.browserApi.proxyLibrary.import(importText, importGroup)
        setImportText('')
        setImporting(false)
        void message.success(t("已导入 {0} 条，跳过 {1} 条重复代理", result.added, result.duplicates))
      })}>
      <Space orientation="vertical" className="full-width">
        <Typography.Text type="secondary">{t("每行一条，最多 100 条。支持 HTTP、HTTPS、SOCKS5。")}</Typography.Text>
        <Input.TextArea aria-label={t("批量导入代理")} rows={7} maxLength={320000} autoComplete="off"
          placeholder={'http://proxy.example.com:8080\nsocks5://user:password@proxy.example.com:1080'}
          value={importText} onChange={event => setImportText(event.target.value)} />
        <Input placeholder={t("分组")} maxLength={60} value={importGroup} onChange={event => setImportGroup(event.target.value)} />
      </Space>
    </Modal>
  </>
}
