# Editorial & Organic Growth Strategy — `blogs.redwan.work`

> Companion strategy note to the technical SEO remediation pass. Focused on turning single-visit organic CVE traffic into repeat practitioner readership and qualified inquiries for [`redwan.work/services`](https://redwan.work/services).

---

## 1. Current Content Diagnosis

Recent publications skew heavily toward narrow CVE and kernel/protocol exploit deep dives (for example, individual `nf_tables`, `io_uring`, or single-release RCE analyses). While these articles establish technical depth and practitioner credibility, they have three structural limitations for sustained organic growth:

1. **Tiny, short-lived search demand** — Individual CVE queries peak briefly around disclosure windows and drop off steeply.
2. **Low repeat-visit hooks** — Narrow advisories rarely link up into evergreen reference pillars that engineers bookmark and return to.
3. **Weak commercial-intent alignment** — CTOs, CISOs, and engineering leads searching for security engagements rarely search by obscure kernel CVE numbers; they search for methodology, assessment workflows, compliance/audit readiness, and detection architecture.

---

## 2. Recommended Evergreen Pillar Mix

Balance ongoing CVE/research notes (30–40%) with high-utility **evergreen pillar guides** (60–70%) mapped directly to `redwan.work`'s real consulting services:

| Evergreen Pillar | Example Practitioner Topics | Target Reader | Service Pathway |
| :--- | :--- | :--- | :--- |
| **1. Penetration Testing Methodology & Reporting** | Scoping a grey-box pentest, reproducible PoC writing, CVSS vs. business-impact risk prioritization, executive summary templates, retesting workflows | CTOs, Engineering Managers, AppSec teams | `redwan.work/services` (VAPT / Pentesting) |
| **2. Web Application Security Testing (OWASP / Auth / RBAC)** | Broken access control & IDOR testing matrices, OAuth/OIDC & JWT validation pitfalls, SSRF hardening in cloud apps, API rate-limiting and tenant isolation audits | Full-stack Engineers, AppSec Engineers | `redwan.work/services` (Web & API Security Audits) |
| **3. Vulnerability Assessment & VAPT Workflows** | Continuous vulnerability triage without alert fatigue, separating scanner noise from exploitable paths, patch SLA governance, cloud IAM misconfiguration checklists | DevSecOps, Infrastructure Leads | `redwan.work/services` (Cloud & Infra VAPT) |
| **4. SIEM / Wazuh Detection Engineering** | Writing low-false-positive Wazuh rules & Sigma conversions, Windows Event ID & Sysmon baseline tuning, Linux `auditd`/eBPF telemetry pipelines, alert validation labs | SOC Analysts, Blue Team Engineers | `redwan.work/services` (Detection & SOC Hardening) |
| **5. Cybersecurity Incident Response Playbooks** | First-hour containment checklists (compromised IAM keys, web shell triage, suspicious DC authentication), forensic artifact collection, post-incident root-cause templates | IT Leads, Incident Responders, CISOs | `redwan.work/services` (IR & Hardening) |

---

## 3. Hub-and-Spoke Internal Linking Model

- **Spoke → Pillar**: Every CVE or exploit deep dive should link back to its parent evergreen pillar (e.g., an AD CS ESC13 post links to an Active Directory Pentesting & Hardening pillar; an AWS ECS escalation post links to a Cloud VAPT Checklist).
- **Pillar → Service**: Every evergreen pillar naturally links to `https://redwan.work/services` and `https://cal.com/redwancse` at contextually relevant decision points (such as scoping checklists or remediation verification steps).
- **Theme-level reinforcement**: Single-post pages now render server-side **Recent Publications** fallbacks hydrated from the live feed (excluding the current post), a **Continue Reading** topic-cluster discovery block, and direct **Master Archive**, **RSS**, and **Follow on Google** links.

---

## 4. Publishing Hygiene & Guardrails

Enforced in [`scripts/publish-from-drive.ts`](../scripts/publish-from-drive.ts):

- **Title length**: Target `<= 60` characters (`validateSeoTitleLength` warns loudly above 65 chars). Put the primary keyword and differentiator in the **first 35 characters** to avoid Blogger slug truncation collisions (`_012345...html`).
- **Slug collision guard**: `detectSlugPrefixCollision` blocks new publishes that collide with an existing post's ~38-char truncated slug prefix within the same `YYYY/MM`. Never delete or rename existing published URLs without 1-to-1 Blogger 301 custom redirects.
- **Canonical labels**: `normalizeCanonicalLabel` maps duplicate variants (`AI Security & AI Engineering` → `AI Security`, `Cloud & Infra Security` → `Cloud & Infrastructure Security`, `DFIR, Architecture & Technical Case Studies` → `DFIR & Architecture`, `Software Engineering & DevSecOps` → `DevSecOps`). Keep `/search` disallowed in `robots.txt` + `noindex, follow` for crawl-budget protection.
- **Search descriptions**: Every post populates `customMetaData` with a unique 120–155 character summary via `extractSearchDescription`.

---

## 5. Explicit Off-Brand Exclusions

Do **not** publish consumer support or off-brand topics to chase raw search volume. Specifically exclude:

- Instagram, Facebook, TikTok, WhatsApp, or Gmail hacked account recovery tutorials
- Consumer antivirus roundups, VPN affiliate listicles, or phone-cleaning guides
- Thin news rewrites or fabricated metrics/benchmarks

Every publication must reinforce enterprise security engineering, VAPT, detection engineering, and defensive architecture.
