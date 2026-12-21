-- A "clean only" reel: the owner ticked a box at upload so the reel is only
-- cleaned (pauses cut, speed adjusted) with no components and no captions. The
-- flag is fixed at upload: the owner insert grant covers it, and no update grant
-- is added, so it never changes afterwards.
alter table public.reels
  add column clean_only boolean not null default false;

grant insert (clean_only) on public.reels to authenticated;
