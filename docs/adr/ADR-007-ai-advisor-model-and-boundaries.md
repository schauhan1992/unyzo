# ADR-007: AI Advisor model and boundaries

- **Status:** Proposed. This records the direction for a post-launch feature, and nothing is built yet.
- **Date:** 2026-11-09
- **PRD references:** Section 1.2 (non-goals), 2.1 (AI Advisor, post-launch), DO 29, DON'T 28

## Context

The PRD plans an AI Advisor after launch that explains license-optimization evidence and drafts
reports, with no autonomous privileged changes. The owner asked whether it should use Claude or a
self-hosted open model.

## Decision

### Use Claude, through Microsoft Foundry

- **Platform:** Microsoft Foundry is billed through the Azure Marketplace, which fits the Azure-first
  deployment in PRD Section 4. The first-party Claude API is the fallback if Foundry lacks something
  this feature needs.
- **Starting model:** Claude Opus 5.5 (`claude-opus-5-5`). Once an evaluation set built from real
  reports exists, test whether a cheaper model gives answers of the same quality, and switch only on
  measured results.
- **Self-hosting is rejected for now.** It brings fixed GPU and operations costs, usually lower quality
  for careful numerical explanation, and still needs the same security controls. Revisit this only if
  a customer contract forbids sending data to any outside AI provider.

### Boundaries that apply whatever model is used

1. **It advises only.** The Advisor can explain and draft. It cannot assign or remove licenses, change
   subscriptions, delete data or approve its own suggestions. Any action it proposes enters the
   existing human approval flow as a draft (PRD DON'T 28, DO 29).
2. **One organization per request.** The prompt includes only data for the current organization, read
   through the same tenant transaction and row-level security as every other route. No request ever
   combines two organizations.
3. **The facts come from the database.** Savings figures, evidence and dates are calculated by the
   existing deterministic code and passed to the model. The model explains them and does not create
   numbers. Its answers keep the PRD's distinction between estimated and verified savings.
4. **No training on customer data.** Customer data is never used to fine-tune a model.
5. **Identifiers only in logs.** Prompts and responses are not written to application logs, in line with
   the existing audit rules.
6. **Off by default.** It ships behind a per-organization feature flag (ADR-005), with an
   `ai_advisor` flag added in the same change.
7. **It is audited.** Each Advisor request records the organization, user, report and model in the
   audit log. The content itself is not recorded.

## Open items to resolve before building

- **Data residency (unverified):** the first-party API can keep processing in the US only, but that
  control is not available through Foundry, and processing inside India has not been confirmed. Check
  which Foundry regions offer Claude, and whether customers in each market accept them.
- **Retention terms:** confirm Microsoft's and Anthropic's retention terms for Unyzo's contract. Some
  top Claude models require 30-day retention, and zero data retention needs a separate agreement.
- **Customer consent:** decide whether each organization must opt in before its data is sent to an AI
  provider, and how that is shown in the product and the privacy policy.
- **Evaluation:** build a set of real explanation and report tasks, with expected answers, before
  launch. Use it to choose the model and to catch regressions.
- **Cost controls:** set per-organization usage limits, and decide whether Advisor use is part of the
  subscription or a metered charge.

## Consequences

- No AI code or dependencies are added until the feature is scheduled after launch.
- Phase 1–2 work continues to produce the explainable evidence the Advisor will rely on. That
  deterministic engine remains the source of truth.
- Changing model or provider later is an implementation change behind these boundaries, not a
  redesign.
