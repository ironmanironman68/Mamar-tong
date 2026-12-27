-- Mamar Tong: Facebook-style post reactions (add Wow / Sad / Angry).
-- Idempotent: safe to run more than once.

alter table public.reactions
  drop constraint if exists reactions_reaction_check;

alter table public.reactions
  add constraint reactions_reaction_check
  check (reaction in ('like', 'love', 'haha', 'wow', 'sad', 'angry'));
