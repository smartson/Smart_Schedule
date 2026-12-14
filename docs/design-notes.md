# Design notes

This build implements the imaging appointment booking app functional design (BR-01 to BR-48, NFR-09 to NFR-12) together with the wait list requirements it carries forward (FR-01 to FR-98, NFR-01 to NFR-08). This note records what is covered, the defaults chosen where the design left a question open, and what is not built yet.

## Defaults chosen for the open questions

| Open question | Default in this build | Where to change it |
|---|---|---|
| Which sites use option A (site system is the record) and which option B (app is the record)? | Each site carries a `record_mode` of A or B (the demo alternates). The app is the calendar of record in both modes for now, because no site interface is connected. | `sites.record_mode`; an adapter per mode is the next step (see below). |
| Book staff as resources in the first release, or only scanners and rooms? | Scanners (the room is part of the scanner) plus two staff resources: **radiologist cover** for contrast, shared and non-exclusive (it must be on duty for the whole exam), and an **anaesthesia team**, exclusive (it must be free). Technologists are not booked. | Resources have `type` and `exclusive`; exam types list the resource types they need. |
| Share of capacity reserved for P1/P2 and for the hub, and when each releases | P1/P2 reserve 15 % of each scanner-day's open slots, released 24 hours before; hub reserve 5 %, released 72 hours before; contrast blocks released to other exams 48 hours before. The demo site S08 has an example site rule with a 10 % P1/P2 reserve and no hub reserve. | Policy page, per site and modality. |
| May the hub book directly into site calendars, or only request a booking? | The hub may book directly, but only into open and hub-reserve slots (and contrast blocks for contrast exams), and only for hub referrals. | `allocationAllows` in `calendar.ts`. |
| Who contacts patients for hub referrals? | The site, through this app. The hub receives every event and the expected week. | `messages.ts`. |
| Is text messaging approved, and on which consent model? | Messages go only to channels the patient consented to (text, email, voice), falling back to a letter. Nothing is actually sent: messages are written to an outbox. | `patients.consent`; outbox in `messages`. |
| Extend the routing simulator to model calendars and policy rules? | Not in this build. Each policy version can be exported as JSON with the fields the simulator uses (BR-36). | `GET /api/policies/:id/export`. |

Other defaults:

- **Site cancellation and downtime** rebook the patient directly into the best slot at or before target and tell them, with a link to ask for a different time, rather than holding offers. This keeps P1 and P2 patients from waiting on a reply. P3 and P4 patients keep the minimum notice, so nobody is moved to an hour from now.
- **Backfill** holds the whole freed run for the wave, offers it to up to three ranked short-notice patients whose request fits, and re-holds just the part the accepting patient needs. Any leftover part starts its own backfill. Waves stop at the notice cutoff (2 hours), then the slot is offered to the hub.
- **Expected week** walks the ranked list through each day's free bookable minutes inside the horizon and template minutes beyond it, less the reserve shares and the recent daily inflow of P3 referrals. It is an estimate, shown as a week.
- **P3 guard** is on for a site and modality when the 90th percentile projected P4 wait (referral to expected week) is over 28 days.
- **Prep lead time** (bloodwork before contrast) applies to P3 and P4 only; P1 and P2 are not held back by it.
- **Ranking** is days left to target net of paused days and any documented override, then referral date. P2 patients go straight to booking.

## Requirement coverage

| Area | Requirements | Status |
|---|---|---|
| Resources and calendars | BR-01, BR-02, BR-03, BR-04, BR-05, BR-06, BR-07, BR-08 | Built and tested |
| System of record | BR-09 | Mode stored per site; site-system adapters not built |
| Reconciliation | BR-10 | Not built (needs a site interface) |
| Matching | BR-20 to BR-26 | Built and tested |
| Policy | BR-30 to BR-35 | Built and tested; BR-36 export built |
| Workflows | BR-40 to BR-48 | Built and tested |
| Intake | FR-01 to FR-06 | Built (fax and eReferral are sources on the form; no fax or eReferral feed) |
| Triage and ranking | FR-10 to FR-15 | Built and tested |
| Expected date | FR-20 to FR-23 | Built |
| Validation | FR-30 to FR-33 | Built (clerk call, patient link, call list after the attempt limit) |
| Booking | FR-40 to FR-44 | Built; FR-41 writes to the app's calendars only |
| Backfill | FR-50 to FR-54 | Built and tested |
| Patient communication | FR-60 to FR-65 | Built to an outbox; no text, email or voice provider connected |
| Hub integration | FR-70 to FR-75 | Built as events and API; no Ontario Health interface connected |
| Dashboards | FR-80 to FR-83, FR-85 | Built; FR-84 WTIS export not built |
| Configuration | FR-90 to FR-93 | Built (templates are versioned in the database; no template editor screen yet) |
| Audit, privacy, security | FR-95, FR-96, FR-97 | Built (append-only, hash-chained audit; site scoping; no clinical detail in patient messages) |
| Retention | FR-98 | Not built |
| NFR-09 to NFR-12 | Hold or commit under 2 s, events within 30 s, no double-booking, matching under 5 s | Met on the demo data on a laptop; no load test yet |

## Not built yet

- Real sign-in. The API trusts an `x-user-id` header naming a demo user. Replace it with the hospital identity provider (OIDC or SAML) before any real use.
- HL7 v2 SIU and FHIR Slot, Appointment and ServiceRequest adapters for option A sites, nightly reconciliation, and catch-up after a link outage (NFR-01, NFR-08, BR-10).
- Ontario Health Central Intake interfaces (eReferral, EDT, Provincial Care Coordination Gateway) (NFR-02).
- Text, email and voice providers; consent capture screens; message template editor.
- WTIS export (FR-84), PHIPA retention and disposal (FR-98), encryption at rest, Canadian hosting (NFR-03).
- Resource and template editing screens (the API accepts new resources with templates; the demo seeds the rest).
- A full WCAG 2.1 AA audit (NFR-04). Screens use labelled controls, visible focus, keyboard-reachable rows and AA colour contrast, but have not been tested with a screen reader.
