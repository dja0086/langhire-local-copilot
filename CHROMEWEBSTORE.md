# Chrome Web Store Listing: LangHire Local Co-Pilot

> Last Updated: 2026-12-30

## Store Listing

**Extension Name**
LangHire Local Co-Pilot

**Short Description**
Save LinkedIn job listings on click, follow public company job boards, and review-fill external applications locally in your browser.

**Detailed Description**
Organize open job roles and review-fill repetitive application forms locally in your Chrome side panel while keeping your personal data on your own device.

Save job listings with a single click or keyboard shortcut as you browse, or follow open roles directly from supported public company job boards. Store up to five PDF resumes locally, reuse saved answers to common screening questions, and optionally connect your own AI provider key or local model server to draft answers for remaining open-ended questions.

HOW TO USE
1. Click the toolbar icon to open the side panel and upload your resume PDF to pre-fill your local profile.
2. Subscribe to companies from the built-in public board directory, or right-click any job page and choose Save Job to LangHire (Alt+Shift+L).
3. Open a supported external application form and click Fill This Page.
4. Review every pre-filled field and suggested answer in the side panel, then click the page's own Submit button yourself. LangHire never clicks Submit automatically.

PRIVACY
Your profile, resumes, saved jobs, and question bank stay on your device. LangHire runs zero analytics, zero tracking scripts, and zero developer backend servers. Data only leaves your browser when you optionally request AI-drafted answers using your own provider key, and contact details (email, phone, street address) are excluded from AI prompts.

SUPPORT
Report bugs or request features at https://github.com/dja0086/langhire-local-copilot/issues

**Category**
Productivity

**Single Purpose**
Organize job listings locally and assist candidates with filling external job application forms under manual review.

**Primary Language**
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
| :--- | :--- | :--- | :--- |
| Store Icon [REQUIRED] | 128x128 PNG | Ready | `public/icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280x800 PNG | Ready | `store/screenshot-1-sidepanel.png` |
| Screenshot 2 [RECOMMENDED] | 1280x800 PNG | Ready | `store/screenshot-2-review-card.png` |
| Screenshot 3 [RECOMMENDED] | 1280x800 PNG | Ready | `store/screenshot-3-boards.png` |
| Small Promo Tile [RECOMMENDED] | 440x280 PNG | Ready | `store/promo-small.png` |

## Permissions Justification

| Permission | Type | Justification |
| :--- | :--- | :--- |
| `sidePanel` | permissions | Displays the persistent job list, profile editor, and field-review panel beside the active job application tab. |
| `storage` | permissions | Persists user preferences, encrypted AI API key vault, and temporary open-vault session state locally inside the browser. |
| `scripting` | permissions | Injects one-shot job-capture and form-fill scripts strictly when the user clicks Save Job or Fill This Page. |
| `activeTab` | permissions | Grants temporary access to read the currently visible job page only when the user invokes the Save Job context menu or Alt+Shift+L shortcut, avoiding broad LinkedIn host permissions. |
| `contextMenus` | permissions | Adds the right-click "Save Job to LangHire" menu item on HTTPS pages. |
| `alarms` | permissions | Runs optional user-enabled periodic board refreshes and automatic idle locking of the encrypted API key vault. |
| `tabs` | permissions | Reads the active tab's URL and title inside the persistent side panel as the user switches tabs so LangHire can match open job pages against saved jobs and display whether form-fill access is granted for that site (one-shot `activeTab` is insufficient because side panel button clicks do not trigger `activeTab` and permission requests must run synchronously on click). |
| `https://boards-api.greenhouse.io/*` | host_permissions | Fetches public read-only job listings for Greenhouse company boards the user subscribes to. |
| `https://api.lever.co/*` | host_permissions | Fetches public read-only job listings for Lever company boards the user subscribes to. |
| `https://api.ashbyhq.com/*` | host_permissions | Fetches public read-only job listings for Ashby company boards the user subscribes to. |
| `https://*.greenhouse.io/*`, `https://*.lever.co/*`, `https://*.ashbyhq.com/*`, `https://*.myworkdayjobs.com/*`, `https://*.icims.com/*`, `https://*.smartrecruiters.com/*` | optional_host_permissions | Requested individually on explicit click when the user asks LangHire to fill an application form on one of these six supported ATS platforms (including embedded ATS frames). |
| `https://api.openai.com/*`, `https://api.anthropic.com/*`, `https://generativelanguage.googleapis.com/*`, `https://openrouter.ai/*`, `http://localhost/*`, `http://127.0.0.1/*` | optional_host_permissions | Requested individually only for the single AI provider or local loopback AI server (Ollama or local OpenAI-compatible server on localhost/127.0.0.1) the user explicitly selects for optional screening-question drafting. Production builds never inject form-fill scripts into loopback origins. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No (developer collects zero user data; all storage is local on-device, and optional AI calls go directly from the user's browser to the user's own configured provider).

| Data Type | Collected by Developer? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
| :--- | :--- | :--- | :--- | :--- |
| Personally identifiable info | No | Only non-contact career summary (headline, work history, education, skills) sent to user-chosen AI provider if optional AI drafting is used; email/phone/street excluded | Local profile storage and user-triggered application form fill | No (only user's own BYO-LLM provider when opted in) |
| Health info | No | No | Not collected | No |
| Financial info | No | No | Not collected | No |
| Authentication info | No | Only user's own AI API key sent to their selected provider endpoint | Authenticate user's BYO-LLM requests | No |
| Personal communications | No | No | Not collected | No |
| Location | No | No | Local profile city/country matching | No |
| Web history | No | No | Active tab URL matched locally only | No |
| User activity | No | No | Zero analytics or telemetry | No |
| Website content | No | Truncated job description and unmapped form field labels sent to user's BYO-LLM only when AI drafting is invoked | Save job details on click and map form fields | No |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL:** `https://dja0086.github.io/langhire-local-copilot/privacy/` (live static HTTPS disclosure hosted on GitHub Pages with zero GA4, zero Cloudflare RUM, and zero cookies).

## Distribution

**Visibility:** Public
**Regions:** All regions

## Version History

| Version | Date | Changes | Status |
| :--- | :--- | :--- | :--- |
| 0.1.0 | 2026-12-30 | Initial Manifest V3 local-first release with narrow 6-ATS optional host permissions (no wildcard `https://*/*`), verified 1280x800 and 440x280 store PNG assets, and audited `release/langhire-local-copilot-v0.1.0.zip` | Rejected (Yellow Argon keyword spam on ATS brand list) |
| 0.1.0 (listing fix) | 2026-12-31 | Removed third-party ATS/platform brand lists from Store Listing Description to resolve automated Yellow Argon rejection; no package changes required | Ready for resubmission |

## Review Notes

### Stage 1 Policy Decision (`A-B1`)
Locked v1 `optional_host_permissions` to the 6 major ATS suffixes (`greenhouse.io`, `lever.co`, `ashbyhq.com`, `myworkdayjobs.com`, `icims.com`, `smartrecruiters.com`) plus explicit BYO-LLM origins, omitting broad `https://*/*` from v1.0 to avoid extended manual CWS review delays. Custom arbitrary-domain form fill can ship as an opt-in v1.1 expansion once store standing is established.
