-- ═══════════════════════════════════════════════════════════════════════════
--  TeamFlow — esquema seguro para Supabase
--  Correr completo en: Supabase → SQL Editor → New query → pegar → Run
--  Se puede correr más de una vez sin romper nada.
-- ═══════════════════════════════════════════════════════════════════════════

-- ─── 0. Archivar las tablas viejas (sin seguridad) ─────────────────────────
-- No se borran: se renombran a legacy_* y se bloquean para que nadie pueda
-- leerlas ni escribirlas con la clave pública. Cuando confirmes que no las
-- necesitás, podés borrarlas a mano.
do $$
declare t text;
begin
  -- Las tablas viejas no tienen updated_by / user_id; las nuevas sí (así no se renombran al correr de nuevo)
  foreach t in array array['clients','tasks','pages','tags','meetings','activity'] loop
    if exists (select 1 from information_schema.tables where table_schema='public' and table_name=t)
       and not exists (select 1 from information_schema.columns where table_schema='public' and table_name=t and column_name in ('updated_by','user_id'))
       and not exists (select 1 from information_schema.tables where table_schema='public' and table_name='legacy_'||t) then
      execute format('alter table public.%I rename to %I', t, 'legacy_'||t);
    end if;
  end loop;
  if exists (select 1 from information_schema.tables where table_schema='public' and table_name='tf_users')
     and not exists (select 1 from information_schema.tables where table_schema='public' and table_name='legacy_tf_users') then
    alter table public.tf_users rename to legacy_tf_users;
  end if;
  foreach t in array array['legacy_clients','legacy_tasks','legacy_pages','legacy_tags','legacy_meetings','legacy_activity','legacy_tf_users'] loop
    if exists (select 1 from information_schema.tables where table_schema='public' and table_name=t) then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;

-- ─── 1. Perfiles de usuario (vinculados al login de Supabase) ──────────────
create table if not exists public.profiles (
  id              uuid primary key references auth.users(id) on delete cascade,
  email           text not null,
  name            text not null,
  avatar          text not null default '?',
  color           text not null default '#5b6af0',
  role            text not null default 'member',
  allowed_clients text[] not null default '{}',
  created_at      timestamptz not null default now()
);

-- Roles: admin (todo) · partner (todos los clientes, crea/borra clientes, sin Ajustes) · member
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('admin','partner','member'));

-- Cuando se crea un usuario en Authentication, se le crea su perfil (como "member")
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_name   text := coalesce(nullif(new.raw_user_meta_data->>'name', ''), initcap(split_part(new.email, '@', 1)));
  palette  text[] := array['#5b6af0','#e86c4a','#3db88a','#a855f7','#f0a030','#ec4899','#0ea5e9','#64748b'];
begin
  insert into public.profiles (id, email, name, avatar, color)
  values (new.id, new.email, v_name, upper(left(v_name, 2)),
          palette[1 + floor(random() * array_length(palette, 1))::int])
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Crear perfiles para usuarios que ya existieran antes de este script
insert into public.profiles (id, email, name, avatar)
select u.id, u.email,
       coalesce(nullif(u.raw_user_meta_data->>'name',''), initcap(split_part(u.email,'@',1))),
       upper(left(coalesce(nullif(u.raw_user_meta_data->>'name',''), split_part(u.email,'@',1)), 2))
from auth.users u
on conflict (id) do nothing;

-- ─── 2. Funciones de permisos ──────────────────────────────────────────────
create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- Admin y partner pueden crear y borrar clientes
create or replace function public.can_manage_clients()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role in ('admin','partner'));
$$;

-- Admin y partner ven todo. Un miembro sin clientes asignados ve todos; si tiene asignados, solo esos.
create or replace function public.can_see_client(cid text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and (p.role in ('admin','partner') or cardinality(p.allowed_clients) = 0 or cid = any(p.allowed_clients))
  );
$$;

-- ─── 3. Tablas de datos ────────────────────────────────────────────────────
create table if not exists public.clients (
  id           text primary key,
  data         jsonb not null,
  public_token text unique check (public_token is null or length(public_token) >= 32),
  updated_at   timestamptz not null default now(),
  updated_by   uuid default auth.uid()
);

create table if not exists public.tasks (
  id         text primary key,
  client_id  text not null references public.clients(id) on delete cascade,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
create table if not exists public.pages    (like public.tasks including all);
create table if not exists public.tags     (like public.tasks including all);
create table if not exists public.meetings (like public.tasks including all);
-- "like" no copia las foreign keys: las agregamos
do $$
declare t text;
begin
  foreach t in array array['pages','tags','meetings'] loop
    if not exists (select 1 from information_schema.table_constraints
                   where table_schema='public' and table_name=t and constraint_name=t||'_client_fk') then
      execute format('alter table public.%I add constraint %I foreign key (client_id) references public.clients(id) on delete cascade', t, t||'_client_fk');
    end if;
  end loop;
end $$;

create table if not exists public.activity (
  id         text primary key,
  user_id    uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  client_id  text references public.clients(id) on delete cascade,
  data       jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists tasks_client_idx    on public.tasks(client_id);
create index if not exists pages_client_idx    on public.pages(client_id);
create index if not exists tags_client_idx     on public.tags(client_id);
create index if not exists meetings_client_idx on public.meetings(client_id);
create index if not exists activity_created_idx on public.activity(created_at desc);

-- Registrar quién y cuándo modificó cada fila (no se puede falsificar desde la app)
create or replace function public.stamp_row()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;

-- Solo un admin puede crear o cambiar el link público de un cliente
drop function if exists public.client_token(text);
create or replace function public.client_exists(cid text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.clients where id = cid);
$$;

create or replace function public.guard_public_token()
returns trigger language plpgsql security definer set search_path = '' as $$
declare saved text;
begin
  if tg_op = 'UPDATE' then saved := old.public_token;
  else select c.public_token into saved from public.clients c where c.id = new.id;
  end if;
  -- En un "upsert" el trigger de INSERT corre aunque la fila ya exista: comparamos con lo guardado
  if new.public_token is distinct from saved
     and not public.is_admin() then
    raise exception 'Solo un administrador puede gestionar links públicos';
  end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['clients','tasks','pages','tags','meetings'] loop
    execute format('drop trigger if exists stamp_%1$s on public.%1$I', t);
    execute format('create trigger stamp_%1$s before insert or update on public.%1$I for each row execute function public.stamp_row()', t);
  end loop;
end $$;
drop trigger if exists guard_token on public.clients;
create trigger guard_token before insert or update on public.clients
  for each row execute function public.guard_public_token();

-- ─── 4. Seguridad a nivel de fila (RLS) ────────────────────────────────────
alter table public.profiles enable row level security;
alter table public.clients  enable row level security;
alter table public.tasks    enable row level security;
alter table public.pages    enable row level security;
alter table public.tags     enable row level security;
alter table public.meetings enable row level security;
alter table public.activity enable row level security;

-- Visitantes sin login: cero acceso directo a las tablas
revoke all on public.profiles, public.clients, public.tasks, public.pages,
              public.tags, public.meetings, public.activity from anon;

-- Perfiles: todos los logueados ven al equipo; solo un admin cambia roles/permisos
drop policy if exists profiles_select on public.profiles;
drop policy if exists profiles_update on public.profiles;
create policy profiles_select on public.profiles for select to authenticated using (true);
create policy profiles_update on public.profiles for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
revoke insert, delete on public.profiles from authenticated;

-- Clientes: crear y borrar solo admin/partner; ver y editar según permisos
drop policy if exists clients_select on public.clients;
drop policy if exists clients_insert on public.clients;
drop policy if exists clients_update on public.clients;
drop policy if exists clients_delete on public.clients;
create policy clients_select on public.clients for select to authenticated using (public.can_see_client(id));
-- (un miembro puede "re-insertar" un cliente existente: así guarda la app sus ediciones)
create policy clients_insert on public.clients for insert to authenticated
  with check (public.can_manage_clients() or (public.client_exists(id) and public.can_see_client(id)));
create policy clients_update on public.clients for update to authenticated
  using (public.can_see_client(id)) with check (public.can_see_client(id));
create policy clients_delete on public.clients for delete to authenticated using (public.can_manage_clients());

-- Tareas, páginas, etiquetas y reuniones: según el cliente al que pertenecen
do $$
declare t text;
begin
  foreach t in array array['tasks','pages','tags','meetings'] loop
    execute format('drop policy if exists %1$s_select on public.%1$I', t);
    execute format('drop policy if exists %1$s_insert on public.%1$I', t);
    execute format('drop policy if exists %1$s_update on public.%1$I', t);
    execute format('drop policy if exists %1$s_delete on public.%1$I', t);
    execute format('create policy %1$s_select on public.%1$I for select to authenticated using (public.can_see_client(client_id))', t);
    execute format('create policy %1$s_insert on public.%1$I for insert to authenticated with check (public.can_see_client(client_id))', t);
    execute format('create policy %1$s_update on public.%1$I for update to authenticated using (public.can_see_client(client_id)) with check (public.can_see_client(client_id))', t);
    execute format('create policy %1$s_delete on public.%1$I for delete to authenticated using (public.can_see_client(client_id))', t);
  end loop;
end $$;

-- Actividad: solo se agrega (no se edita); cada uno firma con su propio usuario
drop policy if exists activity_select on public.activity;
drop policy if exists activity_insert on public.activity;
drop policy if exists activity_delete on public.activity;
create policy activity_select on public.activity for select to authenticated
  using (client_id is null or public.can_see_client(client_id));
create policy activity_insert on public.activity for insert to authenticated
  with check (user_id = auth.uid() and (client_id is null or public.can_see_client(client_id)));
create policy activity_delete on public.activity for delete to authenticated using (public.is_admin());
revoke update on public.activity from authenticated;

-- ─── 5. Vista pública por link (solo lectura, solo lo necesario) ───────────
-- Devuelve nombre del cliente, tareas activas y contenido. Nada más.
create or replace function public.get_public_client(token text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'name',     c.data->>'name',
    'color',    c.data->>'color',
    'initials', c.data->>'initials',
    'logo',     c.data->>'logo',
    'tasks', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', t.id, 'title', t.data->>'title', 'dueDate', t.data->>'dueDate',
               'status', t.data->>'status', 'priority', t.data->>'priority')
             order by t.data->>'dueDate')
      from public.tasks t
      where t.client_id = c.id and coalesce(t.data->>'status','') <> 'done'), '[]'::jsonb),
    'pages', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'type', p.data->>'type', 'title', p.data->>'title', 'content', p.data->>'content')
             order by p.data->>'date' desc nulls last)
      from public.pages p where p.client_id = c.id), '[]'::jsonb)
  )
  from public.clients c
  where length(token) >= 32 and c.public_token = token;
$$;

revoke all on function public.get_public_client(text) from public;
grant execute on function public.get_public_client(text) to anon, authenticated;
revoke all on function public.handle_new_user()    from public, anon, authenticated;
revoke all on function public.guard_public_token() from public, anon, authenticated;
revoke all on function public.client_exists(text)  from public, anon;
grant execute on function public.client_exists(text) to authenticated;
