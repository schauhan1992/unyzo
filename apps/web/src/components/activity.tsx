import { Notice } from '@/components/states';
import type { ActivityState, TenantUser } from '@/lib/api';

function formatDay(value: string): string {
  return new Date(`${value}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Why activity is or isn't shown (ADR-014). Missing activity is always explained, never shown as
 * inactivity (PRD OPT-008, DON'T 09).
 */
export function ActivityNotice({ activity }: { activity: ActivityState | null }) {
  if (!activity) return null;
  switch (activity.status) {
    case 'AVAILABLE':
      return activity.reportDate ? (
        <p className="freshness">
          Activity as of <strong>{formatDay(activity.reportDate)}</strong>, from Microsoft 365 usage
          reports, which are usually a day or two behind.
        </p>
      ) : null;
    case 'CONCEALED':
      return (
        <Notice title="User activity is hidden by your tenant" tone="warning">
          Microsoft 365 conceals user names in usage reports for this tenant, so activity can’t be
          matched to anyone. A Global Administrator can change this in the Microsoft 365 admin
          center, under Settings → Org settings → Services → Reports. Activity will appear after the
          next sync.
        </Notice>
      );
    case 'PERMISSION_MISSING':
      return (
        <Notice title="User activity needs one more permission" tone="warning">
          Unyzo needs the read-only Reports.Read.All permission to see activity. An administrator
          can add it to the Unyzo Inventory app, then reconnect on the Connections page. Everything
          else keeps working without it.
        </Notice>
      );
    case 'UNAVAILABLE':
      return (
        <Notice title="Microsoft didn’t provide activity this time" tone="warning">
          The usage report couldn’t be read during the last sync. It will be tried again at the next
          one.
        </Notice>
      );
  }
}

/** One user's last activity, as the report states it. */
export function LastActive({
  user,
  activity,
}: {
  user: TenantUser;
  activity: ActivityState | null;
}) {
  if (activity?.status !== 'AVAILABLE' || !activity.reportDate) {
    return <span className="muted">Not available</span>;
  }
  if (!user.activity) return <span className="muted">Not in the report</span>;
  if (!user.activity.lastActivity) return <>None in 180 days</>;
  const days = daysBetween(user.activity.lastActivity, activity.reportDate);
  return (
    <>
      {formatDay(user.activity.lastActivity)}
      <br />
      <span className="muted">
        {days <= 0
          ? 'on the report date'
          : `${days} ${days === 1 ? 'day' : 'days'} before the report`}
      </span>
    </>
  );
}
