-- Synthetic local-development data only. Names and domains are fictional and every identity uses
-- the dev issuer, which the API refuses to accept in production. Safe to run repeatedly.

INSERT INTO organizations (id, name, type, country_code, currency) VALUES
  ('10000000-0000-4000-8000-000000000001', 'Acme Widgets (demo)', 'BUSINESS', 'IN', 'INR'),
  ('10000000-0000-4000-8000-000000000002', 'Northwind Traders (demo)', 'BUSINESS', 'IN', 'INR'),
  ('10000000-0000-4000-8000-000000000003', 'Bluebridge MSP (demo)', 'MSP', 'IN', 'INR')
ON CONFLICT (id) DO NOTHING;

INSERT INTO users (id, email, display_name) VALUES
  ('20000000-0000-4000-8000-000000000001', 'asha.owner@acme.example.test', 'Asha (Acme owner)'),
  ('20000000-0000-4000-8000-000000000002', 'ravi.auditor@acme.example.test', 'Ravi (Acme auditor)'),
  ('20000000-0000-4000-8000-000000000003', 'nia.owner@northwind.example.test', 'Nia (Northwind owner)'),
  ('20000000-0000-4000-8000-000000000004', 'tej.tech@bluebridge.example.test', 'Tej (Bluebridge technician)'),
  ('20000000-0000-4000-8000-000000000005', 'priya.admin@unyzo.example.test', 'Priya (Unyzo platform admin)')
ON CONFLICT (id) DO NOTHING;

INSERT INTO external_identities (issuer, subject, user_id) VALUES
  ('urn:unyzo:dev', 'acme-owner', '20000000-0000-4000-8000-000000000001'),
  ('urn:unyzo:dev', 'acme-auditor', '20000000-0000-4000-8000-000000000002'),
  ('urn:unyzo:dev', 'northwind-owner', '20000000-0000-4000-8000-000000000003'),
  ('urn:unyzo:dev', 'bluebridge-tech', '20000000-0000-4000-8000-000000000004'),
  ('urn:unyzo:dev', 'platform-admin', '20000000-0000-4000-8000-000000000005')
ON CONFLICT (issuer, subject) DO NOTHING;

-- Priya has a platform role and no organization membership, so she sees no customer data.
INSERT INTO platform_role_assignments (id, user_id, role_id, granted_by)
SELECT '60000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000005', r.id, 'dev seed'
FROM roles r WHERE r.code = 'platform_admin'
ON CONFLICT (id) DO NOTHING;

INSERT INTO organization_members (id, organization_id, user_id) VALUES
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001'),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002'),
  ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000003'),
  ('30000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000004')
ON CONFLICT (id) DO NOTHING;

INSERT INTO role_assignments (id, organization_id, membership_id, role_id)
SELECT v.id::uuid, v.organization_id::uuid, v.membership_id::uuid, r.id
FROM (VALUES
  ('40000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'business_owner'),
  ('40000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002', 'business_auditor'),
  ('40000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000003', 'business_owner'),
  ('40000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000003', '30000000-0000-4000-8000-000000000004', 'partner_technician')
) AS v (id, organization_id, membership_id, role_code)
JOIN roles r ON r.code = v.role_code
ON CONFLICT (id) DO NOTHING;

-- Bluebridge has an approved relationship with Acme but no access grant: it must see nothing.
INSERT INTO organization_relationships (id, provider_org_id, customer_org_id, type, status) VALUES
  ('50000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', 'MSP', 'ACTIVE')
ON CONFLICT (id) DO NOTHING;
