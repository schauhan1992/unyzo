import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { formatDate } from '@/components/inventory-state';
import { InvitationForm } from '@/components/invitation-form';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  type CurrentOrganization,
  type PartnerGrant,
  type PartnerInvitation,
  type PartnerRelationship,
} from '@/lib/api';
import { formatDay } from '@/lib/format';
import {
  createGrant,
  decideRelationship,
  renewGrant,
  requestRelationship,
  revokeGrant,
} from '@/lib/partner-actions';

/** What each grantable permission lets partner staff do (D28). */
const PERMISSIONS: Record<string, string> = {
  'org.read': 'See the organization',
  'connection.read': 'See Microsoft 365 connections (needed for the license and user pages)',
  'license.read': 'See licenses and users',
  'optimization.read': 'See assessments and recommendations',
  'optimization.run': 'Run assessments',
  'contract.read': 'See subscriptions, prices and renewals',
  'license.action.propose': 'Review recommendations and propose changes',
};

/** Ticked by default: enough to look around the customer's licenses and users. */
const DEFAULT_PERMISSIONS = ['org.read', 'connection.read', 'license.read'];

const RESULTS: Record<string, string> = {
  requested: 'Your request was sent. The customer has to approve it.',
  approved: 'The partner is approved. They can see nothing until you grant their staff access.',
  decline: 'The request was declined.',
  end: 'The relationship has ended, and every grant on it is revoked.',
  granted: 'Access granted. It works from their next page load.',
  renewed: 'The access was renewed.',
  revoked: 'The access was revoked. It stops on their next request.',
};

const ERRORS: Record<string, string> = {
  INVITATION_INVALID:
    'That code is unknown, already used or expired. Ask the customer for a new one.',
  RELATIONSHIP_EXISTS: 'You already have a pending or active relationship with this customer.',
  WRONG_ORGANIZATION_TYPE: 'Only an MSP, reseller or distributor can work for customers.',
  INVALID_TRANSITION: 'That step doesn’t apply any more: someone may have acted already.',
  VALIDATION_FAILED: 'Choose at least one permission and an end date within a year.',
  PERMISSION_DENIED: 'Your role can’t manage partners.',
};

const STATUS: Record<PartnerRelationship['status'], string> = {
  PENDING: 'Waiting for approval',
  ACTIVE: 'Active',
  REVOKED: 'Ended',
};

const inDays = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

function GrantForm({
  relationshipId,
  staff,
}: {
  relationshipId: string;
  staff: { membershipId: string; displayName: string; email: string }[];
}) {
  if (staff.length === 0) return <p className="muted">This partner has no active staff.</p>;
  return (
    <details>
      <summary>Grant access to someone</summary>
      <form action={createGrant} className="filters">
        <input type="hidden" name="relationshipId" value={relationshipId} />
        <label>
          Person
          <select name="membershipId" required>
            {staff.map((person) => (
              <option key={person.membershipId} value={person.membershipId}>
                {person.displayName} ({person.email})
              </option>
            ))}
          </select>
        </label>
        <fieldset className="grant-permissions">
          <legend>They may</legend>
          {Object.entries(PERMISSIONS).map(([code, label]) => (
            <label key={code}>
              <input
                type="checkbox"
                name="permissions"
                value={code}
                defaultChecked={DEFAULT_PERMISSIONS.includes(code)}
              />{' '}
              {label}
            </label>
          ))}
        </fieldset>
        <label>
          Until
          <input
            type="date"
            name="validUntil"
            defaultValue={inDays(90)}
            min={inDays(1)}
            max={inDays(365)}
            required
          />
        </label>
        <button type="submit">Grant access</button>
      </form>
      <p className="muted">
        At most a year. Partners can never approve changes, manage your people or billing, or see
        your audit log.
      </p>
    </details>
  );
}

function Grants({ grants, canChange }: { grants: PartnerGrant[]; canChange: boolean }) {
  if (grants.length === 0) return <p className="muted">No one has access yet.</p>;
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Person</th>
            <th scope="col">May</th>
            <th scope="col">Until</th>
            {canChange ? (
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {grants.map((grant) => (
            <tr key={grant.id}>
              <td>{grant.person ? grant.person.displayName : 'No longer visible'}</td>
              <td>{grant.permissions.map((p) => PERMISSIONS[p] ?? p).join('; ')}</td>
              <td>
                {grant.live
                  ? formatDay(grant.validUntil)
                  : grant.revokedAt
                    ? `Revoked ${formatDay(grant.revokedAt)}`
                    : `Expired ${formatDay(grant.validUntil)}`}
              </td>
              {canChange ? (
                <td>
                  {grant.live ? (
                    <div className="inline-form">
                      <form action={renewGrant}>
                        <input type="hidden" name="grantId" value={grant.id} />
                        <input type="hidden" name="validUntil" value={inDays(90)} />
                        {grant.permissions.map((p) => (
                          <input key={p} type="hidden" name="permissions" value={p} />
                        ))}
                        <button type="submit">Renew for 90 days</button>
                      </form>
                      <form action={revokeGrant}>
                        <input type="hidden" name="grantId" value={grant.id} />
                        <button type="submit">Revoke</button>
                      </form>
                    </div>
                  ) : null}
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Step({ id, action, label }: { id: string; action: string; label: string }) {
  return (
    <form action={decideRelationship}>
      <input type="hidden" name="relationshipId" value={id} />
      <button type="submit" name="action" value={action}>
        {label}
      </button>
    </form>
  );
}

/**
 * Partners (ADR-024). A business invites and approves partners and grants their staff access; a
 * partner asks with a customer's code and sees what each customer granted.
 */
export default async function PartnersPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string; error?: string }>;
}) {
  const { result, error } = await searchParams;
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  if (session.kind !== 'ok') {
    return (
      <main>
        <FailureNotice result={session} />
      </main>
    );
  }
  const { me, organizationId } = session.data;
  if (!organizationId) redirect('/');

  const [organization, relationships] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<{ data: PartnerRelationship[] }>('/v1/relationships', { organizationId }),
  ]);
  if ([organization, relationships].some((r) => r.kind === 'unauthenticated')) {
    redirect('/sign-in');
  }
  const isBusiness = organization.kind === 'ok' && organization.data.type === 'BUSINESS';
  const invitations = isBusiness
    ? await apiRequest<{ data: PartnerInvitation[] }>('/v1/partner-invitations', {
        organizationId,
      })
    : null;
  const list = relationships.kind === 'ok' ? relationships.data.data : [];
  // Staff and grants for each active or pending relationship.
  const details = new Map<
    string,
    {
      grants: PartnerGrant[];
      staff: { membershipId: string; displayName: string; email: string }[];
    }
  >();
  for (const relationship of list.filter((r) => r.status === 'ACTIVE')) {
    const [grants, staff] = await Promise.all([
      apiRequest<{ data: PartnerGrant[] }>(`/v1/relationships/${relationship.id}/grants`, {
        organizationId,
      }),
      relationship.side === 'CUSTOMER'
        ? apiRequest<{ data: { membershipId: string; displayName: string; email: string }[] }>(
            `/v1/relationships/${relationship.id}/staff`,
            { organizationId },
          )
        : null,
    ]);
    details.set(relationship.id, {
      grants: grants.kind === 'ok' ? grants.data.data : [],
      staff: staff?.kind === 'ok' ? staff.data.data : [],
    });
  }
  const asCustomer = list.filter((r) => r.side === 'CUSTOMER');
  const asPartner = list.filter((r) => r.side === 'PARTNER');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Partners</h1>
      <p className="subtitle">
        {isBusiness
          ? 'IT partners you work with, and what their staff may do in your organization. You own your data: a partner sees only what you grant, until you revoke it.'
          : 'The customers you work for, and what each one has granted your staff.'}
      </p>
      {result && RESULTS[result] ? <Notice title="Done">{RESULTS[result]}</Notice> : null}
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {ERRORS[error] ?? 'Try again shortly.'}
        </Notice>
      ) : null}

      {relationships.kind !== 'ok' ? (
        <FailureNotice result={relationships} />
      ) : isBusiness ? (
        <>
          <section className="panel">
            <h2>Invite a partner</h2>
            <p>
              Create a code and give it to your partner. They use it to ask to work with you, and
              you approve them below.
            </p>
            <InvitationForm />
            {invitations?.kind === 'ok' && invitations.data.data.length > 0 ? (
              <p className="muted">
                Codes created: {invitations.data.data.length}, of which{' '}
                {invitations.data.data.filter((i) => i.usedAt).length} used.
              </p>
            ) : null}
          </section>
          {asCustomer.length === 0 ? (
            <Notice title="No partners yet">Invite one with a code above.</Notice>
          ) : (
            asCustomer.map((relationship) => (
              <section key={relationship.id} className="panel">
                <h2>
                  {relationship.partner.name}{' '}
                  <span className="muted">
                    {relationship.type} · {STATUS[relationship.status]}
                  </span>
                </h2>
                {relationship.status === 'PENDING' ? (
                  <div className="inline-form">
                    <p>Asked on {formatDate(relationship.createdAt)}.</p>
                    <Step id={relationship.id} action="approve" label="Approve" />
                    <Step id={relationship.id} action="decline" label="Decline" />
                  </div>
                ) : null}
                {relationship.status === 'ACTIVE' ? (
                  <>
                    <Grants grants={details.get(relationship.id)?.grants ?? []} canChange />
                    <GrantForm
                      relationshipId={relationship.id}
                      staff={details.get(relationship.id)?.staff ?? []}
                    />
                    <Step id={relationship.id} action="end" label="End this partnership" />
                  </>
                ) : null}
              </section>
            ))
          )}
        </>
      ) : (
        <>
          <section className="panel">
            <h2>Work for a new customer</h2>
            <form action={requestRelationship} className="filters">
              <label>
                Customer’s code
                <input name="code" required minLength={10} maxLength={64} autoComplete="off" />
              </label>
              <button type="submit">Ask to work with them</button>
            </form>
          </section>
          {asPartner.length === 0 ? (
            <Notice title="No customers yet">Ask a customer for an invitation code.</Notice>
          ) : (
            asPartner.map((relationship) => (
              <section key={relationship.id} className="panel">
                <h2>
                  {relationship.customer.name}{' '}
                  <span className="muted">{STATUS[relationship.status]}</span>
                </h2>
                {relationship.status === 'ACTIVE' ? (
                  <>
                    <Grants grants={details.get(relationship.id)?.grants ?? []} canChange={false} />
                    <Step id={relationship.id} action="end" label="Stop working for them" />
                  </>
                ) : null}
              </section>
            ))
          )}
        </>
      )}
    </AppShell>
  );
}
