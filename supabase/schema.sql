-- God's Hand live recipe registry.
-- Apply this script in the Supabase SQL editor before using recipe_search.
-- The application uses the existing recipes and recipe_runs tables directly.

create table if not exists public.recipe_families (
  id uuid default gen_random_uuid() primary key,
  name text not null unique,
  description text not null default '',
  created_at timestamptz not null default timezone('utc'::text, now())
);

create table if not exists public.recipes (
  id uuid default gen_random_uuid() primary key,
  family text not null,
  scope text not null default 'shared',
  origin text not null,
  page_signature text not null,
  capabilities text[] not null default '{}',
  steps jsonb not null default '[]',
  parameter_schema_jsonb jsonb not null default '{}',
  verification_mode text,
  status text not null default 'candidate',
  -- Stable, caller-provided checkpoint identity. It is intentionally text:
  -- run IDs may be UUIDs, opaque host IDs, or other bounded identifiers.
  source_run_key text,
  fallback_recipe_id uuid references public.recipes(id) on delete set null,
  success_rate numeric not null default 0.0,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now())
);

create table if not exists public.recipe_versions (
  id uuid default gen_random_uuid() primary key,
  recipe_id uuid not null references public.recipes(id) on delete cascade,
  version integer not null,
  definition_jsonb jsonb not null default '{}',
  preconditions_jsonb jsonb not null default '{}',
  verification_jsonb jsonb not null default '{}',
  fallbacks_jsonb jsonb not null default '[]',
  source_run_id uuid,
  created_at timestamptz not null default timezone('utc'::text, now()),
  unique(recipe_id, version)
);

create table if not exists public.recipe_bindings (
  id uuid default gen_random_uuid() primary key,
  recipe_id uuid not null references public.recipes(id) on delete cascade,
  origin text not null,
  path_pattern text not null,
  page_signature text,
  capabilities text[] not null default '{}',
  parameter_mapping_jsonb jsonb not null default '{}',
  confidence numeric not null default 0.0,
  created_at timestamptz not null default timezone('utc'::text, now())
);

create table if not exists public.recipe_runs (
  id uuid default gen_random_uuid() primary key,
  recipe_id uuid references public.recipes(id) on delete cascade,
  success boolean not null,
  execution_time_ms integer,
  error_message text,
  uncertain_outcome boolean not null default false,
  measured_replay boolean not null default false,
  verified_success boolean not null default false,
  fallback_used boolean not null default false,
  step_count integer,
  origin text,
  task_family text,
  tool_call_count integer,
  retry_count integer,
  created_at timestamptz not null default timezone('utc'::text, now())
);

create table if not exists public.recipe_metrics (
  recipe_id uuid primary key references public.recipes(id) on delete cascade,
  sample_count integer not null default 0,
  success_count integer not null default 0,
  failure_count integer not null default 0,
  p50_ms integer,
  p95_ms integer,
  unknown_count integer not null default 0,
  last_success_at timestamptz
);

create index if not exists idx_recipes_lookup
  on public.recipes (origin, page_signature, status);
create index if not exists idx_recipes_family
  on public.recipes (family, status);
create index if not exists idx_recipe_runs_recipe_id
  on public.recipe_runs (recipe_id);
create index if not exists idx_recipe_bindings_lookup
  on public.recipe_bindings (origin, path_pattern);

-- Keep an already-applied registry compatible with the promotion evaluator.
-- These are safe to run after the original schema because every addition is
-- idempotent. The foreign key is intentionally left to the table definition
-- above for new installations; existing installations still retain the
-- rollback pointer as a validated recipe id.
alter table public.recipes add column if not exists fallback_recipe_id uuid;
alter table public.recipe_runs add column if not exists measured_replay boolean not null default false;
alter table public.recipe_runs add column if not exists verified_success boolean not null default false;
alter table public.recipe_runs add column if not exists fallback_used boolean not null default false;
alter table public.recipe_runs add column if not exists step_count integer;
alter table public.recipes add column if not exists parameter_schema_jsonb jsonb not null default '{}';
alter table public.recipes add column if not exists source_run_key text;
create unique index if not exists idx_recipes_source_run_key
  on public.recipes (source_run_key)
  where source_run_key is not null;
