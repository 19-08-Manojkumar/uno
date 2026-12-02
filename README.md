# UNO Arena

UNO Arena is a polished, mobile-friendly private-room card game built with Next.js, TypeScript, Framer Motion, Zustand-ready state boundaries, and Supabase-ready persistence.

## Run locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`. Guest profile identity is persisted in the browser. The lobby includes a local Arena table so the complete game loop can be explored without credentials; the migration in `supabase/migrations` contains the production room, presence, private-hand, history, RLS, and transactional action boundaries for connecting a Supabase project.

## Supabase setup

1. Create a Supabase project and enable Anonymous Sign-ins under Authentication.
2. Run `supabase/migrations/202511230001_uno_arena.sql` in the SQL editor.
3. Copy `.env.example` to `.env.local` and fill in the project URL and anon key.
4. Connect room creation/join and the client Realtime channel to the RPCs in `lib/supabase.ts`.

The service-role key is never used by the browser. The SQL separates public session state from `player_hands`, enables RLS, and uses an optimistic version check in `submit_game_action` to reject stale duplicate moves.

## Quality checks

```bash
npm test
npm run build
```

The UNO engine in `lib/uno-engine.ts` is intentionally framework-free and covers deck creation, dealing, matching, wild-color selection, turn advancement, reshuffling, UNO declarations, and win detection.
