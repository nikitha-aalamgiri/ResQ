# ResQ database setup

How to set up the database on a **new** Supabase project, or update one that already exists.

## Existing project: run migration 006 first

If your project was set up before migration 006, open the **SQL Editor**, paste the whole of `migrations/006_sos_source_of_truth.sql` and run it once. Do this **before** running any other file again.

- It is all or nothing. If any line fails, nothing changes. If the editor then says "current transaction is aborted", run `ROLLBACK;` once and try again.
- Running it twice changes nothing.
- If it stops with `MIGRATION_006_STOPPED`, an SOS has the old status `cancelled`, which has no new name. Nothing was changed. Decide what to do with that SOS, then run 006 again.
- If `schema.sql` stops with `OLD_DATABASE`, you ran it before 006. Nothing was changed. Run 006 first.
- **Update the server at the same time.** Older server code cannot save an SOS after 006, and the new code cannot save one before it.

## Existing project: then run migration 007

`migrations/007_location_source.sql` saves how the location of an SOS was found: `gps`, `pin` (placed by hand), `words` (only a typed address) or `unknown` (every older SOS). Run the whole file once, **before** the new server code goes live.

- The older server code keeps working after 007. The new server code cannot save an SOS before it.
- It is all or nothing, like 006, and running it twice changes nothing.
- If it stops with `MIGRATION_007_STOPPED`, run 006 first.
- After 007, do not run 006 again. It would bring back the old `create_sos`, so it now stops with `MIGRATION_006_NOT_NEEDED` and changes nothing.

## New project: run order

Open **SQL Editor** in Supabase. Paste and run one whole file at a time, in this order:

| Step | File | What it does |
|---|---|---|
| 1 | `schema.sql` | Creates the tables, types, triggers and the sign-up function |
| 2 | `rls.sql` | Sets who can read or write what |
| 3 | `migrations/005_offline_foundation.sql` | Adds the access rules and starting data for `safe_zones` |
| 4 | `seed.sql` (optional) | Adds demo data for Hyderabad. Do not use it for real users. |

Run steps 1 to 3 in one sitting, before anyone uses the project. Never skip step 3: it switches on row security for `safe_zones`.

All four are safe to run again. If you re-run `schema.sql`, run `rls.sql` after it. A second `seed.sql` keeps the demo SOS as they are now.

## Why 003, 004, 006 and 007 are skipped on a new project

- **`003_sms_support.sql`**: its contents are already in `schema.sql` and `rls.sql`. Running it now **fails**, because it adds `sms_logs` to realtime a second time.
- **`004_status_guard.sql`**: its contents are also already in those two files. Running it changes nothing.

- **`006_sos_source_of_truth.sql`**: its contents are already in those two files. Running it stops with a message and changes nothing.
- **`007_location_source.sql`**: its contents are already in `schema.sql`. Running it changes nothing.

They stay in the folder as history, and the server tests read them.

## Who can do what

A browser request must pass two locks: a **GRANT** (may this role touch the table at all?) and then an **RLS policy** (which rows?).

| Role | Who it is | Access |
|---|---|---|
| `service_role` | Our server | Everything |
| `authenticated` | A logged-in user in the browser | Read `profiles`, `sos_requests` and `sms_logs`, only the rows the policies allow |
| `anon` | A visitor in the browser | Nothing. Public data comes through our API. |

- Every SOS is created through our API, never directly in the database.
- An SOS changes only through four functions: `create_sos`, `claim_sos`, `assign_sos` and `update_sos_status`. Each saves the change and its history row together. Only `service_role` may call them.
- The `sos-photos` bucket is **public**: anyone who has a photo's link can open it. The links contain a random name.
- The server must have `SUPABASE_SERVICE_ROLE_KEY` in `server/.env`. Without it the server falls back to the public key, which can read nothing. Never put this key in the client.

## Making someone a responder or admin

Every sign-up becomes a `citizen`, whatever role it asks for. Users, including logged-in admins, cannot change roles from the browser. After the person has signed up, run this in the SQL Editor:

```sql
UPDATE public.profiles SET role = 'responder' WHERE email = 'person@example.com';
```

## Adding something later

- **New table:** it starts closed to the browser if you create it in the SQL Editor. Still add `ALTER TABLE ... ENABLE ROW LEVEL SECURITY;`. If the browser must read it, add a `GRANT` in section 13 of `rls.sql` and a policy.
- **New function:** PostgreSQL lets everyone call a new function. Run `rls.sql` again to close it.
