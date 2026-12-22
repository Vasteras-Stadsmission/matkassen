# Testing Guide

## Overview

The project uses:

- **Vitest** for unit tests
- **React Testing Library** for component tests
- **Playwright** for E2E tests

## Unit Testing

### Running Tests

```bash
pnpm test                        # Unit and integration tests
pnpm run test:unit               # Unit tests only
pnpm run test:integration        # Integration tests (in-process PGlite, no Docker)
pnpm run test:watch              # Watch unit tests
pnpm run test:ui                 # Interactive UI
```

### Test File Conventions

- Place tests in `__tests__/` directory
- Mirror the source structure: `__tests__/app/[locale]/example/actions.test.ts`
- Use `.test.ts` or `.test.tsx` suffix

### Example Unit Test

```typescript
import { describe, it, expect } from "vitest";
import { myFunction } from "@/app/utils/example";

describe("myFunction", () => {
    it("should return expected value", () => {
        const result = myFunction("input");
        expect(result).toBe("expected");
    });
});
```

### Component Testing

```typescript
import { render, screen } from "@testing-library/react";
import { describe, it, expect } from "vitest";
import { MyComponent } from "@/components/MyComponent";

describe("MyComponent", () => {
    it("renders correctly", () => {
        render(<MyComponent title="Test" />);
        expect(screen.getByText("Test")).toBeInTheDocument();
    });
});
```

## E2E Testing with Playwright

### Status: ⚠️ LOCAL ONLY (Not CI-Ready)

E2E tests require GitHub OAuth authentication and run against a local database. They are mostly smoke tests, to avoid flakiness from database state assumptions.

### Philosophy

**DO test**:

- ✅ Pages load without crashes
- ✅ Authentication state persists
- ✅ Navigation flows work
- ✅ API endpoints are reachable

**DON'T test** (the specs don't rely on seeded data):

- ❌ Data mutations
- ❌ Complex multi-step workflows
- ❌ Assumptions about DB content

### First-Time Setup

The tests reuse your own session, copied from a normal browser. You need Chromium once (`pnpm exec playwright install chromium`), then:

```bash
pnpm run test:e2e:auth
```

The script asks you to paste a cookie:

1. Open http://localhost:3000/sv and sign in with GitHub
2. In DevTools, go to Application → Cookies → http://localhost:3000
3. Copy the value of `next-auth.session-token.v4` and paste it into the terminal

It is saved to `.auth/user.json` (gitignored) and reused by the tests. The session lasts up to 90 days.

The account needs the `admin` role, since the settings tests open admin pages. See the README for how to make the first user an admin.

### Running E2E Tests

```bash
# Run all tests
pnpm run test:e2e

# Run specific test file
pnpm run test:e2e e2e/navigation.spec.ts

# Interactive mode
pnpm run test:e2e:ui

# Watch browser (debugging)
pnpm run test:e2e:headed

# Check auth status
pnpm run test:e2e:check

# Re-authenticate if session expires
rm -rf .auth && pnpm run test:e2e:auth
```

### What E2E Tests Cover

| Spec                                                                                        | Covers                                            |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `auth-verification`                                                                         | The session loads and survives a refresh          |
| `admin`                                                                                     | Admin pages load without errors                   |
| `navigation`                                                                                | Moving between sections, back/forward             |
| `locale-toggle`                                                                             | Skipped: switching between Swedish and English    |
| `public-parcel`                                                                             | `/p/*` opens without login, also with `?lang=`    |
| `api-health`                                                                                | Admin endpoints require auth and never return 500 |
| `household-removal`, `household-wizard-security`, `verification-questions`, `parcel-pickup` | Smoke tests of those flows                        |
| `settings-users`                                                                            | The user management page                          |

`household-wizard-security` fails as it stands: it reads its session from `playwright/.auth/admin.json`, which `test:e2e:auth` does not create.

### What E2E Tests DON'T Cover (Intentionally)

These would need the specs to set up their own data (see [Test Data Seeding](#test-data-seeding)):

- ❌ Household creation workflows
- ❌ Parcel creation and management
- ❌ SMS sending functionality
- ❌ Complex form submissions
- ❌ Data validation with server responses

### Test File Structure

```
e2e/
├── auth.setup.ts      # Checks the saved session (required)
├── test-helpers.ts    # Shared utilities
└── *.spec.ts          # Specs, see the table above
```

### Writing New E2E Tests

**DO**:

- Use `[data-testid]` selectors when available
- Test static behavior (navigation, page loads)
- Expect pages to work with empty OR full databases
- Use `expectAuthenticated(page)` helper
- Write screenshots to `test-results/` directory

**DON'T**:

- Assume specific data exists (households, locations, parcels)
- Test data mutations without cleanup/seed infrastructure
- Use text content for selectors (breaks with i18n)
- Wait for `networkidle` (use specific element visibility instead)
- Create data during tests (no cleanup mechanism yet)

### Helper Functions

Import from `e2e/test-helpers.ts`:

```typescript
import {
    navigateToLocale,
    expectAuthenticated,
    waitForPageLoad,
    takeScreenshot,
    expectVisibleByTestId,
    clickByTestId,
} from "./test-helpers";

test("example test", async ({ page }) => {
    await navigateToLocale(page, "/households");
    await expectAuthenticated(page);
    await takeScreenshot(page, "households-page");
});
```

### Locator Strategies (Priority Order)

1. **Test IDs** (most reliable): `page.locator('[data-testid="user-avatar"]')`
2. **Accessible Roles**: `page.getByRole('button', { name: 'Sign in' })`
3. **Labels** (for forms): `page.getByLabel('Name')`
4. **Text content**: `page.getByText('Households')` (last resort - breaks with i18n)
5. **CSS selectors**: Avoid unless absolutely necessary

### Mantine UI Components

The app uses Mantine v8. Common patterns:

```typescript
// Modals/Dialogs
await expect(page.locator('[role="dialog"]')).toBeVisible();
await page.locator('[role="dialog"] input[name="name"]').fill("Test");

// Notifications
await expect(page.locator('[class*="mantine-Notification"]')).toContainText("Success");

// Tables (mantine-datatable)
const row = page.locator("tbody tr", { hasText: "John Doe" });
await row.locator('button[aria-label="Edit"]').click();
```

### Debugging Failed Tests

When tests fail:

1. Check screenshot in `test-results/` directory
2. Check video recording (also in `test-results/`)
3. Verify authentication (if redirected to `/auth/signin`, session expired)
4. Ensure dev server is running on localhost:3000
5. Use `await page.pause()` for interactive debugging

## MCP (Model Context Protocol) for AI Agents

AI agents can control Playwright via MCP. Configuration is in `.github/copilot-mcp.json`:

```json
{
    "mcpServers": {
        "playwright": {
            "command": "pnpm",
            "args": ["exec", "mcp-server-playwright", "--storage-state=.auth/user.json"],
            "env": { "PLAYWRIGHT_BASE_URL": "http://localhost:3000" }
        }
    }
}
```

### When AI Agents Are Asked to Test

1. **Check prerequisites**: Verify auth is set up (`pnpm run test:e2e:check`)
2. **Navigate and interact**: Use Playwright MCP tools to control browser
3. **Take screenshots**: Capture visual evidence (writes to `test-results/`)
4. **Report results**: Show errors, screenshots, or success
5. **Suggest improvements**: Recommend `data-testid` attributes if selectors are fragile

**Common requests**:

- "Take a screenshot of [page]"
- "Test if [feature] works"
- "Verify all navigation links work"
- "Check if form validation works correctly"

## Test Data Seeding

Use the guarded seed script when local or staging needs predictable data for
manual smoke tests or focused Playwright flows:

```bash
(set -a; . ./.env && ALLOW_TEST_SEED=1 ENV_NAME=local pnpm run seed:test-data)
```

The subshell loads `.env`, which the script does not read by itself.

For staging, run a one-off container from the deployed app image and mount the
repo script read-only. This uses the same app image and Compose environment
without shipping the seed script in the production runtime image:

```bash
ssh matkassen-staging-db 'cd /home/ubuntu/matkassen && sudo docker compose run --rm --no-deps --entrypoint node -v "$PWD/scripts:/app/scripts:ro" -e ALLOW_TEST_SEED=1 -e ENV_NAME=staging web scripts/seed-test-data.mjs'
```

The script is idempotent and uses stable `TEST`/`stg*` fixture IDs for:

- pickup locations with schedules
- households with upcoming and past parcels
- enrollment SMS history for current-phone and old-phone marker checks
- active SMS failure and balance-failure rows
- an enrollment checklist question

It refuses to run unless `ALLOW_TEST_SEED=1` is set and `ENV_NAME` is explicitly
`local`, `development`, `test`, or `staging`. It must never be run against
production.

## Validation Before Committing

Always run:

```bash
pnpm run validate
```

This runs:

- ESLint (linting)
- TypeScript compiler (type checking)
- Prettier (format checking)
- Security validation (server action & API route patterns)

## Related Documentation

- **Authentication**: See `docs/auth-guide.md` for auth patterns in tests
- **Development**: See `docs/dev-guide.md` for local testing setup
