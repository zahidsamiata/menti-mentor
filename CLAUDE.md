# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> ⚠️ GÜNCELLEME (2026-08-27, belge bilançosu madde 124 — grep-kanıtlı denetim): Bu dosyadaki bayat "kod-gerçeği" iddiaları düzeltildi (model sayısı 5→38, silinmiş `iceBreaker.ts`/`matchReason.ts`/`llmRateLimiter` referansları, LLM içsel çelişkisi, etiket uzunlukları). Düzeltmeler koddan doğrulandı (`backend/prisma/schema.prisma`, `src/`). Kaynak: `docs/raporlar/bilanco/`.

## Project Overview

**Menti-Mentor** — a multi-tenant SaaS backend for mentor-mentee matching. Written in TypeScript (Node.js, Express 5), backed by PostgreSQL via Prisma. **Scoring and ranking are purely mathematical (no LLM).** The former OpenAI ice-breaker path has been **removed** (`iceBreaker.ts`, `matchReason.ts` and `llmRetry.ts` all deleted), and the unused OpenAI env settings were removed too (KARAR-28 A).

## Commands

```bash
npm run dev                # Start dev server with tsx watch
npm run build              # Compile TypeScript → dist/
npm start                  # Run compiled output (production)
npm run lint               # ESLint
npm run format             # Prettier

npm run prisma:generate    # Regenerate Prisma client after schema changes
npm run prisma:migrate:status  # Read-only: list applied/pending migrations
# npm run prisma:migrate   # ⛔ GUARDED (AJ-57) — runs `prisma migrate dev` only with MENTI_TEHLIKELI_DB_ONAY=migrate-dev;
#                          # migrate dev may RESET the DB and auto-run prisma/seed.ts (deleteMany). LIVE = LOCAL SAME DB.
#                          # Schema changes: root CLAUDE.md § Migration Kuralı (IF NOT EXISTS SQL + db execute + migrate resolve).
# npm run seed             # ⛔ GUARDED (AJ-57) — never run (root CLAUDE.md § CANLI = LOKAL AYNI DB).
npm run prisma:studio      # Open Prisma Studio GUI
```

Environment setup: copy `.env.example` → `.env` and fill in `DATABASE_URL`, `JWT_SECRET`, and `DEFAULT_TENANT_ID`.

## Architecture

### Request Flow

```
HTTP → tenant middleware (X-Tenant-Id header required) → controller → service → Prisma
```

Every request must carry `X-Tenant-Id`. The `tenant.ts` middleware validates it and attaches a `TenantContext` to `req`. All database queries are scoped to that tenantId.

### Core Modules

| Path | Responsibility |
|------|---------------|
| `src/server.ts` | Express app + route registration |
| `src/config.ts` | Environment variable validation/export |
| `src/db.ts` | Prisma client singleton |
| `src/middleware/tenant.ts` | X-Tenant-Id extraction and validation |
| `src/services/scoring.ts` | Sector (60%) + DISC (40%) score computation |
| `src/services/matching.ts` | `rankMentisForMentor` (mentor→menti) + `rankMentorsForMenti` (menti→mentor) — sorts candidates by score |
| `src/services/tenantSharing.ts` | Cross-tenant pool logic (`isSharedPoolActive` flag) |
| `src/controllers/` | HTTP handlers for tenants, users, matching, requests |

> ⚠️ `iceBreaker.ts`, `matchReason.ts` and `llmRetry.ts` (`fetchWithRetry`) were all **deleted** (LLM path removed; `llmRetry.ts` had 0 imports after its only consumer `matchReason.ts` was removed — Faz 1b, G10-01).

### Data Model (Prisma)

**45 models** (see `schema.prisma`; `grep -c '^model ' backend/prisma/schema.prisma`). Frequently referenced: `Tenant`, `User`, `TenantMembership`, `VisibilityOptIn`, `MatchRequest`, `Match`, `Meeting`, `Feedback`, `Question`, `UserResponse`, `Conversation`/`Message`, `Club`, `JobListing`.

- All tenant-scoped tables carry a `tenantId` foreign key.
- `UserRole`: `ADMIN | MENTOR | MENTI`
- `DiscType` drives the 40% personality compatibility score via a hardcoded matrix in `scoring.ts`.
- `MatchTargetType`: `USER | JOB_LISTING` — match requests are polymorphic to support a future job board.

### Key Business Rules

1. **Tenant isolation** — tenants share the candidate pool only when both have `isSharedPoolActive = true`.
2. **Opt-in gate** — a mentor must approve a menti's `VisibilityOptIn` before profile details are revealed.
3. **LLM removed** — `iceBreaker.ts`, `matchReason.ts` and `llmRetry.ts` were **deleted** (not merely decommissioned). ~~Mentis write their own `requestMessage` on `VisibilityOptIn` (Akış B) and on `MatchRequest`.~~ ⚠️ DÜZELTME (2026-09-19, kod-teyitli): the live menti niyet mektubu is written **only via `Meeting.requestMessage`** (`schema.prisma:559`, set at `meetingController.ts` book/create). "Akış B" (menti-driven `VisibilityOptIn`) was **deleted** (`09-DURUM.md:413`); the `VisibilityOptIn.requestMessage` field still exists (`schema.prisma:407`) but no flow writes it. `MatchRequest.requestMessage` (`schema.prisma:445`) is written only by `POST /api/requests` (`requestController.ts:60`) which has **no frontend caller**; the live conversation path creates `MatchRequest` **without** `requestMessage` (`conversationController.ts:154`) → always NULL. Kaynak: panel denetimi PR #186, BY-5/Ç-1. No OpenAI call path or env setting remains.
4. **Scoring** — purely mathematical (no LLM): sector tag overlap (60%) + DISC matrix (40%).

### ES Modules

The project uses `"type": "module"` (ESM). All imports must use explicit `.js` extensions even for TypeScript source files (e.g., `import { foo } from './foo.js'`).

---

## Analytics & Compliance Standards

### PII vs Analytical Data Segregation

All data in this system is classified into two categories. Code must never mix them:

| Category | Fields | Rules |
|---|---|---|
| **PII (Personal Identifiable Information)** | `fullName`, `email`, `bioSummary`, `expertiseDetails`, `targetAudience`, `volunteerHistory`, `pastProjects`, `education`, `selfProfile`, `discVector`, `discType`, `temperamentJson`, `iceBreaker`, `requestMessage`, `UserProfile.schools`, `UserProfile.companies`, `UserProfile.communities`, `UserProfile.discD/I/S/C`, `UserProfile.oceanO..N`, `UserProfile.archetype`, `PlatformFeedback.message` (PN-12), `User.websiteUrl` (KARAR-2), `MeetingCheckIn.nextStep` (free text; only its author reads it), `InvitationLink.email` (U-12C — invitee address; visible only to that tenant's admins, never in the JWT; join preview returns it masked) | Never expose in aggregate analytics. Covered by KVKK Art.7 / GDPR Art.17. Subject to anonymization and hard-delete. `schools/companies/communities` re-identify a person (school+company); keep out of KPI/aggregate/export. |
| **Analytical (Non-PII)** | `sectorTags`, `role`, `tenantId`, `createdAt`, `npsScore`, `starRating`, `isActive`, `rematchCount`, `expectationCategories`, `timeCommitment`, `mentiNeeds`, `mentorStrengths`, `supportApproach`, `priorityValue`, `UserProfile.skillTags`, `UserProfile.goalTags`, `UserProfile.industryCode`, `UserProfile.yearsExp`, `MeetingCheckIn.stepResult` (k-anonymous aggregate only; never per person, not even to the admin) | Safe for aggregate reporting. May appear in KPI dashboards. Must NOT be linked to specific user identity in any exported report. `mentiNeeds`/`mentorStrengths`/`supportApproach`/`priorityValue` (üç soru S1/S2/S3): aggregate KPI güvenli AMA §10.3 görünürlük — S1 (`mentiNeeds`) karşı tarafa SEÇİM ekranında GÖSTERİLMEZ, admin'e yalnız k-anonim TOPLU. |

### Compliance Rules for Claude Code

1. **Never add a new field** to any user-facing select/export without classifying it as PII or Analytical first.
2. **Analytics endpoints** (`/api/analytics/*`, `/api/admin/kpi`) must return only aggregate counts, averages, and distributions — never row-level PII.
3. **gdprService.ts** is the single source of truth for KVKK/GDPR operations. All anonymization/deletion logic must go through it, never inline.
4. **LLM calls** — there is currently **no active LLM call path** (`iceBreaker.ts`/`matchReason.ts` were deleted). If LLM integration is reintroduced, calls must never receive raw email addresses, full names beyond what the prompt needs, or any field not explicitly listed in the service's argument type.
5. **Logs** (`logger.ts`, `requestLogger.ts`) must not contain PII. Log `userId` and `tenantId` only — never `email`, `fullName`, or `discVector`.
6. **Rate limiting**: the `llmRateLimiter` middleware was **removed** with the LLM path (no longer in the codebase — `grep -r llmRateLimiter src` is empty). If LLM integration returns, add rate limiting before wiring any OpenAI route. (General/auth rate limiters live in `src/middleware/rateLimiter.ts`.)
7. **sectorTags** input must always be sanitized: trim, lowercase, **max 50 chars per tag** (`sectorTagSchema` in `services/sectorCatalog.ts`), alphanumeric + limited special chars only. `UserProfile` tag fields (`skillTags`, `goalTags`, `schools`, `companies`, `communities`) are sanitized via `sanitizeTags()` in `onboardingController.ts` (trim, lowercase, whitelist regex, **max 80 chars**, dedupe) before persistence.

### Data Retention Policy (KVKK Art.7)

| Table | Retention | Enforcement |
|---|---|---|
| `SystemLog` | 90 days | `purgeExpiredData()` cron — weekly |
| `FeedbackLog` | 3 years | `purgeExpiredData()` cron — weekly (G1-06) |
| `UserResponse` | Until user anonymized/deleted | `anonymizeUser()` / `hardDeleteUser()` |
| `VisibilityOptIn` | Until hard-delete | Cascades with user |
| `MatchingFallbackDailyStat` | Indefinite — not personal data (tenant + day + fallback level counters, no user id; ≤4 rows/tenant/day) | Cascades with tenant (AJ-111) |
| `ProductSurveyResponse` (AN-52) | Until user anonymized/deleted | `anonymizeUser()` (`deleteMany`, same treatment as `UserResponse`); included in KVKK export (`gdprOwnDataExport.ts`) |
| `BigFiveResponse` + `User.bigFiveProfile` (BF-3) | Until user anonymized/deleted | `anonymizeUser()` (`deleteMany` + profile set to null, same treatment as `UserResponse`); included in KVKK export (`gdprOwnDataExport.ts`) |
| `PlatformFeedback` (PN-12) — free-text suggestion/bug report, **PII** (may contain personal data); readable ONLY by platform admin (`GET /api/platform/feedback`, masked sender) | Until user anonymized/deleted | `anonymizeUser()` (`deleteMany`, same treatment as `ProductSurveyResponse`); included in KVKK export (`gdprOwnDataExport.ts` `EXPORT_PLATFORM_FEEDBACK_SELECT`) |

### Security Invariants

- **Tenant isolation**: Every DB query on tenant-scoped tables MUST include `tenantId` in the `where` clause.
- **Self-match**: No user may opt-in to themselves. Enforced at controller level (not just DB).
- **Cross-tenant**: Only allowed when both tenants have `isSharedPoolActive = true`. Checked via `canCrossTenantMatch()`.
- **JWT**: Tokens are scoped to a single tenant. Cross-tenant tokens are logged as WARN and rejected.
- **sectorTags poison prevention**: Tags validated by `sectorTagSchema` in `services/sectorCatalog.ts` before persistence.
