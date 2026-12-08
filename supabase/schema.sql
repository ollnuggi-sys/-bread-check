-- ═══════════════════════════════════════════════════════════════════════════
--  빵 입고 검수 앱 · 회원 / 로그인 / 승인 시스템 (Supabase 스키마)
--  Supabase Dashboard → SQL Editor 에 이 파일 내용을 통째로 붙여 넣고 RUN 하세요.
--  여러 번 실행해도 안전하도록 만들었습니다(idempotent).
-- ═══════════════════════════════════════════════════════════════════════════

create extension if not exists pgcrypto;

-- ───────────────────────────────────────────────────────────────────────────
--  1. 회원 프로필  (auth.users 1명당 1줄)
-- ───────────────────────────────────────────────────────────────────────────
create table if not exists public.profiles (
  id                uuid primary key references auth.users (id) on delete cascade,
  email             text,
  nickname          text,                                  -- 닉네임
  name              text,                                  -- 이름
  branch_name       text,                                  -- 지점명
  phone             text,                                  -- 연락처

  role              text not null default 'member'         -- 사장님 / 일반 회원
                      check (role in ('admin', 'member')),
  status            text not null default 'pending'        -- 승인 대기 / 승인 / 거절 / 정지
                      check (status in ('pending', 'approved', 'rejected', 'suspended')),

  -- 나중에 유료 결제를 붙일 때를 위한 자리 (지금은 free / none)
  plan              text not null default 'free'
                      check (plan in ('free', 'trial', 'basic', 'pro', 'owner')),
  payment_status    text not null default 'none'
                      check (payment_status in ('none', 'pending', 'active', 'past_due', 'canceled')),

  -- AI 사용량 (하루 1번 리셋, 한국 시간 기준)
  daily_usage_count integer not null default 0,
  usage_day         date not null default ((now() at time zone 'Asia/Seoul')::date),
  usage_total       integer not null default 0,
  last_used_at      timestamptz,

  memo              text,                                  -- 사장님이 남기는 메모
  approved_by       uuid references auth.users (id) on delete set null,
  approved_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists profiles_status_idx     on public.profiles (status, created_at desc);
create index if not exists profiles_role_idx       on public.profiles (role);
create index if not exists profiles_branch_idx     on public.profiles (branch_name);

comment on table public.profiles is '빵 검수 앱 회원. 가입하면 status=pending, 사장님이 승인해야 앱 사용 가능.';

-- 컬럼 이름 변경 등으로 이미 만들어져 있을 때를 대비한 보강
alter table public.profiles add column if not exists usage_day   date not null default ((now() at time zone 'Asia/Seoul')::date);
alter table public.profiles add column if not exists usage_total integer not null default 0;
alter table public.profiles add column if not exists memo        text;
alter table public.profiles add column if not exists approved_by uuid references auth.users (id) on delete set null;
alter table public.profiles add column if not exists updated_at  timestamptz not null default now();

-- ───────────────────────────────────────────────────────────────────────────
--  2. 알림 기록  (가입 알림이 카카오톡으로 나갔는지 · 실패했는지 남긴다)
-- ───────────────────────────────────────────────────────────────────────────
create table if not exists public.notifications (
  id         bigserial primary key,
  kind       text not null default 'signup',               -- signup / kakao / payment ...
  member_id  uuid references public.profiles (id) on delete set null,
  channel    text not null default 'kakao',                -- kakao / app / email
  title      text,
  body       text,
  sent       boolean not null default false,
  error      text,
  created_at timestamptz not null default now()
);

create index if not exists notifications_created_idx on public.notifications (created_at desc);
create index if not exists notifications_member_idx  on public.notifications (member_id, created_at desc);

-- ───────────────────────────────────────────────────────────────────────────
--  3. 서버 전용 설정 저장소  (카카오 refresh token 처럼 서버만 알아야 하는 값)
-- ───────────────────────────────────────────────────────────────────────────
create table if not exists public.app_settings (
  key        text primary key,
  value      text,
  updated_at timestamptz not null default now()
);

-- ═══════════════════════════════════════════════════════════════════════════
--  4. 함수
-- ═══════════════════════════════════════════════════════════════════════════

-- 4-1) 로그인한 사람이 사장님(admin)인가?  ─ RLS 정책에서 사용
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
     where id = auth.uid()
       and role = 'admin'
       and status = 'approved'
  );
$$;

grant execute on function public.is_admin() to anon, authenticated;

-- 4-2) 가입하면 프로필을 자동으로 만들어 주는 트리거
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, nickname, name, branch_name, phone)
  values (
    new.id,
    new.email,
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'nickname', '')), ''),
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'name', '')), ''),
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'branch_name', '')), ''),
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'phone', '')), '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 4-3) trigger 가 놓친 경우를 위한 안전장치 (앱이 로그인 직후 호출)
--      본인 프로필이 없으면 pending 상태로 만들어 준다. 상태·권한은 지정할 수 없다.
create or replace function public.ensure_profile()
returns public.profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.profiles;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  insert into public.profiles (id, email)
  select u.id, u.email from auth.users u where u.id = auth.uid()
  on conflict (id) do nothing;

  select * into v_row from public.profiles where id = auth.uid();
  return v_row;
end;
$$;

grant execute on function public.ensure_profile() to authenticated;

-- 4-4) updated_at 자동 갱신 + 회원이 스스로 권한/상태를 바꾸지 못하게 막는 가드
create or replace function public.guard_profile_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.updated_at := now();

  -- 사장님(또는 service_role · SQL 편집기)이 아닌 사람은
  -- role / status / plan / payment_status / 사용량을 건드릴 수 없다.
  if auth.uid() is not null and not public.is_admin() then
    if new.role           is distinct from old.role
       or new.status         is distinct from old.status
       or new.plan           is distinct from old.plan
       or new.payment_status is distinct from old.payment_status
       or new.daily_usage_count is distinct from old.daily_usage_count
       or new.usage_day      is distinct from old.usage_day
       or new.usage_total    is distinct from old.usage_total
       or new.approved_by    is distinct from old.approved_by
       or new.approved_at    is distinct from old.approved_at
       or new.id             is distinct from old.id then
      raise exception '이 항목은 사장님만 바꿀 수 있습니다.' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists profiles_guard_update on public.profiles;
create trigger profiles_guard_update
  before update on public.profiles
  for each row execute function public.guard_profile_update();

-- 4-5) 사장님 기능: 승인 / 거절 / 정지 / 해제
create or replace function public.admin_set_member_status(
  target_id   uuid,
  new_status  text,
  note        text default null
)
returns public.profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.profiles;
begin
  if not public.is_admin() then
    raise exception '사장님만 할 수 있는 일입니다.' using errcode = '42501';
  end if;
  if new_status not in ('pending', 'approved', 'rejected', 'suspended') then
    raise exception '알 수 없는 상태입니다: %', new_status;
  end if;
  if target_id = auth.uid() and new_status <> 'approved' then
    raise exception '내 계정 상태는 바꿀 수 없습니다.' using errcode = '42501';
  end if;

  update public.profiles
     set status      = new_status,
         approved_by = case when new_status = 'approved' then auth.uid() else approved_by end,
         approved_at = case when new_status = 'approved' then coalesce(approved_at, now()) else approved_at end,
         memo        = coalesce(note, memo)
   where id = target_id
  returning * into v_row;

  if v_row.id is null then
    raise exception '해당 회원을 찾을 수 없습니다.';
  end if;

  insert into public.notifications (kind, member_id, channel, title, body, sent)
  values ('status', target_id, 'app', '회원 상태 변경', new_status, true);

  return v_row;
end;
$$;

grant execute on function public.admin_set_member_status(uuid, text, text) to authenticated;

-- 4-6) 사장님 기능: 요금제 · 결제 상태 바꾸기 (지금은 free/none 그대로 두면 됩니다)
create or replace function public.admin_set_member_plan(
  target_id     uuid,
  new_plan      text,
  new_payment   text default null
)
returns public.profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.profiles;
begin
  if not public.is_admin() then
    raise exception '사장님만 할 수 있는 일입니다.' using errcode = '42501';
  end if;
  if new_plan not in ('free', 'trial', 'basic', 'pro', 'owner') then
    raise exception '알 수 없는 요금제입니다: %', new_plan;
  end if;
  if new_payment is not null and new_payment not in ('none', 'pending', 'active', 'past_due', 'canceled') then
    raise exception '알 수 없는 결제 상태입니다: %', new_payment;
  end if;

  update public.profiles
     set plan           = new_plan,
         payment_status = coalesce(new_payment, payment_status)
   where id = target_id
  returning * into v_row;

  if v_row.id is null then
    raise exception '해당 회원을 찾을 수 없습니다.';
  end if;
  return v_row;
end;
$$;

grant execute on function public.admin_set_member_plan(uuid, text, text) to authenticated;

-- 4-7) 사장님 기능: 회원을 사장님으로 / 일반 회원으로
create or replace function public.admin_set_member_role(target_id uuid, new_role text)
returns public.profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.profiles;
begin
  if not public.is_admin() then
    raise exception '사장님만 할 수 있는 일입니다.' using errcode = '42501';
  end if;
  if new_role not in ('admin', 'member') then
    raise exception '알 수 없는 권한입니다: %', new_role;
  end if;
  if target_id = auth.uid() and new_role <> 'admin' then
    raise exception '내 사장님 권한은 스스로 뺄 수 없습니다.' using errcode = '42501';
  end if;

  update public.profiles set role = new_role where id = target_id returning * into v_row;
  if v_row.id is null then
    raise exception '해당 회원을 찾을 수 없습니다.';
  end if;
  return v_row;
end;
$$;

grant execute on function public.admin_set_member_role(uuid, text) to authenticated;

-- 4-8) AI 사용량 1회 차감 (gemini-proxy 가 호출)
--      반환: { allowed, reason?, used, limit, remaining }
create or replace function public.consume_usage(p_limit integer default 40)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_row  public.profiles;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_used integer;
begin
  if v_uid is null then
    return jsonb_build_object('allowed', false, 'reason', 'unauthenticated');
  end if;

  select * into v_row from public.profiles where id = v_uid for update;
  if v_row.id is null then
    return jsonb_build_object('allowed', false, 'reason', 'no_profile');
  end if;
  if v_row.status <> 'approved' then
    return jsonb_build_object('allowed', false, 'reason', 'not_approved', 'status', v_row.status);
  end if;

  v_used := case when v_row.usage_day = v_today then coalesce(v_row.daily_usage_count, 0) else 0 end;

  if v_used >= greatest(p_limit, 1) then
    update public.profiles
       set usage_day = v_today, daily_usage_count = v_used
     where id = v_uid;
    return jsonb_build_object('allowed', false, 'reason', 'limit',
                              'used', v_used, 'limit', p_limit, 'remaining', 0);
  end if;

  update public.profiles
     set usage_day         = v_today,
         daily_usage_count = v_used + 1,
         usage_total       = coalesce(usage_total, 0) + 1,
         last_used_at      = now()
   where id = v_uid;

  return jsonb_build_object('allowed', true,
                            'used', v_used + 1,
                            'limit', p_limit,
                            'remaining', greatest(p_limit - (v_used + 1), 0));
end;
$$;

grant execute on function public.consume_usage(integer) to authenticated;

-- 4-9) AI 요청이 실패했을 때 사용량 되돌리기 (gemini-proxy 가 호출)
create or replace function public.release_usage()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_today date := (now() at time zone 'Asia/Seoul')::date;
begin
  if v_uid is null then
    return;
  end if;
  update public.profiles
     set daily_usage_count = greatest(coalesce(daily_usage_count, 0) - 1, 0),
         usage_total       = greatest(coalesce(usage_total, 0) - 1, 0)
   where id = v_uid
     and usage_day = v_today;
end;
$$;

grant execute on function public.release_usage() to authenticated;

-- 4-10) (나중에) 카드 결제 웹훅이 결제 성공을 알리면 자동 승인하는 함수
--       service_role(서버)만 실행할 수 있다. 지금은 쓰지 않아도 된다.
create or replace function public.approve_by_payment(
  p_email   text,
  p_plan    text default 'basic',
  p_payment text default 'active'
)
returns public.profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.profiles;
begin
  update public.profiles
     set status         = 'approved',
         plan           = p_plan,
         payment_status = p_payment,
         approved_at    = coalesce(approved_at, now())
   where lower(email) = lower(p_email)
  returning * into v_row;

  if v_row.id is not null then
    insert into public.notifications (kind, member_id, channel, title, body, sent)
    values ('payment', v_row.id, 'app', '결제 자동 승인', p_plan || ' / ' || p_payment, true);
  end if;
  return v_row;
end;
$$;

revoke all on function public.approve_by_payment(text, text, text) from public, anon, authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
--  5. RLS (행 수준 보안)  ─ 회원은 자기 줄만, 사장님은 전부
-- ═══════════════════════════════════════════════════════════════════════════
alter table public.profiles      enable row level security;
alter table public.notifications enable row level security;
alter table public.app_settings  enable row level security;

-- profiles ---------------------------------------------------------------
drop policy if exists profiles_select_own   on public.profiles;
drop policy if exists profiles_select_admin on public.profiles;
drop policy if exists profiles_update_own   on public.profiles;

create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = auth.uid());

create policy profiles_select_admin on public.profiles
  for select to authenticated
  using (public.is_admin());

-- 본인 줄의 '내 정보' 4개 항목만 고칠 수 있다 (권한·상태·사용량은 위 트리거가 막는다)
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

revoke insert, delete on public.profiles from anon, authenticated;
revoke update on public.profiles from anon, authenticated;
grant  update (nickname, name, branch_name, phone) on public.profiles to authenticated;

-- notifications ----------------------------------------------------------
drop policy if exists notifications_select_admin on public.notifications;
create policy notifications_select_admin on public.notifications
  for select to authenticated
  using (public.is_admin());

revoke all on public.notifications from anon, authenticated;
grant select on public.notifications to authenticated;

-- app_settings -----------------------------------------------------------
revoke all on public.app_settings from anon, authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
--  6. 첫 사장님 만들기  ← 아래 두 줄의 이메일만 실제 사장님 이메일로 바꿔서 실행
--     (먼저 앱에서 회원가입을 한 번 해 두어야 합니다)
-- ═══════════════════════════════════════════════════════════════════════════
-- update public.profiles
--    set role = 'admin', status = 'approved', approved_at = now()
--  where email = '사장님이메일@example.com';

-- 확인용: 회원 목록 보기
-- select nickname, name, branch_name, email, role, status, plan, daily_usage_count, last_used_at, created_at
--   from public.profiles order by created_at desc;
