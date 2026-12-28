---
paths:
  - "web/star.ts"
  - "web/StarPrompt.tsx"
  - "server/githubstar.ts"
---

GitHub star prompt (like T3 Code's): `web/star.ts` (rules, tested: asks after more than 5 messages sent from this device, once per session, after 30 s idle) and `web/StarPrompt.tsx` (the card, confetti; App renders it in the sidebar's `.side-bottom` above the account row, part of the sidebar so it covers no page, and with the sidebar hidden it waits there until the sidebar shows); `server/githubstar.ts` checks and stars `STAR_REPO` with the stored GitHub CLI login (`gh api user/starred/…`; multiplayer: as the person through the wrapper), `GET`/`POST /api/github-star` in `routes/settings.ts` (the person's own click only, never an agent). Never asks when that login already starred it or the person closed it (`githubStar` in the person's settings + local storage). An environment token never overrides the stored sign-in. If GitHub cannot accept the star, the prompt offers an explicit Open GitHub button. Every Sign in to GitHub button (the setup checklist's GitHub item, Settings › Bug reports) has a "Star Dreamshift on GitHub" tickbox next to it, ticked by default (`StarTick`): ticked, `POST /api/github/login {star: true}` stars the repository with the new login once the sign-in terminal exits 0 (`routes/setup.ts`). The welcome tour's GitHub step shows it as a card with a star and a switch (`StarTick card`, `web/css/star-card.css`), next to "Agents reach only the repositories you pick" with Pick repositories (R, also before the sign-in).
