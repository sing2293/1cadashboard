/**
 * Copies this app's Postgres database to another server and checks the copy.
 *
 *   node scripts/copy-database.mjs            copy DATABASE_URL → CA_DATABASE_URL
 *   node scripts/copy-database.mjs --reset    same, first dropping the target's copy of these tables
 *   node scripts/copy-database.mjs --verify   only compare the two
 *
 * Needs Docker (it supplies pg_dump and psql) and both URLs in .env or .env.local. The
 * source is only read. Rows stream from one server to the other; nothing is
 * written to this machine. The target must be the Sales project in Supabase, by
 * its pooler address; the copy uses the pooler's session port (5432). Pause the sync for the final copy: rows written
 * to the source while it runs show up as differences.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { config } from "dotenv";
import pg from "pg";

config({ path: [".env.local", ".env"], quiet: true });
const reset = process.argv.includes("--reset");
const verifyOnly = process.argv.includes("--verify");
const IMAGE = "postgres:17-alpine";
/** 1Ca_Sales_Dashboard in Supabase (ca-central-1), the only project this may write to. */
const PROJECT = "kxaheyevcawkwhgjzbvd";
/** Both databases are throwaway containers: scripts' own rehearsal, never a real copy. */
const rehearsal = Boolean(process.env.COPY_DOCKER_NETWORK);

const need = (name) => process.env[name] || fail(`${name} is not set in .env`);
function fail(message) {
  console.error(`copy-database: ${message}`);
  process.exit(1);
}

const source = new URL(need("DATABASE_URL"));
const target = new URL(need("CA_DATABASE_URL"));
// Neon's pooler can't serve pg_dump; its direct host is the same name without "-pooler".
if (source.hostname.endsWith(".neon.tech")) source.hostname = source.hostname.replace("-pooler.", ".");
if (source.host === target.host && source.pathname === target.pathname) fail("source and target are the same database");
if (target.hostname.endsWith(".neon.tech")) fail("the target is a Neon database; did the two URLs get swapped?");
if (!rehearsal) {
  if (!(target.username + target.hostname).includes(PROJECT)) fail("CA_DATABASE_URL isn't the 1Ca_Sales_Dashboard project");
  if (!target.hostname.endsWith(".pooler.supabase.com")) fail("CA_DATABASE_URL is the direct address; use the pooler string (host ends in pooler.supabase.com)");
  // The transaction pooler (6543) is right for the app, but can't run a copy.
  target.port = "5432";
}

const isSupabase = (url) => /\.supabase\.(com|co)$/.test(url.hostname);
const CA = readFileSync(new URL("../src/lib/pg-config.ts", import.meta.url), "utf8").match(/-----BEGIN[\s\S]+?END CERTIFICATE-----/)[0];

async function connect(url) {
  const u = new URL(url);
  let ssl;
  if (isSupabase(u)) {
    u.searchParams.delete("sslmode");
    ssl = { ca: CA, rejectUnauthorized: true };
  }
  const client = new pg.Client({ connectionString: u.toString(), ssl });
  await client.connect();
  await client.query("set timezone = 'UTC'; set datestyle = 'ISO'; set statement_timeout = 0");
  return client;
}
const ident = (name) => `"${name.replaceAll('"', '""')}"`;
const tablesOf = async (c) =>
  (await c.query("select tablename t from pg_tables where schemaname = 'public' order by 1")).rows.map((r) => r.t);

/** Row count and an order-independent hash of every row's contents, per table, plus structure. */
async function fingerprint(c) {
  const out = new Map();
  for (const t of await tablesOf(c)) {
    const { rows } = await c.query(
      `select count(*)::text n, coalesce(sum(hashtextextended(x::text, 0)::numeric), 0)::text h from public.${ident(t)} x`,
    );
    out.set(`table ${t}`, `${rows[0].n} rows, ${rows[0].h}`);
  }
  const { rows: seqs } = await c.query(
    "select sequencename s, coalesce(last_value::text, 'unused') v from pg_sequences where schemaname = 'public'",
  );
  for (const r of seqs) out.set(`sequence ${r.s}`, r.v);
  const { rows: idx } = await c.query("select indexname i, indexdef d from pg_indexes where schemaname = 'public'");
  for (const r of idx) out.set(`index ${r.i}`, r.d);
  const { rows: cons } = await c.query(
    `select conrelid::regclass::text || '.' || conname n, pg_get_constraintdef(oid) d
     from pg_constraint where connamespace = 'public'::regnamespace`,
  );
  for (const r of cons) out.set(`constraint ${r.n.replace(/^public\./, "")}`, r.d);
  return out;
}

const src = await connect(source);
await src.query("set default_transaction_read_only = on");
const dst = await connect(target);
const major = async (c) => Number((await c.query("show server_version_num")).rows[0].server_version_num.slice(0, 2));
const [from, to] = [await major(src), await major(dst)];
if (to < from) fail(`the target runs Postgres ${to}, older than the source's ${from}`);

if (!verifyOnly) {
  const wanted = await tablesOf(src);
  const existing = await tablesOf(dst);
  if (existing.length && !reset) fail(`the target already has ${existing.length} tables; pass --reset to replace them`);
  const strangers = existing.filter((t) => !wanted.includes(t));
  if (strangers.length) fail(`the target has tables that aren't this app's (${strangers.join(", ")}); wrong project?`);
  if (existing.length) await dst.query(`drop table ${existing.map((t) => `public.${ident(t)}`).join(", ")} cascade`);

  const t = new URL(target);
  if (isSupabase(t)) {
    t.searchParams.set("sslmode", "verify-full");
    t.searchParams.set("sslrootcert", "/tmp/ca.crt");
  }
  console.log(`Copying ${wanted.length} tables…`);
  // One transaction: the target ends up with all of it or none. The public
  // schema already exists there, so its CREATE is dropped from the stream.
  const script = `set -euo pipefail
printf '%s\\n' "$CA" > /tmp/ca.crt
pg_dump "$SOURCE" --schema=public --no-owner --no-privileges \
  | sed -E '/^CREATE SCHEMA public;$/d; /^COMMENT ON SCHEMA public /d' \
  | psql "$TARGET" --quiet --single-transaction --set ON_ERROR_STOP=1 --output /dev/null`;
  const run = spawnSync(
    "docker",
    ["run", "--rm", "-i", ...(process.env.COPY_DOCKER_NETWORK ? ["--network", process.env.COPY_DOCKER_NETWORK] : []), "-e", "SOURCE", "-e", "TARGET", "-e", "CA", IMAGE, "bash", "-s"],
    {
      input: script,
      encoding: "utf8",
      env: { ...process.env, SOURCE: process.env.COPY_SOURCE_IN_DOCKER || source.toString(), TARGET: process.env.COPY_TARGET_IN_DOCKER || t.toString(), CA },
    },
  );
  if (run.status !== 0) fail(`the copy failed and was rolled back:\n${(run.stderr || run.error?.message || "").replace(/:\/\/[^@\s]+@/g, "://…@")}`);

  // Supabase gives its web API roles every new table. This app never uses that
  // API, and these tables hold pay rates and customers: take the access away.
  const { rows: roles } = await dst.query(
    "select rolname r from pg_roles where rolname in ('anon', 'authenticated', 'service_role')",
  );
  for (const { r } of roles) {
    await dst.query(`revoke all on all tables in schema public from ${r}`);
    await dst.query(`revoke all on all sequences in schema public from ${r}`);
    await dst.query(`alter default privileges in schema public revoke all on tables from ${r}`);
    await dst.query(`alter default privileges in schema public revoke all on sequences from ${r}`);
  }
  await dst.query("analyze");
}

console.log("Comparing…");
const [a, b] = [await fingerprint(src), await fingerprint(dst)];
const bad = [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k));
for (const [k, v] of a) if (k.startsWith("table ")) console.log(`  ${b.get(k) === v ? "ok  " : "DIFF"} ${k.slice(6).padEnd(22)} ${v.split(",")[0]}`);
const { rows: open } = await dst.query(
  `select distinct grantee || ' on ' || table_name g from information_schema.role_table_grants
   where table_schema = 'public' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')`,
);
await src.end();
await dst.end();
if (open.length) console.log(`  OPEN to the web API: ${open.map((r) => r.g).join(", ")}`);
if (bad.length) console.log(`${bad.length} differences:\n${bad.map((k) => `  ${k}`).join("\n")}`);
if (bad.length || open.length) process.exit(1);
console.log(`Identical: ${a.size} tables, sequences, indexes and constraints match, and the web API has no access.`);
