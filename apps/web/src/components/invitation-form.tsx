'use client';

import { useActionState } from 'react';
import { createInvitation, type InvitationState } from '@/lib/partner-actions';

/** Creates a partner invitation code and shows it once (ADR-024, D27). */
export function InvitationForm() {
  const [state, action, pending] = useActionState<InvitationState, FormData>(createInvitation, {});
  return (
    <form action={action}>
      <button type="submit" disabled={pending}>
        Create an invitation code
      </button>
      {state.code ? (
        <div className="notice notice-neutral" role="status">
          <p>
            Give this code to your partner. It works once, until{' '}
            {new Date(state.expiresAt ?? '').toLocaleDateString('en-GB', { timeZone: 'UTC' })}, and
            won’t be shown again:
          </p>
          <p>
            <code className="invitation-code">{state.code}</code>
          </p>
          <p className="muted">
            Their request still needs your approval before they can see anything.
          </p>
        </div>
      ) : null}
      {state.error ? (
        <p className="muted" role="alert">
          {state.error === 'WRONG_ORGANIZATION_TYPE'
            ? 'Only a business organization invites partners.'
            : 'The code couldn’t be created. Try again.'}
        </p>
      ) : null}
    </form>
  );
}
