import { ApiOutlined, ClockCircleOutlined, CloseOutlined, EditOutlined, GlobalOutlined, SafetyCertificateOutlined } from '@ant-design/icons'
import { Button, Tag } from 'antd'
import type { ReactNode } from 'react'
import { getLocale, t } from '../../shared/i18n'
import { proxyNetworkIdentity } from '../../shared/network-identity'
import type { BrowserProfileView } from '../../shared/types'

interface EnvironmentDetailsProps {
  profile: BrowserProfileView
  status: ReactNode
  proxyCheck: ReactNode
  proxyLibrary?: boolean
  launchAction: ReactNode
  onClose: () => void
  onEdit: () => void
}

export function EnvironmentDetails({
  profile, status, proxyCheck, proxyLibrary, launchAction, onClose, onEdit
}: EnvironmentDetailsProps) {
  const { fingerprint, proxy } = profile
  const timezone = proxy.protocol !== 'direct' && fingerprint.networkIdentityMode === 'proxy'
    ? proxyNetworkIdentity(profile.proxyCheck)?.timezone
    : fingerprint.timezone
  const webrtc = fingerprint.webrtcPolicy === 'proxy_only' ? t('WebRTC 防泄漏')
    : fingerprint.webrtcPolicy === 'public_only' ? t('WebRTC 公网') : t('WebRTC 默认')

  return (
    <aside
      className="environment-details"
      id="environment-details"
      aria-label={t('环境详情')}
      onKeyDown={event => {
        if (event.key === 'Escape') onClose()
      }}
    >
      <div className="environment-details-heading">
        <strong>{t('环境详情')}</strong>
        <Button type="text" size="small" icon={<CloseOutlined />} aria-label={t('关闭')} onClick={onClose} />
      </div>
      <div className="environment-details-scroll">
        <div className="environment-details-identity">
          <span className="profile-avatar" style={{ color: profile.color, background: `${profile.color}16` }}><GlobalOutlined /></span>
          <div>
            <h3>{profile.name}</h3>
            <span className="profile-serial">#{String(profile.serialNumber).padStart(2, '0')}</span>
            {status}
          </div>
        </div>
        <div className="environment-detail-tags">
          <Tag>{profile.group || t('未分组')}</Tag>
          {profile.tags.map(tag => <Tag key={tag}>{tag}</Tag>)}
        </div>
        {profile.note && <p className="environment-details-note">{profile.note}</p>}
        <section aria-label={t('代理')}>
          <h4><ApiOutlined />{t('代理')}</h4>
          <dl>
            <dt>{t('代理地址')}</dt>
            <dd>
              {proxy.protocol === 'direct' ? t('本地网络') : `${proxy.protocol.toUpperCase()} · ${proxy.host}:${proxy.port}`}
              {proxyLibrary && <> <Tag>{t('代理库')}</Tag></>}
            </dd>
            <dt>{t('检测代理')}</dt>
            <dd>{proxyCheck}</dd>
          </dl>
        </section>
        <section aria-label={t('指纹')}>
          <h4><SafetyCertificateOutlined />{t('指纹')}</h4>
          <dl>
            <dt>{t('平台')}</dt>
            <dd>{fingerprint.platform === 'windows' ? 'Windows' : 'macOS'}</dd>
            <dt>{t('浏览器内核')}</dt>
            <dd>{profile.kernelVersion || t('内核自动')}</dd>
            <dt>{t('分辨率')}</dt>
            <dd>{fingerprint.screenWidth} × {fingerprint.screenHeight}</dd>
            <dt>{t('时区')}</dt>
            <dd>{timezone || '—'}</dd>
            <dt>WebRTC</dt>
            <dd>{webrtc}</dd>
            <dt>{t('指纹种子')}</dt>
            <dd>{fingerprint.seed}</dd>
          </dl>
        </section>
        <section aria-label={t('最近打开')}>
          <h4><ClockCircleOutlined />{t('最近打开')}</h4>
          <time dateTime={profile.lastOpenedAt}>
            {profile.lastOpenedAt ? new Date(profile.lastOpenedAt).toLocaleString(getLocale()) : '—'}
          </time>
        </section>
      </div>
      <div className="environment-details-actions">
        <Button icon={<EditOutlined />} disabled={profile.status !== 'closed' && profile.status !== 'error'} onClick={onEdit}>{t('编辑')}</Button>
        {launchAction}
      </div>
    </aside>
  )
}
