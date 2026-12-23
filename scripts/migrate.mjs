// Applies the files in migrations/ that the database does not have yet. Runs in the
// production image, which has only `drizzle-orm` and `postgres` for this and not
// drizzle-kit. Both use the same migrator and drizzle.__drizzle_migrations table.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const { postgresJsSslOption } = createRequire(import.meta.url)("../app/db/database-ssl.cjs");

if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL environment variable is not set.");
}

const ssl = postgresJsSslOption();
const client = postgres(process.env.DATABASE_URL, {
    max: 1,
    // The migrator's CREATE ... IF NOT EXISTS would print a notice object on every run.
    onnotice: () => {},
    ...(ssl === undefined ? {} : { ssl }),
});

try {
    await migrate(drizzle(client), {
        migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)),
    });
    console.log("Database migrations are up to date.");
} finally {
    await client.end();
}
