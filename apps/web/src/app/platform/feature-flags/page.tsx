import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type FeatureFlag } from '@/lib/api';
import { removeFlagOverride, setFlagDefault, setFlagOverride } from '@/lib/platform-actions';

const TARGET_LABELS: Record<string, string> = {
  ORGANIZATION: 'Organization',
  COUNTRY: 'Country',
  ORGANIZATION_TYPE: 'Organization type',
};

function FlagPanel({ flag }: { flag: FeatureFlag }) {
  const valueHelpId = `${flag.key}-value-help`;
  return (
    <section className="panel" aria-labelledby={`${flag.key}-title`}>
      <h2 id={`${flag.key}-title`}>{flag.key}</h2>
      <p className="subtitle flag-description">{flag.description}</p>
      {flag.inUse ? null : (
        <p className="flag-note">Not built yet, so changing this has no effect today.</p>
      )}

      <form action={setFlagDefault} className="flag-row">
        <input type="hidden" name="key" value={flag.key} />
        <input type="hidden" name="enabled" value={String(!flag.enabled)} />
        <span>
          Default: <strong>{flag.enabled ? 'On' : 'Off'}</strong>
        </span>
        <button type="submit">{flag.enabled ? 'Turn off by default' : 'Turn on by default'}</button>
      </form>

      {flag.overrides.length > 0 ? (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Applies to</th>
                <th scope="col">Value</th>
                <th scope="col">Setting</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {flag.overrides.map((override) => (
                <tr key={override.id}>
                  <td>{TARGET_LABELS[override.targetType] ?? override.targetType}</td>
                  <td>{override.targetValue}</td>
                  <td>{override.enabled ? 'On' : 'Off'}</td>
                  <td>
                    <form action={removeFlagOverride}>
                      <input type="hidden" name="key" value={flag.key} />
                      <input type="hidden" name="id" value={override.id} />
                      <button type="submit">Remove</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <form action={setFlagOverride} className="override-form">
        <input type="hidden" name="key" value={flag.key} />
        <div>
          <label htmlFor={`${flag.key}-type`}>Applies to</label>
          <select id={`${flag.key}-type`} name="targetType">
            <option value="COUNTRY">Country</option>
            <option value="ORGANIZATION_TYPE">Organization type</option>
            <option value="ORGANIZATION">Organization</option>
          </select>
        </div>
        <div>
          <label htmlFor={`${flag.key}-value`}>Value</label>
          <input
            id={`${flag.key}-value`}
            name="targetValue"
            required
            aria-describedby={valueHelpId}
          />
        </div>
        <div>
          <label htmlFor={`${flag.key}-enabled`}>Setting</label>
          <select id={`${flag.key}-enabled`} name="enabled">
            <option value="true">On</option>
            <option value="false">Off</option>
          </select>
        </div>
        <button type="submit">Save override</button>
        <p id={valueHelpId} className="field-help">
          Country code such as IN, a type such as MSP, or an organization ID.
        </p>
      </form>
    </section>
  );
}

export default async function FeatureFlagsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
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
  const { error } = await searchParams;
  const flags = await apiRequest<{ data: FeatureFlag[] }>('/v1/platform/feature-flags');
  if (flags.kind === 'unauthenticated') redirect('/sign-in');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Feature flags</h1>
      <p className="subtitle">
        The most specific setting wins: organization, then country, then organization type, then the
        default. Flags control what is offered and never grant access.
      </p>
      {error ? (
        <Notice title="That change wasn't saved" tone="warning">
          Check the value matches what you chose under Applies to, then try again.
        </Notice>
      ) : null}
      {flags.kind === 'forbidden' ? (
        <Notice title="You don't have access to this">
          This page is for Unyzo platform admins. This attempt was recorded.
        </Notice>
      ) : flags.kind === 'ok' ? (
        flags.data.data.map((flag) => <FlagPanel key={flag.key} flag={flag} />)
      ) : (
        <FailureNotice result={flags} />
      )}
    </AppShell>
  );
}
