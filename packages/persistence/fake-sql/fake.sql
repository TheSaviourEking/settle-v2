-- Test/dev-only state shared by fakes across processes. Never part of production migrations.
create schema if not exists fake;

create table if not exists fake.kv (
  ns    text   not null,
  key   text   not null,
  value jsonb  not null,
  seq   bigserial,
  primary key (ns, key)
);

grant usage on schema fake to settle_app;
grant select, insert, update on all tables in schema fake to settle_app;
grant usage on all sequences in schema fake to settle_app;
