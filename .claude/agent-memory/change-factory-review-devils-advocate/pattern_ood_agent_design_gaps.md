---
name: pattern-ood-agent-design-gaps
description: Recurring gaps in ood-agent (Connect/OAuth) designs found by adversarial review, verified against server/http/app.ts and server/connect.ts on 2026-12-04
metadata:
  type: project
---

Designs for ood-agent Connect tend to miss how existing machinery interacts with the new flow. Check these first.

- Connections.set()/clear() bump the generation and fire onChange, which stops running children (agent/run.ts ConnectionChanged). Any new write path (OAuth refresh) that uses set() kills other conversations' running turns.
- Connections are keyed by server name only, not profile. Profiles that redefine a server share one credential.
- profileOf() reads the X-OOD-Profile header the page sends. A browser navigation (OAuth callback) never carries it, so any "profile must match" check at the callback fails.
- checkSite for GET allows only same-origin/none; an IdP on the same registrable domain gives same-site, so the callback exemption must accept every Sec-Fetch-Site value.
- Token lifetime vs turn_seconds (600): fine for Globus (48h), not for Keycloak (5 min default).
- "All URLs https" conflicts with a local Keycloak test container; the model-endpoint loopback rule needs port <1024.
- PUN idle-out (Passenger idle time) can drop memory-only pending state while the user is at the IdP.

**Why:** found in the 2026-12-04 OAuth design review. **How to apply:** re-verify against current code, then check each new design against this list.
