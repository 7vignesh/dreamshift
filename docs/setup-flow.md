# The setup flow

Made from `web/setupflow.ts` by `node scripts/setup-flow-doc.mjs`; do not edit by hand (`web/setupflow.test.ts` fails when it is stale).
One wizard for the first start: the desktop app (Mac, Windows, Linux) and the browser. The concept with every text: `.mockups/onboarding-flow.html`.

Rules: Back always returns to exactly the screen shown before, with the answers kept. A screen that does not apply is skipped forward and back. ⛔ marks a step that cannot be undone: Back does not lead behind it. ↗ leaves the page: the desktop app opens the server, which goes on at P0 with the server phase ticked.

## Phases

- **Server**: S1 Your agents need a computer that never sleeps · S2b Is Dreamshift already on your server? · S2 Which hosting company should run your server? · S3 Connect your {company} account · S4 Choose your server · S6 Which hosting company? · S7 Create your server at {company} · S8 Run one command on your server · S9 Let your coding agent set it up · S5 Setting up your server · J1 Connect to your server
- **You**: P0 Try the keys in the demo · P1 What should your agents call you?
- **AI account**: P2 Connect your AI account
- **Extras**: P3 Connect GitHub · P4 Bring your work from this computer · P5 Let agents use apps on this computer? · P6 Allow two macOS permissions
- **Start**: P7 Now let’s make Dreamshift yours

## Tree

- **S1** Your agents need a computer that never sleeps
  - Set up a server for me (recommended) → **S2** Which hosting company should run your server?
    - Hetzner, DigitalOcean, Vultr or Akamai → **S3** Connect your {company} account
      - Continue (checks the API key) → **S4** Choose your server
        - Rent server (cannot be undone) → **S5** Setting up your server ⛔
          - Connect to my server → **P0** Try the keys in the demo (optional) ⛔ ↗
            - Finish the app tour (or skip it) → **P7** Now let’s make Dreamshift yours
              - Start setup with my agent → **the setup chat**
            - Needs you is empty (or Skip the demo) → **P1** What should your agents call you?
              - Continue → **P2** Connect your AI account (optional)
                - Sign in (or Connect later) → **P3** Connect GitHub (optional)
                  - Continue (or Skip) → **P4** Bring your work from this computer (optional)
                    - Bring it over (or Skip) → **P5** Let agents use apps on this computer?
                      - Yes, let agents use apps / Not now → **P6** Allow two macOS permissions (optional)
                        - Continue to the app tour → **P0** Try the keys in the demo (optional) (see above)
                        - Continue (or Skip: computer use stays off) → **P7** Now let’s make Dreamshift yours (see above)
      - Create the server by hand instead → **S7** Create your server at {company}
        - I created the server → **S5** Setting up your server (see above)
        - Hostinger: Set up a VPS you bought there with an API key → **S3** Connect your {company} account (see above)
    - Another hosting company → **S6** Which hosting company?
      - AWS Lightsail, Hostinger, OVHcloud, Google Cloud, … → **S7** Create your server at {company} (see above)
      - Let my coding agent do it → **S9** Let your coding agent set it up
        - I started my agent → **S5** Setting up your server (see above)
  - I already have a server → **S2b** Is Dreamshift already on your server?
    - Dreamshift is not on it yet → **S8** Run one command on your server
      - I ran the command → **S5** Setting up your server (see above)
    - Dreamshift is already on it → **J1** Connect to your server
      - Connect → **P0** Try the keys in the demo (optional) ⛔ ↗ (see above)

## Screens

### S1 `where`: Your agents need a computer that never sleeps

- Phase: Server. Main button: “Continue”.
- Shown only: in the desktop app before it has a server.
- Set up a server for me (recommended) → S2 `host`
- I already have a server → S2b `own-server`

### S2b `own-server`: Is Dreamshift already on your server?

- Phase: Server. Main button: “Continue”.
- Shown only: in the desktop app before it has a server.
- Dreamshift is not on it yet → S8 `command`
- Dreamshift is already on it → J1 `invite`

### S2 `host`: Which hosting company should run your server?

- Phase: Server. Main button: “Continue”.
- Shown only: in the desktop app before it has a server.
- Hetzner, DigitalOcean, Vultr or Akamai → S3 `host-key`
- Another hosting company → S6 `host-other`

### S3 `host-key`: Connect your {company} account

- Phase: Server. Main button: “Continue”.
- Shown only: in the desktop app before it has a server.
- Continue (checks the API key) → S4 `host-plan`
- Create the server by hand instead → S7 `manual`

### S4 `host-plan`: Choose your server

- Phase: Server. Main button: “Rent server for {price}/month”.
- Shown only: in the desktop app before it has a server.
- Rent server (cannot be undone) → S5 `progress` ⛔

### S6 `host-other`: Which hosting company?

- Phase: Server. Main button: “Continue”.
- Shown only: in the desktop app before it has a server.
- AWS Lightsail, Hostinger, OVHcloud, Google Cloud, … → S7 `manual`
- Let my coding agent do it → S9 `agent`

### S7 `manual`: Create your server at {company}

- Phase: Server. Main button: “I created the server”.
- Shown only: in the desktop app before it has a server.
- I created the server → S5 `progress`
- Hostinger: Set up a VPS you bought there with an API key → S3 `host-key`

### S8 `command`: Run one command on your server

- Phase: Server. Main button: “I ran the command”.
- Shown only: in the desktop app before it has a server.
- I ran the command → S5 `progress`

### S9 `agent`: Let your coding agent set it up

- Phase: Server. Main button: “I started my agent”.
- Shown only: in the desktop app before it has a server.
- I started my agent → S5 `progress`

### S5 `progress`: Setting up your server

- Phase: Server. Main button: “Connect to my server”.
- Shown only: in the desktop app before it has a server.
- Connect to my server → P0 `practice` (dialog: D1 the desktop app asks once: Connect to taskdesk-…? (a server Dreamshift created joins without asking)) ⛔ ↗

### J1 `invite`: Connect to your server

- Phase: Server. Main button: “Connect”.
- Shown only: in the desktop app before it has a server.
- Connect → P0 `practice` (dialog: D1 the desktop app asks once: Connect to taskdesk-…?) ⛔ ↗

### P0 `practice`: Try the keys in the demo

- Phase: You. Main button: “Next”, with Skip.
- Shown only: where there is a keyboard (not in the iPhone and Android apps).
- Finish the app tour (or skip it) → P7 `intro`
- Needs you is empty (or Skip the demo) → P1 `hello`

### P1 `hello`: What should your agents call you?

- Phase: You. Main button: “Continue”.
- Continue → P2 `model`

### P2 `model`: Connect your AI account

- Phase: AI account. Main button: “Sign in with Claude”, with Skip.
- Sign in (or Connect later) → P3 `github`

### P3 `github`: Connect GitHub

- Phase: Extras. Main button: “Continue”, with Skip.
- Shown only: when the person also uses Dreamshift for code (P1).
- Continue (or Skip) → P4 `bring`

### P4 `bring`: Bring your work from this computer

- Phase: Extras. Main button: “Bring it over”, with Skip.
- Shown only: when there is something to bring: sessions of Claude Code, Codex or Antigravity, or on a server this computer’s setup.
- Bring it over (or Skip) → P5 `computer`

### P5 `computer`: Let agents use apps on this computer?

- Phase: Extras. Main button: “Continue”.
- Shown only: in the desktop app (a Mac on its own service, or any desktop app on a server).
- Yes, let agents use apps / Not now → P6 `access`

### P6 `access`: Allow two macOS permissions

- Phase: Extras. Main button: “Continue”, with Skip.
- Shown only: in the Mac app (on its own service, or on a server when the app reads Cua Driver on the Mac itself), after a yes on P5.
- Continue to the app tour → P0 `practice`
- Continue (or Skip: computer use stays off) → P7 `intro`

### P7 `intro`: Now let’s make Dreamshift yours

- Phase: Start. Main button: “Start setup with my agent”.
- Start setup with my agent → the setup chat

## Where it starts

- On a server (the desktop app after Connect, or a browser): P0 (the practice). The browser has no server phase.
- In the desktop app without a server: S1 (File › Set Up a New Server… opens S2 or, while a setup runs, S5; Back on the first screen then returns to the server the app was on).
- In a browser on a computer’s own service: P0 (no server phase).
- The desktop app’s first start has no “only this computer”: its agents run on a server. Finish later in the server phase (S1 too) asks first (“Finish setup later?”: Keep going is the default and Esc, Enter or ⌘↵ confirms), then pauses the setup: the window closes, and the next start opens S1 again, or S5 while a server is still being set up. A computer that already runs Dreamshift on its own (chats, no server) opens as before and never comes back here.
- Nothing is installed before the AI account: P2 installs Claude Code when Claude is picked, P3 the GitHub CLI (and on a Mac, optionally, Apple’s Command Line Tools).
