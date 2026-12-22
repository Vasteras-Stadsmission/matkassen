# Database Guide

## Overview

PostgreSQL database with Drizzle ORM for type-safe queries and migrations.

## Connection

```typescript
// Import db instance (has build-time mocks for tests)
import { db } from "@/app/db/drizzle";
import { households } from "@/app/db/schema";

// Use Drizzle query builder
const result = await db.select().from(households);
```

## Schema Patterns

### Primary Keys

**Always use the exported `nanoid(8)` function**:

```typescript
// app/db/schema.ts
import { pgTable, text } from "drizzle-orm/pg-core";
import { customAlphabet } from "nanoid";

// Exported function - use this everywhere
export const nanoid = customAlphabet(
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
    8,
);

export const examples = pgTable("examples", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    // ... other fields
});
```

### Foreign Keys

```typescript
export const parcels = pgTable("parcels", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    householdId: text("household_id")
        .notNull()
        .references(() => households.id, { onDelete: "cascade" }),
});
```

### Timestamps

```typescript
import { timestamp } from "drizzle-orm/pg-core";

export const examples = pgTable("examples", {
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});
```

### Enums

```typescript
import { pgEnum } from "drizzle-orm/pg-core";

export const parcelStatusEnum = pgEnum("parcel_status", ["pending", "picked_up", "cancelled"]);

export const parcels = pgTable("parcels", {
    status: parcelStatusEnum("status").notNull().default("pending"),
});
```

## Migration Workflow

### 1. Schema Changes

Edit `app/db/schema.ts`:

```typescript
export const households = pgTable("households", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    name: text("name").notNull(),
    // Add new field
    phoneNumber: text("phone_number"),
});
```

### 2. Generate Migration

```bash
pnpm run db:generate
```

This creates a timestamped SQL file in `migrations/` directory.

### 3. Review Migration

Open the generated `.sql` file and verify:

- Column additions/removals
- Index creation
- Constraint changes

### 4. Apply Migration

```bash
pnpm run db:migrate
```

This runs all pending migrations against the database.

### 5. Verify

```bash
# Check schema in PostgreSQL
docker compose -f docker-compose.dev.yml exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\d households"'
```

## Deploy-Window Backward Compatibility

Schema migrations run _during_ deployment. `update.sh` migrates the database
first and replaces the web container afterwards, so the **old code runs against
the new schema** from the migration until the container is replaced.

**Rule: every migration must be compatible with the code that is already
running.**

Safe in a single migration:

- Add a new column that is nullable, or has a default value. The new code can
  use it in the same deploy
- Add a new table, index, function, or view
- Drop a column or table that the running release already neither reads nor
  writes

Will break users mid-deploy if shipped in a single migration:

- Drop or rename a table or column that the running release still uses, even if
  the new code in the same deploy does not
- Add a `NOT NULL` column without a default, or `NOT NULL` to an existing column
  that the running release may leave empty
- Change a column's type (`ALTER COLUMN ... TYPE`) in a way the running release
  cannot handle

Destructive migrations also reduce rollback safety: once a column or table is
dropped, rolling back to older code that still references it can fail. Use the
**expand → migrate → contract** pattern across separate deploys:

1. **Expand:** add the new column/table alongside the old one. Code
   reads old, writes both. Deploy.
2. **Migrate (data):** backfill the new column from the old one. Run
   as a separate migration or background job once expand is in prod.
3. **Switch:** change the code to read the new and stop using the old. If the
   old column is `NOT NULL` without a default, relax that here. Deploy.
4. **Contract:** once that release is running, drop the old in a later deploy.

This rule is enforced socially today; a future PR may add a CI guard
that greps generated SQL for destructive DDL. The corresponding
deploy-side logic lives in `update.sh` near the migration step.

## Custom Migrations

For seed data, complex DDL, or data transformations:

```bash
pnpm exec drizzle-kit generate --custom --name=seed-initial-locations
```

Edit the generated file:

```sql
-- migrations/0001_seed-initial-locations.sql
INSERT INTO handout_locations (id, name, address, created_at)
VALUES
    ('loc12345', 'Main Office', '123 Main St', NOW()),
    ('loc67890', 'North Branch', '456 North Ave', NOW());
```

Then apply:

```bash
pnpm run db:migrate
```

## Query Patterns

### Basic Select

```typescript
import { db } from "@/app/db/drizzle";
import { households } from "@/app/db/schema";

const allHouseholds = await db.select().from(households);
```

### Where Clause

```typescript
import { eq } from "drizzle-orm";

const household = await db.select().from(households).where(eq(households.id, "abc123"));
```

### Joins

```typescript
import { parcels, households } from "@/app/db/schema";

const parcelsWithHouseholds = await db
    .select()
    .from(parcels)
    .innerJoin(households, eq(parcels.householdId, households.id));
```

### Insert

```typescript
import { nanoid } from "@/app/db/schema";

await db.insert(households).values({
    id: nanoid(),
    name: "Smith Family",
    phoneNumber: "+46701234567",
});
```

### Update

```typescript
await db.update(households).set({ phoneNumber: "+46709876543" }).where(eq(households.id, "abc123"));
```

### Delete

```typescript
await db.delete(households).where(eq(households.id, "abc123"));
```

## Transactions

```typescript
import { db } from "@/app/db/drizzle";
import { households, parcels } from "@/app/db/schema";

await db.transaction(async tx => {
    const household = await tx.insert(households).values({ name: "New Family" }).returning();

    await tx.insert(parcels).values({
        householdId: household[0].id,
        scheduledDate: new Date(),
    });
});
```

## Testing with Mocked Database

The `db` instance has build-time mocks for tests:

```typescript
// __tests__/example.test.ts
import { db } from "@/app/db/drizzle";
import { vi } from "vitest";

// Mock database query
vi.spyOn(db, "select").mockReturnValue({
    from: vi.fn().mockResolvedValue([{ id: "test123", name: "Test" }]),
});
```

## Database Conventions

### Naming

- **Tables**: Plural, snake_case (`households`, `parcel_schedules`)
- **Columns**: snake_case (`phone_number`, `created_at`)
- **Enums**: Singular, snake_case (`parcel_status`, `user_role`)

### Schema Organization

Group related tables in `app/db/schema.ts`:

```typescript
// Households
export const households = pgTable(/* ... */);
export const householdMembers = pgTable(/* ... */);

// Parcels
export const parcels = pgTable(/* ... */);
export const parcelSchedules = pgTable(/* ... */);

// Locations
export const handoutLocations = pgTable(/* ... */);
```

### Indexes

Add indexes for frequently queried columns:

```typescript
export const parcels = pgTable(
    "parcels",
    {
        householdId: text("household_id").notNull(),
        scheduledDate: timestamp("scheduled_date").notNull(),
    },
    table => ({
        householdIdx: index("parcels_household_idx").on(table.householdId),
        dateIdx: index("parcels_date_idx").on(table.scheduledDate),
    }),
);
```

## Environment Variables

```bash
# .env
DATABASE_URL=postgresql://user:password@localhost:5440/dbname
```

On the servers, `deploy.sh` and `update.sh` build it from the `POSTGRES_*` secrets.

## Troubleshooting

### Migration Fails

```bash
# Check migration history
docker compose -f docker-compose.dev.yml exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT * FROM drizzle.__drizzle_migrations"'

# Rollback (manual)
# Edit migrations table to remove failed migration
# Fix schema.ts
# Regenerate migration
```

### Connection Pool Exhausted

```typescript
// app/db/drizzle.ts
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 20, // Increase pool size
});

export const db = drizzle(pool);
```

### Slow Queries

```sql
-- Enable query logging (PostgreSQL)
ALTER DATABASE matkassen SET log_statement = 'all';
ALTER DATABASE matkassen SET log_duration = on;
```

Then check Docker logs:

```bash
docker compose logs db | grep "duration:"
```

## Backup & Restore

### Local Development (Unencrypted)

For local development and testing:

```bash
# Backup
docker compose -f docker-compose.dev.yml exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > backup.sql

# Restore
docker compose -f docker-compose.dev.yml exec -T db sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"' < backup.sql
```

### Production (Encrypted with GPG) 🔒

Production backups are encrypted with symmetric AES256 GPG before they leave the host. The full pipeline (`pg_dump → gpg → rclone → Swift`) plus the round-trip validation that runs after each upload lives in `scripts/backup-db.sh`. See `docs/deployment-guide.md` for setup, monitoring, troubleshooting, and passphrase rotation.

#### Restore Procedure

**⚠️ WARNING:** This will **REPLACE ALL DATA** in the target database.

**Before you start**, know that:

- The restore runs in one transaction. If it fails, the database is exactly as it was before. If it succeeds, nothing entered after the backup is left, so take a fresh backup first as the way back (`sudo ENV_NAME=production ./scripts/backup-manage.sh test`).
- Tables and types added by migrations newer than the backup are removed too. The post-restore steps add them again, empty.
- Sent SMS are the exception: the script carries them over in `outgoing_sms`, so the scheduler doesn't send again what went out after the backup. It prints how many it kept. A `WARNING:  SMS log` line means that some or all could not be kept, for example on a new server with an empty database; households may then get a second message.
- Parcels booked, rescheduled or cancelled after the backup are back as they were. SMS sending starts within a minute of the app starting, based on that older data: reminders not yet sent go out with the old times, and a household whose next parcel was booked after the backup can be told that its parcels have ended. Households that already got a changed time or a cancellation keep that message, so contact them or make the change again.

```bash
# 1. SSH to production server
ssh matkassen-production
cd ~/matkassen

# 2. ENV_NAME=production on each command below is the script's production
#    gate. The passphrase is already in the db-backup container's env via docker-compose.backup.yml
#    — no local export needed.

# 3. List available backups
sudo ENV_NAME=production ./scripts/backup-restore.sh
# (running with no arg prints the last 20 backups in Swift)

# 4. Stop the app so nothing writes to the database during the restore
sudo docker compose stop web

# 5. Restore by filename — the script downloads from Swift and prompts y/N
sudo ENV_NAME=production ./scripts/backup-restore.sh matkassen_backup_20250101_020000.dump.gpg
```

#### Post-Restore Steps

```bash
# 1. Apply any migrations newer than the backup
sudo docker compose run --rm --no-deps -T web pnpm run db:migrate

# 2. Start the application again
sudo docker compose start web

# 3. Verify application health
curl https://matcentralen.com/api/health

# 4. Sanity-check critical flows: login, households list, create parcel
```

#### Restore Drill

The nightly backup job restores every backup into a throwaway `matkassen_nightly_validate` database on the same Postgres instance and runs a sentinel query against it. A failed nightly restore is an email alert via healthchecks.io, so there is no separate manual drill cadence — the drill is the job.

**Caveat**: this validates "the backup is restorable to this Postgres cluster." It does NOT validate "we can rebuild on a fresh host." A true cross-host DR drill (provision a new VPS, install Postgres, restore from Swift, bring the app up against the restored DB) is a separate exercise that is not automated.

## Related Documentation

- **Development**: See `docs/dev-guide.md` for setup
- **Deployment**: See `docs/deployment-guide.md` for production database configuration
