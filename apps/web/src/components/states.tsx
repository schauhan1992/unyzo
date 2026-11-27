import type { ReactNode } from 'react';
import type { ApiResult } from '@/lib/api';
import { icons } from './icons';

const TONE_ICONS = { neutral: icons.info, warning: icons.warning, success: icons.check };

export function Notice({
  title,
  children,
  tone = 'neutral',
}: {
  title: string;
  children: ReactNode;
  tone?: 'neutral' | 'warning' | 'success';
}) {
  return (
    <section className={`notice notice-${tone}`} role={tone === 'warning' ? 'alert' : undefined}>
      <span className="notice-icon">{TONE_ICONS[tone]}</span>
      <div className="notice-body">
        <h2>{title}</h2>
        <div>{children}</div>
      </div>
    </section>
  );
}

/** One honest message for each way a request can fail. */
export function FailureNotice({ result }: { result: Exclude<ApiResult<unknown>, { kind: 'ok' }> }) {
  switch (result.kind) {
    case 'forbidden':
      return (
        <Notice title="You don't have access to this">
          Your role in this organization doesn&apos;t include this page. An owner can change your
          access. This attempt was recorded in the organization&apos;s audit log.
        </Notice>
      );
    case 'unavailable':
      return (
        <Notice title="Unyzo can't be reached right now" tone="warning">
          We couldn&apos;t reach the service, so nothing here has been loaded. Try again shortly.
        </Notice>
      );
    case 'unauthenticated':
      return <Notice title="Your session has ended">Sign in again to continue.</Notice>;
    case 'error':
      return (
        <Notice title="Something went wrong" tone="warning">
          This page didn&apos;t load.
          {result.correlationId ? ` If you contact support, quote ${result.correlationId}.` : ''}
        </Notice>
      );
  }
}
