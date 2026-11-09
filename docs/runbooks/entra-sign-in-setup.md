# Microsoft Entra sign-in: setup and live checks

The automated tests use a fake Entra at the HTTP boundary, so they prove Unyzo's logic but not
Microsoft's behaviour. **UNY-003 is not done until the live checks below pass.** Use a test tenant,
not a customer's.

## 1. Register the application

In the [Microsoft Entra admin center](https://entra.microsoft.com), go to **App registrations** and
choose **New registration**:

| Setting                 | Value                                                              |
| ----------------------- | ------------------------------------------------------------------ |
| Name                    | `Unyzo (local)`, with a separate registration for each environment |
| Supported account types | Accounts in any organizational directory (multitenant)             |
| Redirect URI            | Platform **Web**, value `http://localhost:3100/auth/callback`      |

Then:

1. **Optional claim (required by Unyzo):** the ID token must carry `amr`. Without it, every sign-in
   fails with the MFA message, and the API logs `Sign-in without MFA amr=missing`. The **Token
   configuration** picker doesn't list `amr`, so add it in **Manifest** (Microsoft Graph App
   Manifest) by setting `optionalClaims` to:

   ```json
   {
     "accessToken": [],
     "idToken": [{ "name": "amr", "source": null, "essential": false, "additionalProperties": [] }],
     "saml2Token": []
   }
   ```

   After saving, **Token configuration** lists `amr` with a warning icon. That is expected, and the
   claim is still issued.

2. **Front-channel logout and post-logout:** under **Authentication**, add
   `http://localhost:3100/sign-in` if the portal asks for logout addresses.
3. **Implicit grant:** leave ID token and access token unticked. Unyzo doesn't use them.
4. **API permissions:** leave only the delegated `User.Read` default or remove it. Sign-in needs just
   `openid`, `profile` and `email`.
5. **Client secret:** under **Certificates & secrets**, create one with a short expiry, and copy the
   value. Never commit it.

## 2. Configure the API

Edit your local `.env`, which git ignores:

```text
AUTH_PROVIDER=entra
ENTRA_CLIENT_ID=<Application (client) ID>
ENTRA_CLIENT_SECRET=<client secret value>
WEB_BASE_URL=http://localhost:3100
```

Open the web app at `http://localhost:3100`, not `127.0.0.1`, so the address matches the redirect URI.

## 3. Give yourself access

Sign-in only succeeds for a provisioned identity. Try signing in first: the page shows your tenant ID
and object ID. Then run this with your own values. The organization ID comes from your database. The
seeded Acme organization is `10000000-0000-4000-8000-000000000001`.

```bash
pnpm db:provision-user --tenant-id <tenant-id> --object-id <object-id> --email <email> --name "<name>" --organization-id <organization-id> --role business_owner --operator "<your name>"
```

## 4. Live checks

Record the date, tenant and result of each check.

| #   | Check                                                                          | Expected result                                          |
| --- | ------------------------------------------------------------------------------ | -------------------------------------------------------- |
| 1   | Sign in with MFA, as a provisioned user                                        | Overview page for your organization                      |
| 2   | Inspect the ID token's `amr` value, using logs or a debug run in a test tenant | Contains `mfa`                                           |
| 3   | Sign in with a password only, in a tenant without MFA enforcement              | "Multi-factor authentication is required", no session    |
| 4   | Sign in as an unprovisioned user                                               | "Doesn't have access yet", with both IDs shown           |
| 5   | Sign in with a personal Microsoft account                                      | Refused by Microsoft or by Unyzo, with no session        |
| 6   | Sign in from a second tenant, as a user who must consent                       | Consent prompt, then the no-access or success page       |
| 7   | Sign out                                                                       | Returns to `/sign-in`. Going back doesn't restore access |
| 8   | Cancel at the Microsoft prompt                                                 | "Sign-in was not completed"                              |
| 9   | Leave the Microsoft prompt open for over 10 minutes, then finish               | "That sign-in expired"                                   |
| 10  | Tenant using a third-party identity provider, if available                     | Record whether `amr` contains `mfa` (see ADR-004)        |

### Results

2026-11-09, local registration, a test tenant (`*.onmicrosoft.com`, multitenant app):

| #    | Result                                                                                  |
| ---- | --------------------------------------------------------------------------------------- |
| 1    | Pass: overview page for the provisioned organization                                    |
| 2    | Pass, indirectly: refused with `amr=missing` before the claim was added, accepted after |
| 3    | Not run                                                                                 |
| 4    | Pass: "Doesn't have access yet", with tenant ID and object ID                           |
| 5    | Pass: Microsoft refused the personal account before Unyzo saw a token                   |
| 6    | Not run                                                                                 |
| 7    | Pass: returned to `/sign-in`, and going back stayed on `/sign-in`                       |
| 8–10 | Not run                                                                                 |

## 5. Before production

- Use a separate registration, with an `https` redirect URI.
- Move the client secret to Azure Key Vault (UNY-007), and prefer a certificate credential.
- Complete publisher verification, because customers' tenants may block unverified multi-tenant apps.
  This has not been reviewed for Unyzo yet.
