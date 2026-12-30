# LangHire Local Co-Pilot (Chrome MV3 Extension)

Local-first Chrome Manifest V3 Side Panel extension for organizing job listings, following verified public company job boards, and review-filling external ATS applications without auto-submitting.

## Core Guarantees
- **Click-only LinkedIn capture:** Temporary `activeTab` capture only when you press `Alt+Shift+L` or right-click **Save Job to LangHire**. Zero background scraping, zero session cookie reads.
- **273 verified public company boards:** Read-only JSON sync for Greenhouse, Lever, and Ashby boards with local filtering.
- **Two-stage review-fill:** Deterministic Stage A matching (profile, stored PDF resumes up to 5 files, domain-aware Q&A bank) across multi-frame ATS forms on Greenhouse, Lever, Ashby, Workday, iCIMS, and SmartRecruiters, followed by optional Stage B BYO-LLM drafting (OpenAI, Anthropic, Gemini, OpenRouter, local Ollama, or local OpenAI-compatible server) that excludes contact details (email, phone, street address) from prompts.
- **Human-only submission:** Never clicks Submit automatically.
- **Encrypted local vault & zero telemetry:** API keys encrypted with PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM; session state restricted to `TRUSTED_CONTEXTS`; zero analytics or remote backend.

## Development & Verification

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test:manifest
pnpm test:unit
pnpm test:e2e
pnpm package:cws
```

Load `dist/` in Chrome at `chrome://extensions` with **Developer mode** enabled, or download the audited archive from GitHub Releases.

## Documentation
- [Chrome Web Store listing and permission justifications](./CHROMEWEBSTORE.md)
- [Empirical verification evidence](./spikes/evidence/spike-evidence.md)
- [Privacy Policy](https://dja0086.github.io/langhire-local-copilot/privacy/)
