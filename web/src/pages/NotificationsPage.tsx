import { useEffect, useRef, useState } from 'react';
import { ErrorNotice, Loading, PagedList, PageHead, Panel, SignInPrompt, Switch, Tabs } from '../components/ui';
import { api, qs, useSession } from '../lib/api';
import { toast, unreadStore } from '../lib/app';
import { friendlyError } from '../lib/errors';
import { fmtRelative } from '../lib/format';
import { useAsync, usePaged, useStore } from '../lib/hooks';
import { notificationLink, NOTIFICATIONS, notificationText } from '../lib/notifications';
import { navigate } from '../lib/router';
import type { Notification, Page } from '../lib/types';

type Settings = { enabled: boolean; types: Record<string, boolean> };

function SettingsCard() {
  const settings = useAsync(() => api<Settings>('/v1/me/notification-settings'), []);
  const [saving, setSaving] = useState(false);
  const save = async (next: Settings) => {
    settings.setData(next);
    setSaving(true);
    try {
      settings.setData(await api<Settings>('/v1/me/notification-settings', { method: 'PUT', body: next }));
    } catch (error) {
      toast(friendlyError(error), 'error');
      settings.reload();
    } finally {
      setSaving(false);
    }
  };
  if (settings.error) return <ErrorNotice error={settings.error} onRetry={settings.reload} />;
  if (!settings.data) return <Loading />;
  const s = settings.data;
  return (
    <Panel title="Settings" aside={saving && <span className="tiny muted">saving…</span>}>
      <div className="setting">
        <div>
          <b>In-app notifications</b>
          <div className="tiny muted">Turn everything off at once</div>
        </div>
        <Switch checked={s.enabled} onChange={(enabled) => void save({ ...s, enabled })} label="All notifications" />
      </div>
      {Object.entries(NOTIFICATIONS).map(([type, { label }]) => (
        <div className="setting" key={type} data-testid="notification-setting" data-type={type}>
          <div>
            <span>{label}</span>
          </div>
          <Switch
            checked={s.enabled && s.types[type]}
            disabled={!s.enabled}
            onChange={(value) => void save({ ...s, types: { ...s.types, [type]: value } })}
            label={label}
          />
        </div>
      ))}
    </Panel>
  );
}

export function NotificationsPage() {
  const session = useSession();
  const authed = session.status === 'authed';
  const unread = useStore(unreadStore);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const paged = usePaged(
    (cursor) =>
      authed
        ? api<Page<Notification> & { unreadCount: number }>(
            `/v1/me/notifications${qs({ unread: onlyUnread ? 'true' : null, cursor, limit: 30 })}`,
          ).then((page) => {
            unreadStore.set(page.unreadCount);
            return page;
          })
        : Promise.resolve({ items: [], nextCursor: null }),
    [authed, onlyUnread],
  );
  const [readIds, setReadIds] = useState<Set<string>>(new Set());
  const [readItems, setReadItems] = useState(paged.items);
  if (readItems !== paged.items) {
    setReadItems(paged.items);
    setReadIds(new Set());
  }

  const { reload } = paged;
  const previousUnread = useRef(unread);
  useEffect(() => {
    if (unread > previousUnread.current) reload();
    previousUnread.current = unread;
  }, [unread, reload]);

  if (session.status === 'loading') return <Loading />;
  if (!authed) return <SignInPrompt message="Sign in to see your notifications." />;

  const markRead = async (ids: string[] | 'all') => {
    try {
      const result = await api<{ unreadCount: number }>('/v1/me/notifications/read', {
        method: 'POST',
        body: ids === 'all' ? { all: true } : { ids },
      });
      unreadStore.set(result.unreadCount);
      if (ids === 'all') setReadIds(new Set(paged.items.map((n) => n.id)));
      else setReadIds((prev) => new Set([...prev, ...ids]));
    } catch (error) {
      toast(friendlyError(error), 'error');
    }
  };

  return (
    <div className="race-body notif-layout">
      <main>
        <PageHead
          flush
          eyebrow="Inbox"
          title="Notifications"
          text="Bet results, cash-outs, races you backed and leaderboard moves. Kept for 30 days."
        >
          <div className="row wrap">
            <Tabs
              options={[
                ['all', 'All'],
                ['unread', `Unread (${unread})`],
              ]}
              value={onlyUnread ? 'unread' : 'all'}
              onChange={(id) => setOnlyUnread(id === 'unread')}
            />
            <button className="btn" data-testid="mark-all-read" onClick={() => void markRead('all')}>
              Mark all read
            </button>
          </div>
        </PageHead>
        <section className="card flush">
          <PagedList
            paged={paged}
            empty={onlyUnread ? 'All caught up.' : 'Nothing here yet. Place a bet and results will land here.'}
          >
            {(items) =>
              items.map((n) => {
                const isUnread = !n.readAt && !readIds.has(n.id);
                const link = notificationLink(n);
                return (
                  <button
                    type="button"
                    key={n.id}
                    className={`notif${isUnread ? ' unread' : ''}`}
                    data-testid="notification-item"
                    data-notification-id={n.id}
                    data-type={n.type}
                    data-unread={isUnread ? 'true' : 'false'}
                    onClick={() => {
                      if (isUnread) void markRead([n.id]);
                      if (link) navigate(link);
                    }}
                  >
                    <span className="ico">{NOTIFICATIONS[n.type]?.icon ?? '•'}</span>
                    <span className="notif-body">
                      <b>{NOTIFICATIONS[n.type]?.label ?? n.type}</b>
                      <span className="small">{notificationText(n)}</span>
                      <span className="tiny muted">{fmtRelative(n.createdAt)}</span>
                    </span>
                    {isUnread && <span className="dot" title="Unread" />}
                  </button>
                );
              })
            }
          </PagedList>
        </section>
      </main>
      <aside>
        <SettingsCard />
      </aside>
    </div>
  );
}
