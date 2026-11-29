-- ============================================================
-- RepBlaze prospects table
-- Run once in the SQL editor of the RepBlaze Supabase project
-- (the same project SUPABASE_URL points at — NOT "Maintenance portal").
-- The project named "repblaze" (ref srlgnoqpezcjlitllbuk) was paused when
-- this file was added. Restore it first if it is still paused.
-- This file is not applied automatically.
--
-- Written only by POST /api/hunt, using SUPABASE_SERVICE_ROLE_KEY.
-- The conflict target is place_id: PostgREST upsert uses
--   POST /rest/v1/prospects?on_conflict=place_id
--   Prefer: resolution=merge-duplicates
-- which requires this UNIQUE constraint.
--
-- Security model matches public.leads:
--   * RLS enabled and forced
--   * anon and authenticated have no privileges and no policies
--   * service_role bypasses RLS
-- ============================================================

create table if not exists public.prospects (
  id                  bigint generated always as identity primary key,

  place_id            text not null,
  business_name       text not null,
  category            text not null,
  city                text not null,
  address             text,
  website             text,
  phone               text,
  rating              numeric(3, 2),
  review_count        integer not null,
  opportunity_score   smallint not null,
  recommended_offer   text not null,
  sales_angle         text not null,
  last_checked_at     timestamptz not null,
  created_at          timestamptz not null default now(),

  constraint prospects_place_id_key unique (place_id),
  constraint prospects_place_id_len check (char_length(place_id) between 1 and 300),
  constraint prospects_business_name_len check (char_length(business_name) between 1 and 200),
  constraint prospects_category_len check (char_length(category) between 1 and 80),
  constraint prospects_city_len check (char_length(city) between 1 and 80),
  constraint prospects_address_len check (address is null or char_length(address) <= 500),
  constraint prospects_website_len check (website is null or char_length(website) <= 500),
  constraint prospects_phone_len check (phone is null or char_length(phone) <= 40),
  constraint prospects_rating_range check (rating is null or rating between 0 and 5),
  constraint prospects_review_count_nonneg check (review_count >= 0),
  constraint prospects_score_range check (opportunity_score between 0 and 100),
  constraint prospects_offer_known check (recommended_offer in ('REVIEW_AUTOMATION', 'WEBSITE_BUILD')),
  constraint prospects_sales_angle_len check (char_length(sales_angle) between 1 and 500)
);

alter table public.prospects enable row level security;
alter table public.prospects force row level security;

revoke all on table public.prospects from anon, authenticated;
