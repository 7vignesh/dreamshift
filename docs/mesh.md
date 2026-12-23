# The Dreamshift network

Dreamshift's own private network, the only way people's computers and phones reach a Dreamshift server. The server runs it for its people: nobody needs a Tailscale account, the Tailscale app or a VPN profile. The desktop app and the phone apps carry the network inside them, and a device joins with a one-time code from Settings › Environments › Add.

Dreamshift no longer supports Tailscale as a way in (TAS-298). Its engine is still inside: the server's node is a userspace `tailscaled` and the apps use `tsnet`, both against the server's own Headscale. A phone that scans an old Tailscale code (`taskdesk://pair?…`) is told to make a phone code in Settings › Environments › Add › Add phone on a device that is in already. A Tailscale the machine runs for anything else (SSH, other services) may stay; Dreamshift never stops, changes or removes it.

## How it works

```
 desktop app / phone app                         Dreamshift server
 ┌──────────────────────────┐                    ┌─────────────────────────────────────────────────────┐
 │ page / native calls      │                    │ taskdesk-headscale  (public 443/tcp, 3478/udp)      │
 │   → http://127.0.0.1:N   │   WireGuard        │   coordination + relay (DERP), Let's Encrypt cert   │
 │                          │                    │ taskdesk.service  (public 8444/tcp, same cert)      │
 │                          │                    │   only sign-ins coming back (/oauth/cb, /oauth/google)│
 │ taskdesk-net (mesh/, Go) │ ═════════════════► │ taskdesk-mesh  (tailscaled, userspace, tag:taskdesk)│
 │   userspace node + proxy │   direct or relay  │   serve :80   → /run/taskdesk/http.sock (web + API) │
 │   + loopback SSH forward │                    │   serve :5272 → 127.0.0.1:5272 (phone listener)     │
 └──────────────────────────┘                    │   serve :22   → 127.0.0.1:22 (sshd, key-only)       │
                                                 └─────────────────────────────────────────────────────┘
```

- **Coordination server:** [Headscale](https://github.com/juanfont/headscale) (BSD-3), one pinned version (`scripts/install-headscale.sh`, SHA-256 checked), run as `taskdesk-headscale.service`. Its own relay (DERP) and STUN; no outside relay map, so no traffic or metadata goes to Tailscale's servers. Public on 443/tcp of the public address (control and relay over HTTPS, the certificate from Let's Encrypt by TLS-ALPN-01) and 3478/udp; the server's node takes direct connections on 41642/udp; the sign-in address (below) is on 8444/tcp. The name is `TASKDESK_MESH_HOST`, by default `<public IPv4 with dashes>.sslip.io` (no domain needed). Let's Encrypt gives at most 5 certificates per name in 7 days, and every install on one IP asks for the same default name: when that limit is used up, `mesh.sh` takes `<public IPv4>.nip.io` by itself (kept in `/etc/taskdesk/mesh.conf`; a name you set is never replaced). When no certificate comes, `mesh.sh` names the reason from Headscale's log: the rate limit (with another name and the date Let's Encrypt gives), 443/tcp blocked from outside (a connection error, too many failed tries, or no clear reason after the wait: a cloud firewall in front of the server, which ufw cannot see, leaves no connection error in the log), with the setup page's steps to open it at the server's provider, or Let's Encrypt's own error (caa…).
- **The server's node:** a second `tailscaled` in userspace (`taskdesk-mesh.service`, socket `/run/taskdesk-mesh/tailscaled.sock`). It has no network interface, so a system Tailscale the machine runs for anything else is untouched. `tailscale serve` there forwards port 80 to Dreamshift's unix socket and names the caller's person in `Tailscale-User-Login`; `identity.ts` reads that header only on serve's socket and only a login `<id>@taskdesk.invalid` counts.
- **People:** each person is one Headscale user `<person id>@taskdesk.invalid`. Only Dreamshift makes these users (through Headscale's CLI socket, root and group `headscale` only), so the name is the person: `personByLogin` (`people.ts`) maps it while `TASKDESK_MESH_CONTROL` is set. `.invalid` can never be a real email domain, so no other login can look like one.
- **Access rule:** every person's devices may reach only the server (`tag:taskdesk`), never each other's devices (`/etc/headscale/policy.hujson`).
- **Devices:** `mesh/` (Go module, `tailscale.com/tsnet`): a userspace node and a local proxy on `127.0.0.1`. No system VPN, no VPN entitlement on iOS, no root: it carries only the app's own traffic.

## Sign-ins

A connector's OAuth sign-in (and a Google account's Sign in again, and OpenRouter's) ends with the provider sending the browser back to the server. The server's name on the network (`taskdesk.mesh.internal`) opens only inside the apps, so the server takes the sign-in back itself on the network's public name, which already has a Let's Encrypt certificate: `https://<TASKDESK_MESH_HOST>:8444/oauth/cb/<person>/<connector>` (`server/signinreturn.ts`). It works from every device: the phone app, a browser, the server browser, with no network on that device. The desktop app keeps its own way when it offers its loopback listener (below). Nothing goes through a central service.

- **Bound to the browser that started it:** Dreamshift hands out `https://<name>:8444/oauth/start/<nonce>`, not the provider's address. That link (single use, 15 minutes) sets an HttpOnly, Secure, SameSite=Lax cookie for `/oauth/` with a secret of this one sign-in and sends the browser on to the provider (or the Google page). The way back counts only with that cookie, so someone who gets the provider's link and consents with their own account in their own browser cannot finish your sign-in (connector, Google and OpenRouter alike). Lax cookies go along on the provider's redirect back (a top-level GET) in a browser, the iPhone's in-app sign-in (ASWebAuthenticationSession, shared session), an Android Custom Tab, the desktop app's system browser and the server browser.
- **What it serves:** only the start links, the provider's answer (`GET /oauth/cb/<person>/<connector>?code|error&state`), a Google account's sign-in page with its 15-minute ticket (`GET /oauth/google/<connector>?t=…` and `…/status`) OpenRouter's answer (`GET /oauth/cb/openrouter`) and a phone code typed by hand (`GET /pair/<code>`: the phone's invite link as JSON, once; wrong tries limited; docs/phone-setup.md "Type the code"). It also serves a connector's client metadata document (`GET /oauth/client-metadata/<person>/<connector>.json`) for a service that takes one instead of letting apps register. Everything else is 404: no web UI, no API, and no identity header counts (Tailscale-* headers are dropped). A callback counts only as the answer to a sign-in Dreamshift started for that person and connector in the last 15 minutes (single use, matched by its state); the person's kit then checks the state and its PKCE verifier again. Per address at most 120 requests a minute and 20 open connections, a TLS handshake within 5 seconds (a socket that sends nothing is dropped then), addresses up to 8 KB, no request body; no-store, no-referrer and a CSP of `default-src 'none'` (the Google page's script runs only with its nonce).
- **After it:** back into the phone app (`taskdesk://logins`) when it started there; to the web app's public name when it started there (that window closes itself); else a short page that says it worked and to go back to Dreamshift (the desktop app reads the list again when its window gets the focus).
- **Set up by `mesh.sh`** (step 5): the port in ufw, `TASKDESK_SIGNIN_PORT` (8444; 8443 is published pages') and `TASKDESK_SIGNIN_ADDR` (the public IPv4, like Headscale) in `/etc/taskdesk/env`, and `taskdesk-signin-cert.{service,path,timer}`, which copy Headscale's certificate file for that name (in `/var/lib/headscale/cache`, 0600 in a 0700 folder Headscale resets on every start) to `/var/lib/taskdesk-signin/cert.pem` (headscale:taskdesk 0640, the folder 2750) whenever Headscale renews it, and daily. The copy runs as `headscale`, never follows a link (`scripts/server/signin-cert-copy.sh`, O_NOFOLLOW) and may write only that folder (ProtectSystem=strict, ProtectHome, NoNewPrivileges, no network). The service takes a renewed certificate without a restart; without a usable one it does not listen and says why in its log and in the sign-in's error. `TASKDESK_SIGNIN_PORT=off sudo scripts/server/mesh.sh` leaves it out. **A firewall in front of the server must let in 8444/tcp too**, like 443/tcp; the setup page's steps per provider name it. The service notes the first finished TLS handshake from an address that is not the server's own (`<data>/signin-return.json`); until then the Connectors page and `doctor-server.sh` say that nothing outside has reached it yet. On a cloud with 1:1 NAT the public IP is on no interface: `mesh.sh` then binds `0.0.0.0` (like Headscale); an address set by hand that is on no interface makes the listener log why and sign-ins fall back.
- **Redirect choice:** this address for every start except the desktop app's when it offers its loopback listener (that way works as before: a public name, else the listener); else a public name (`TASKDESK_PUBLIC_HOSTS`, not the network's name); else the desktop app's loopback listener (`electron/oauthcallback.cjs`); else the sign-in says it cannot start and why. A connector with an OAuth app of your own (or a client metadata document) must name the new address once (next to the one the desktop app uses): the Connectors page and `GET /api/logins/redirect` show it. Self-registered clients follow by themselves (the kit keeps one per redirect).

## Connecting a device

Settings › Environments › Add (server only, `caps.mesh`) makes invite links: **Add computer** (C), **Add phone** (P) (`POST /api/mesh/join`, the person's own click only, never an agent). The devices themselves are listed on Settings › Environments, under **My devices**, below the **Server** (one per Dreamshift network): each machine once, a computer that is both a device of the network and a place for chats as one row (`GET /api/mesh` gives such a device its `place`; `web/devicegroups.cases.json` is the rule all apps run). The phone apps have the same page (list, Add a computer as text to copy or send, Add a phone as a QR code, Remove from the network; the phone listener allows `GET /api/mesh`, `POST /api/mesh/join` and `DELETE /api/mesh/devices/:id`, the phone being the person's own; for places also adding an SSH place, removing one and the default, which `routes/places.ts` lets only an admin do). A code is good for one device for 30 minutes:

```
taskdesk://join?control=https%3A%2F%2Fmesh.example.com&target=taskdesk.mesh.internal%3A80&key=hskey-auth-…
```

The phone's code also carries the person's phone-listener token (`&token=…`), so one scan does both. The very first device of a server without any other way in: `sudo scripts/server/mesh.sh --join <person id>` prints a code (and a QR code with `qrencode`). That one is a computer code (no `token`): the phone apps do not join with it and answer it with a hint to Add a phone on a computer that is in already (`Pairing.isComputerJoin`, Android and iPhone).

### A computer from the phone

A desktop app that is on no server yet can join without copying a link: the welcome tour's **Connect to your server** screen (web/ServerWizard.tsx) has a switch **Invite link | Connect using phone**; the invite link field is picked first, and the QR code shows (and is made) only while **Connect using phone** is picked:

```
taskdesk://add-computer?c=tdc1_<id>_<key>&k=<X25519 public key>&name=<the computer's name>
```

with a claim token (the relay id and its write secret; the format of a setup without SSH, `electron/setupclaim.cjs`) and the public half of an X25519 key pair, both made on the computer and kept in memory only (`electron/phonejoin.cjs`; 5 minutes, once). The phone app, already on the person's server, scans it under Settings › Environments › Add › Add computer (it opens the scanner; "Get a code to paste instead" makes the old invite link), asks "Add <name> to your Dreamshift network?" and sends both to its server: `POST /api/mesh/join {kind: "desktop", claim, key}` (the person only, like every join code). The server makes a desktop code for the person (`joinCode`) and puts it, sealed to that public key (X25519 with a key of its own for each invite, HKDF-SHA256 bound to the relay id and both keys, AES-256-GCM; `sealTo`), on the setup relay (`server/phonejoin.ts`, `setup-relay/`), never back to the phone; it answers `{sent: true}`. Whoever saw the QR code knows the relay entry, but only the computer with the private key can read the invite. The desktop app polls the relay, opens it (only a report of kind `pair` for its own id with an https control host, `readPair`), deletes it from the relay, asks once in the same dialog as any invite link, with the server's address in the question itself and a warning to cancel unless the person just scanned it with their own phone (anyone who saw the QR code could send an invite of their own server), and joins. Since it joined with the person's own desktop code it is paired at once (below). `TASKDESK_SETUP_RELAY=off` on the server turns this off (the phone shows why); a server and a desktop app must use the same relay (the default, unless both set `TASKDESK_SETUP_RELAY`). Only the phone apps' own scanner takes the code: the apps do not handle `taskdesk://add-computer` as a link opened from outside (a message, a web page, the camera app), since one tap on someone else's link would give their computer the person's identity on the network.

**A new device is told.** Every device that joins a person's network, whichever way (an invite link, Connect using phone, `sudo taskdesk-join`), is told to that person on all their devices: a push, a browser notification and a notice in the open app, "<name> joined your Dreamshift network. Not yours? Remove it in Settings › Environments." (`server/meshwatch.ts`: Headscale's node list every minute against `<data>/mesh-seen.json`; the first look only records). A join the person did not make, from a phished QR code or link, does not stay unseen.

A device leaves with Remove on that page (`DELETE /api/mesh/devices/:id`, own devices only).

**A computer that joins is paired at once.** The channel to the person's computer (`server/macchannel.ts`, "Run on my computer") asks for the person's OK the first time a device connects. A computer that joined with a desktop code the person made needs no second OK: the code was it. `joinCode` keeps the id of each key it made (`<data>/mesh-keys.json`: key id, user, kind, time; never the key), and `joinedWithOwnCode` checks that the node's Headscale user is the person's and that it registered with one of their desktop keys; then the channel pairs it without a question. The codes root makes for a person (`scripts/server/mesh.sh --join`: the first code on a new server's setup page, taskdesk-claim's fresh ones, `sudo taskdesk-join`) count the same: mesh.sh notes each key id in `<data>/mesh-join-keys.json` (`note_join_key`, same format, never the key), so the first computer of a new server is paired by its join too. A phone code, another person's key or a key made outside Dreamshift never counts. A computer that was paired before under its host name is linked to its new node (`sameAs`): the old pairing carries over without a new OK, and whichever of the two is online is the default computer. Any other computer still asks: the request shows in the sidebar, ⇧D and the phone apps' Your computer page (with a push), and a refused computer is listed there with Allow and Forget.

## The client contract (desktop and phone apps)

All apps use the same Go code (`mesh/meshclient`):

1. Keep one state folder per server (the node's keys; the join key is needed only the first time). A new invite link (another person, or the same one again) always starts a new node in an empty folder: tsnet ignores a join key while its folder holds a node, and Headscale then had two nodes of one machine key, the new one never online (#1112). The running connection stays up while the new node joins (on a proxy port of its own) and ends only once the join worked: a used or expired code, or no network, leaves the person connected as before. The node it replaces then leaves the network where it can (`taskdesk-net --logout`, `meshclient.Logout`: Headscale expires it); the phone apps delete the old folder on a new pairing.
2. Start the node: the desktop app runs `taskdesk-net --control <control> --state <dir> --target <target> --hostname <device> --authkey-stdin` and writes the key as the first line of its stdin; the phone apps call `mobile.Start(control, key, stateDir, hostname, target)` (gomobile). Both answer `{"listen":"127.0.0.1:<port>","secret":"<hex>","ip":"100.x.y.z"}`.
   A join that fails says why. A used, expired or wrong key fails at once with Headscale's own words ("authkey expired"). A control the device cannot reach ends after 60 s, where tsnet only says "context deadline exceeded"; the helper then asks the control itself once (name, port, certificate, answer; `reachControl` in `mesh/meshclient/reach.go`, 15 s) and names the step that failed, e.g. "no answer from <host> on port 443 within 15 s: a firewall, VPN or proxy on this network may block it". The desktop app shows it as "This computer cannot reach the server's network: …" (`errorText` in `electron/mesh.cjs`).
3. Talk to `http://127.0.0.1:<port>`. Every request carries the secret: the header `X-Taskdesk-Net`, or for the desktop app's page a cookie the proxy sets once the app opens `/?taskdesk-net=<secret>`. Without it the proxy answers 403, with another `Host` 421: another program on the device or a web page in the browser cannot use the person's identity. `http://127.0.0.1` is a secure context, so passkeys, the microphone and notifications work in the desktop app without a certificate.
4. The proxy rewrites `Host`, an `Origin`/`Referer` of its own address and `Location` headers to the server's name, drops any `Tailscale-*` header and the secret, and streams (server-sent events, WebSockets).

What each app still needs (separate pieces of work):

- **Desktop app (done, `electron/mesh.cjs`):** the helper is built into the app on every platform (`scripts/build-desktop.mjs --require-net` for Windows and Linux, `install.sh` on a Mac with Go; signed with the app; on Windows with its own version info, so it shows as "Dreamshift network" by Dreamshift). It is built with the tags of `mesh/cmd/taskdesk-net/build-tags` and opens no socket beyond loopback: no UDP of its own (its traffic to the server always goes through the server's relay, which runs on the server itself), no port mapping, no peer API listener. So Windows' firewall never asks about it; it asked before, and again after every update, since the rule is per path and every version lives in its own `app-<version>` folder (#1165). A build without the tags refuses to start; `TestListensOnLoopbackOnly` (CI "Dreamshift network (Go)") joins a network and fails on any listener beyond loopback. An invite link goes in on the start page (paste; File › Server › Add Server… on every computer, also the welcome tour's first screen, "I already have a server › Dreamshift is already on it", or a link pasted anywhere in the tour), as a `taskdesk://join` link (asks once before it switches the server; on a Mac `TASKDESK_JOIN='taskdesk://join?…' ./scripts/install.sh` opens it after the install), or as `TASKDESK_JOIN` in the app's environment (scripted installs, the CI check). It is the link the server's setup ends with (docs/deploy.md), so no device asks for an SSH login or host name. The app joins once with the key (never saved), keeps the node's state in `<user data>/mesh/<control host>/` (a join comes up in `<control host>.join/`, and only once it worked the old node logs out and the new folder takes the old one's place; a failed join leaves the old node as it was) and saves `{url, mesh: {control, target, port}}` in `server.json`: the proxy's port stays the same per server, so the page's own storage (drafts, this device's settings) survives a restart. On every start it runs the helper, loads `/?taskdesk-net=<secret>` and adds `X-Taskdesk-Net` to its own requests to the proxy (window, dictation, the computer channel of Windows and Linux, `computeragent.cjs`); the helper ends with the app. Back from sleep (`powerMonitor` `resume`) or when the computer's network comes back or changes (`watchNetwork`, `networkKey`), once the network is up, the app asks the server through the proxy twice (and does the same for every background server watcher's helper, `recoverWatchers`); when neither gets through (`probeAnswered`: proxy 502 with `X-Taskdesk-Net-Error` or timeout, not a real server HTTP error), it starts the helper again (`afterWake` in `mesh.cjs`, `recoverMesh` in `main.cjs`). If the internet works (`netReport` verdict `'server'`) and the helper stays on `meshroute` for 20 s (`createStuckTracker`), it restarts the helper too (at most once per 60 s), matching the phone apps' stuck-node rule: the node takes a sleep under 10 minutes for no change and waited on its connections of before the sleep until its control long poll's 120 s watchdog, whose clock stands still while the computer sleeps, so the server stayed out of reach for up to two minutes after every wake; a new helper is through in seconds, and the connections of the window and the computer channel end with the old one and come back at once. On a Mac the local service's computer channel (`server/macagent.ts`) goes through the app's proxy too: the app writes `mesh-live.json` (address and secret, 0600) next to `server.json` while it runs (`meshHeaders` in `server/linkedserver.ts`), on every platform, with the SSH forward, the server's name and the Chrome relay's port for the kit (below, "Your Chrome and the other ways in"). The check: `scripts/mesh-desktop-check.sh` (CI "Desktop app (Linux)": a whole network on the runner, `mesh/internal/desktopcheck`, the packaged app joins, opens the server as the person who joined, refuses a used code, and joins again as a second person: the old node logs out and the server sees the new person).
- **iPhone app (done):** `scripts/mesh-ios.sh` builds `mesh/mobile` with gomobile into `ios/DreamshiftNet.xcframework` (Go of `mesh/go.mod`, downloaded and checked by SHA-256; gomobile and gobind are tool dependencies of `mesh/go.mod`; run before xcodegen in CI, Xcode Cloud and `mobile-install.sh`). The pairing screen and the `taskdesk://` handler take `taskdesk://join?control&target&key&token` (Settings › Environments › Add › Add phone); the key stays in the Keychain only until the first start. `ios/Dreamshift/MeshNet.swift` runs the node (state in Application Support, not backed up): every API call, picture and the live view's WebSocket go to `http://127.0.0.1:<port>` with `X-Taskdesk-Net` (ATS exception for 127.0.0.1); it stops in the background and the next request starts it again (also a notification button's). Push goes through the relay as before. A change of the phone's network (`NWPathMonitor`: Wi-Fi to mobile data, another Wi-Fi, lost and back) is told to the running node (`mobile.NetworkChanged` with the interface that now carries the traffic, as the Tailscale app tells its own): it binds anew and finds its paths again while it keeps its proxy, port and secret, and the list and the open chat load at once (`MeshNet.changed`). A request that got no answer through it waits and goes out again by the rule of "Requests and the connection" (below), which also says when the node starts again (`MeshNet.restart`). `scripts/mesh-netswitch.sh` measures it in network namespaces (CI "Dreamshift network (Go)"): back about 2 s after a 2 s gap when told, 4 to 6 s untold, 5 s plus the gap for a stop and start.
- **Android app (done):** the `.aar` (`scripts/mesh-android.sh`), the pairing screen takes the invite link, `Api` goes to the proxy with the header, the node runs while the app is in front (docs/android.md, "The Dreamshift network"). A change of the default network (`registerDefaultNetworkCallback`) is told to the running node with its interface and gateway, one report at a time in the order the phone gave them (the Go node sees nothing of Android's network by itself and would look again only after 10 minutes); requests wait and go out again by the same rule as the iPhone's ("Requests and the connection", below; `MeshNode.networkChanged`, `MeshNode.restart`, `Api.sendRaw`).

## Your Chrome and the other ways in (desktop app)

Besides its own window, a computer reaches the server in four more ways. Each goes through the running desktop app, on every platform. While the app runs it writes `mesh-live.json` into its own folder (Electron's userData: `~/Library/Application Support/Taskdesk`, `%APPDATA%\Taskdesk`, `~/.config/Taskdesk`; the packaged app's productName and `app.setName('Taskdesk')` give the capital T, and the kit also looks in `~/.config/taskdesk` for a development run, since Linux is case-sensitive): `{url, secret, ssh, name, chromePort, hostKeys, pid}`; `kit/lib/meshlive.mjs` reads it.

**What that file means for security.** The file is 0600: the proxy's secret in it can be read by every program that runs as the same OS user, on macOS, Windows and Linux alike, and by no other user. Such a program can act as the person on the server through the proxy while the app runs. That is the same trust as any VPN app, where every program of the computer has the person's network identity, and the same as the person's ssh keys and the kit's own key files. It does not hold against malware running as the person. The secret changes at each start of the app, and the file is removed when the app quits. The kit trusts the file only while the app that wrote it still runs (`pid`): a file a crashed app left behind names loopback ports that any program may hold by now, so the kit ignores it.

- **Your Chrome (the Dreamshift extension, `browser_mac`).** Chrome cannot resolve `taskdesk.mesh.internal`, and the proxy refuses it without the secret, which Chrome must never get (with it any page or program could act as the person on the whole API). So the app relays exactly the bridge on a loopback port of its own (`electron/chromerelay.cjs`, port saved as `chromePort` in `server.json`): only the exact request targets `GET /chromebridge/v2` (WebSocket) and `POST /chromebridge/v2/pair`, only with Origin `chrome-extension://<id>` (a web page cannot send it), forwarded to the proxy with the secret and the relay's own port in `X-Taskdesk-Chrome-Relay-Port`; everything else 404 (a query, other paths, an absolute target), 503 while the network is down. The bridge token never goes to that port: the server sends a challenge, and the extension answers with `HMAC-SHA256(token, "taskdesk-bridge-v2|<nonce>|127.0.0.1:<port>")` (`bridgeProof` in `server/chromebridge.ts` and in the extension's `shared.js`). A program that took the port while the app was closed sees no token and cannot attach: on its own it cannot reach the server (no secret), and if it passes the challenge on to the real relay, that relay names its own port, which is not the one the proof was made for. Pairing codes made for the relay count only through the same port (`redeemPairCode`). The app names the relay to the server in `X-Taskdesk-Chrome-Relay` on its own `/api/chromebridge` calls (`withRelay`); for a request on the network name the server builds the extension's address `ws://127.0.0.1:<port>/chromebridge/v2` from it (`bridgeUrlFor`), and without it (a browser, an older app) answers Connect, install and download with 409 and a sentence. This needs extension 1.2.0 (a Chrome Web Store release): older extensions refuse the `/v2` address, so they never store it or send a token to the relay. The v1 bridge (the token in the address) is only for a Chrome on the server's own machine (`ws://127.0.0.1`), never over the network. Works while the desktop app runs; a relay port taken at start moves to a free one, and Chrome then needs Connect again.
- **The connector gateway** (`taskdesk use-server`, `export-to --use-server`). The app's proxy reaches only the server's web port, so Dreamshift forwards `/gateway/u/<person>/connectors` and `/gateway/u/<person>/mcp/<name>` to that person's own gateway on loopback (`server/gatewayroute.ts`: only for an allowed Host, only the caller's own, by `people.json`'s `gateway.port`, else 404); the gateway still checks its bearer key. The computer's connectors point at `http://127.0.0.1:<proxy port>/gateway/u/<person>/mcp/<name>`, and `taskdesk headers` adds `X-Taskdesk-Net` from `mesh-live.json` at each connect. The bearer key goes to that loopback address only while the app that owns it runs (`mayCall`): with the app closed, `taskdesk headers` fails instead of handing the key to whatever listens there now. The key alone is worth little on that path anyway: the server's `/gateway/` needs the person's network identity, which only the proxy's secret gives. The gateway listens on loopback only; setting up a person (`scripts/person-gateway.sh`) waits for no network address.
- **ssh for the kit** (`export-to`, `use-server`, memory sync). When the host is the server's name on the network (`td-alice@taskdesk.mesh.internal`) and the person's ssh config does not send that name elsewhere (its own HostName, ProxyJump or ProxyCommand, read with `ssh -G`), ssh goes to the app's loopback SSH forward with `-o HostName=127.0.0.1 -o Port=<forward>` (so the person's User, IdentityFile … of a matching Host block still apply) and the name as `HostKeyAlias` (the forward's port changes per start). The app fetches the server's public host keys over the network (`GET /api/mesh/hostkeys`, `sshHostKeys` in `server/mesh.ts`) and puts them into `mesh-live.json`; the kit pins them for that name in its own `~/.config/taskdesk/mesh-known-hosts` and runs ssh with `StrictHostKeyChecking=yes`, never trust on first use. With an older server that has no host keys to give, the person's own known_hosts and checking decide. Memory sync reads the forward at every run and skips quietly while the app is closed.
- **Send login to server** (the Dreamshift Chrome on a Mac, ⇧B). It posts to the address set in that panel, else to the server the desktop app shows (`linkedServer()`, the proxy on the Dreamshift network, with `meshHeaders()`; `sendTarget` in `server/macbrowser.ts`). `server/linkedserver.ts` reads the app's files only on a Mac on purpose: that is the Mac's local service (the Mac's computer channel); on Windows and Linux the app's own computer agent (`electron/computeragent.cjs`) gets the proxy headers from the app directly.

Not yet over the Dreamshift network: the server browser's live video (WebRTC needs a TURN path through the network; the live view's JPEG pictures work).

## Requests and the connection (every app)

One model for every request of the iPhone and Android apps, and for every change (a send, an action) of the web and
desktop app (`web/connection.ts`, `change` in `web/api.ts`: the same budgets, failure kinds and waits; the browser
cannot tell "refused" from "no answer", so a failed fetch counts as no answer unless the browser knows it is offline,
and a proxy's 502/503/504 without the service's own error text counts as no answer too; it has no node to start). Before it, the
apps failed fast and differently in each place: a send while the node started again after a return to the app or a
network change showed "Cannot reach the server over the Dreamshift network", a new chat whose answer was lost showed
"Not started" and, sent again with a new id, started twice (#984), one failed list load made the app view only, and
each waiting request ran a failed node start again, each up to a minute.

The web and desktop app's live connection (`/ws`) finds a dead path the same way the phones' stream does with its
heartbeats, but faster: after 10 s without any message the window sends `{"type":"ping"}` and the service answers
`{"type":"pong"}` at once (`server/index.ts`); no message within 10 s after it, the window drops the socket, makes
itself view only and connects again (`web/liveprobe.ts`). Coming to the front, the network coming back and a send
that got no answer ask at once, with the same 10 s (a shorter deadline dropped slow but working connections). The
backoff of the next tries starts over only once the service answered on the new connection, so a service that stalls
again and again is not asked every second. A dropped socket also ends the reads still waiting for an answer on the old
path, and a connection that opens again ends those started while it was down (`abortStaleReads` in `web/api.ts`; a
read whose answer is already coming stays); each goes out again once the window is connected, at most twice. Before,
the window waited 50 s of silence (its old rule, kept for a service that does not answer pings).

1. **One readiness state.** The node is stopped, starting, ready or recovering (requests got no answer a moment ago,
   or the phone's network just changed; `MeshNet.state`, `MeshNode.state()`). There is one start at a time, shared by
   every request that waits for it (`MeshNet.ensure`, `MeshNode.ensure`): a start that failed fails its waiters once
   and the next request starts it again. A request waits for the start at most the time it has left. One node runs
   at a time, so a start for one saved server ends another's: while the app is in front only the current server's
   node starts (`MeshNet.mayStart`, `MeshNode.mayStart`). A request of another saved server (a view or loop that still
   holds the server the app was on before) fails with "another server is open in the app" instead; before this rule
   two such requesters ended each other's node every few seconds and neither server ever connected. A join with a new
   server's code (`takeOver`) and a notification's button in the background still start the other server's node.
2. **Every request waits, then tries again by one rule.** `web/connection.cases.json` is the rule (iPhone
   `ConnectionRules` in `ios/Dreamshift/Connection.swift`, Android `api/ConnectionRules.kt`, web `web/connection.ts`; all three run every case). A
   request has a budget (a read 20 s, a send 30 s, longer when its own timeout is longer). A failure is one of:
   `refused` (nothing took the connection, e.g. the node's proxy is gone), `unreachable` (the proxy found no path to
   the server: its 502 says `X-Taskdesk-Net-Error: unreachable`), `noNetwork`, `start` (the node did not start) or
   `noAnswer` (it went out, no answer came: a timeout, a lost connection, a 502 `broken`). Each tells the wait (0,
   0.5, 1, 2, then 3 s; 1.5 s while the network settles; 1 s while the node starts) and whether the node starts again
   (`now` after `refused`, `ifDue` after no answer: at most every 15 s and not while the network settles, unless the
   node is stuck for 20 s). Only `noAnswer` can mean the server already has the request: a read goes out again, a
   send only with an Idempotency-Key the server honours. Everything else never left the phone and goes out again.
3. **Idempotent sends.** Every send carries `Idempotency-Key`. A new chat's key is `new-task:<id>` (the app picks the
   id), a voice recording's `voice:<recording id>`, a reply keeps its key while it has no answer (10 min, so the
   person's "send again" of the same text is the same request), every other send gets a new key. The phone listener
   (`server/idempotency.ts`, in `server/mobile.ts`) keeps the answer of each keyed send per person, method, path and
   key for 15 minutes and answers a repeat with it (`Idempotent-Replay: true`), also when the phone left before the
   answer came; a repeat that comes while the first still runs waits for it, and of several waiting repeats of a first
   that kept nothing only one runs. Only answers that would be the same again are kept (2xx, and 4xx but 408, 409 and
   429; never 5xx or a send whose handler threw), at most 2000 of them and 32 MB. The body's hash is kept too: the
   same key with another body gets 422. After the 15 minutes a repeat runs again: a new chat is still the same chat
   (its id), a voice recording from the outbox is saved a second time (an unused copy). Its answers say `X-Taskdesk-Idempotent: 1`, so an
   app knows it may send a lost send again (an older server: only sends with the app's own key, whose route dedups by
   id anyway: `POST /api/tasks` with the same id and prompt answers the same chat).
4. **Calm errors, only after the budget.** "Dreamshift is not reachable right now. Check your phone's connection.", with the detail in the error log. A list load that waited its whole budget makes the app view
   only; coming back to the app clears that (sends wait for the connection instead of being refused on old state). A
   new chat whose send failed asks the server whether its id exists (`GET /api/tasks/<id>`) before it says "Not
   started"; the text keeps its id, so Open New chat sends the same chat again, never a second one.
5. **Coming back and network changes, one path.** Back in front: a node that kept running is told to look at the
   phone's network again (as after a network change), else the shared start begins; the first request joins it. A
   network change is told to the running node (below), which keeps its port and secret. The background stop waits
   for sends on their way (`began`/`ended`; the iPhone also asks the system for time to finish them) and a start that
   ends in the background stops again. The Dreamshift network needs no connection reset on return (its connections go to
   127.0.0.1), so in-flight requests are not cancelled on every return.
6. **The proxy itself** (`mesh/meshclient`): a dial to the server gives up after 8 s (`DialTimeout`), a 502 names
   whether anything went out (`X-Taskdesk-Net-Error`), and when the system takes the listener away (iOS reclaims an
   app's sockets in the background) it listens again on the same address, so the app's port and secret stay.
7. **The push stream** (`GET /api/stream`, `server/mobilestream.ts`; the iPhone's `LiveStream.swift`): a long
   response of Server-Sent Events through the same path. Nothing on it buffers: the node's proxy flushes at once
   (`FlushInterval: -1`) and has no response timeout (`ResponseHeaderTimeout: 0`, no `WriteTimeout`); the server's
   node (`tailscale serve --http`) is Go's reverse proxy, which flushes `text/event-stream` at once. A heartbeat
   comment every 20 s keeps NAT and proxies from closing it as idle and lets the app see a dead path (2.5 heartbeats
   without a byte, at least 45 s: it connects again). It is not a request of rule 2: it has no budget and backs off by itself
   (1, 2, 5, 10 s); while it is down the polls run as before. The server's side cannot see a phone that vanished: it
   writes to its own node on 127.0.0.1, so the heartbeats succeed until that node gives up the connection. At most 6
   streams per person bound these, and a phone's new stream ends its oldest one (`event: replaced`).

### The outbox

A send that got no answer within its budget (rule 2: the request may or may not have reached the service) stays in
the chat as "Not sent" with Retry and Edit, and goes out again by itself once the connection is back; a refusal of the
service (its own error answer) is not kept, its text goes back into the reply box as before. One rule for every app,
`web/outbox.ts` with the cases of `web/outbox.cases.json` (iPhone `OutboxRules` in `ios/Dreamshift/Outbox.swift`,
Android `OutboxRules.kt`; all three run every case):

- **Kept on this device.** Each such message is kept with its whole request (method, path, body) and its
  Idempotency-Key: the web in local storage (`outbox:v1`, `useOptimisticEvents` in `web/optimistic.ts`; several
  windows each keep their own), the phones in a file of the app. A reload, a closed tab or an app restart brings it
  back as "Not sent" in its chat.
- **Never twice.** Before it goes out again, the task's chat is loaded after the connection came back, and a copy
  settles it: a message of mine (the same `person` in a team task) with the same text, newer than the newest event the
  chat had when it was sent (`after`, the service's clock); each copy settles one message, oldest first. The request
  goes with its own key, so within the service's 15 minutes (rule 3) a send that did arrive is answered from the
  service's memory and not run again; after that the copy in the chat is what keeps it from running twice.
- **Once per connection.** It goes by itself when it is "Not sent", the connection is open, the chat was loaded since
  and no try of it ran on this connection (it failed on it, or an automatic try ran): it waits for the next reconnect,
  so it never loops. A message older than a day (`AUTO_RESEND_MS`) waits for the person's Retry. While it waits the
  chat says "Sends when you are back online" under it.
- **Voice messages** keep their own outbox on the phones (the recording first, then the message), which goes out again
  by the same rule.

What only a real phone shows: Wi-Fi to mobile data and back while a chat starts, a return after minutes in the
background, a send right before leaving the app, airplane mode for 10 s then a send.

## Pages and links

A device on the Dreamshift network reaches only the server, and only through its app's proxy: no
port of the server but Dreamshift's own. So what agents build goes out as **share links** (`server/meshshare.ts`, the
`share_port` tool, Settings › Environments › Advanced): a share publishes one local port of the server to the people
it names, behind the same login as Dreamshift itself, never public.

- **The link** is `taskdesk://netshare/<id>` (the older `taskdesk://share/<id>` still opens; the iPhone share
  extension's `taskdesk://share?id=…` has no id in its path, so the two never meet). Agents give it on cards and open
  it with `ui` open_local_browser; every app opens it in its local browser.
- **Dev servers** (`server/devservers.ts`): on a server with the Dreamshift network the start call shares the server's
  port by itself and answers with the share link (the same link across restarts; it ends when the chat is archived).
  The proxy reaches a shared port on `127.0.0.1` and, when that refuses, on `::1` (servers such as Vite listen only there).
- **The desktop app** opens it at the share's own origin on its proxy, `http://<id>.share.localhost:<port>` (the
  local browser's webview gets the secret for those origins only, `withShareSecret` in `electron/mesh.cjs`). The proxy sends
  such a request to the server's own name with `X-Taskdesk-Share: <id>` (the server's node answers only its own names,
  `tailscale serve` has no wildcard), and the server routes it like the `<id>.share.<name>` Host (`shareIdOf`); a browser opens
  `/s/<id>/` on its own origin (`web/netlinks.ts` `shareUrlHere`).
  A share link's own window (`openShareWindow` in `electron/main.cjs`) stays on the share (`staysInShare` in
  `electron/mesh.cjs`): a new window or a link to another site opens in the default browser.
- **Cookies** (`proxyShare` in `server/meshshare.ts`, the same on web, the desktop app and the phones): a shared app
  gets its own cookies back like in a normal browser, so a login in it stays. Every `Set-Cookie` of the app loses its
  `Domain` (host-only, kept for the share's own origin alone: never Dreamshift's origin or another share), and the
  `Cookie` header goes on without Dreamshift's own cookies (the proxy secret `X-Taskdesk-Net`, a sign-in's `tds_…`) and
  never with the bearer token. The same-origin fallback `/s/<id>/` runs on Dreamshift's origin, whose jar every fallback
  share would share: no cookies either way there.
- **The phone apps** load a chat's files and a share's page from a loopback address of their own node, so the web
  view uses its own network stack (cache, `Range` for video, WebSockets, form posts, downloads) and the app adds only what
  a web view cannot send (`mesh/meshclient/preview.go`, gomobile `PreviewFiles`/`PreviewShare`):
  - **Files**: one listener, `http://127.0.0.1:<port>/local-browser/<token>/…` (also the older `/preview/…`); GET and HEAD
    only; the page's own token in the path is the key, as on the web, and the person's bearer token goes to the server
    so the owner of a task sees the whole folder. Pages run in the server's sandbox (no origin of their own).
  - **A share**: a listener per share on its own port, so the page's root-relative links and redirects work and each
    share has its own origin (storage, cache). Everything goes to `/s/<id>/…` of the server with the bearer token
    (`servePhoneShare`). Another app on the phone can reach a loopback port, so the first request is the app's one-time
    `/__td/open/<token>?to=<path>`, which sets an HttpOnly cookie for that listener; every later request needs it, and one
    that another origin starts (Origin or Referer of another port, `Sec-Fetch-Site` not same-origin/none) is refused,
    because the cookie jar of 127.0.0.1 ignores ports. Cookies a share sets are kept in the listener per share and
    never reach the web view's jar.
  - **Nothing else**: no `/api`, no `/ws`, no path with `.`/`..` segments (also percent-encoded), no other Host than
    the listener's own address (DNS rebinding), loopback only. A share's own paths such as `/api/…` reach the shared
    app, never Dreamshift's API.
  - **Lifetime**: the listeners belong to the process, not to the node: a node that stops (the app in the background)
    and starts again keeps their ports, so an open page stays valid; meanwhile they answer 502 with
    `X-Taskdesk-Net-Error` and the app reloads the page once the node is back. Closing a share ends its listener
    (`PreviewCloseShare`), leaving the server ends all (`PreviewClose`). The system closes a suspended app's listening
    sockets (iOS; the web view then only says "could not connect"): asking again (`PreviewFiles`/`PreviewShare`, which
    the apps do when they come back in front and after such an error, twice at most) checks the listener with a dial
    and starts it again on the same port when that is free (a share keeps its token and cookie), else on a new one.
  - The address a person sees, copies or shares stays the app's own link form (`taskdesk://netshare/<id>`, the
    `/local-browser/…` path), never the 127.0.0.1 one. Tests: `mesh/meshclient/preview_test.go`.
- **Links in cards and chat** follow one rule (`web/netlinks.ts` `routeLink`, cases `web/netlinks.cases.json`, run by
  the web, iOS and Android): a share link opens in the local browser; on the Dreamshift network an old chat's `*.ts.net`
  address (from the time of Tailscale) still counts as the server's: a chat's files (`/local-browser/…`) open in the local browser, another port is shared
  first (`POST /api/mesh/shares`, then the share), and any other page of the server says it opens in the desktop app.
  Open in browser and Share are gone for such pages there.
- **Messengers** (WhatsApp, Telegram, Slack, Discord, email; `messengerLink` in `server/channels.ts`): a share link goes
  out as its deep link (it opens the phone app), a page of the server, its network name (or an old chat's `*.ts.net` page) or localhost is
  left out with "open it in the Dreamshift app", public links stay.

What only a real phone shows: the share page loads and works in the in-app local browser over the Dreamshift network, a form
that posts (Android's loader has no request body), and the deep link from a messenger opening the app.

## Server setup

```bash
sudo ./scripts/server/mesh.sh                       # public name <ip>.sslip.io
sudo TASKDESK_MESH_HOST=mesh.example.com ./scripts/server/mesh.sh
sudo ./scripts/server/mesh.sh --join alice          # first device of a person
```

It also writes `TASKDESK_MESH_CONTROL`, `TASKDESK_MESH_NAME`, the mesh name in `TASKDESK_PUBLIC_HOSTS`, and `TASKDESK_TAILSCALE_BIN=/usr/local/bin/taskdesk-tailscale` (a shim: `whois` asks only the server's node on `/run/taskdesk-mesh/tailscaled.sock`, never a system Tailscale, and fails closed) into `/etc/taskdesk/env`, adds the service to group `headscale` (a drop-in) and opens the ports in ufw.

### A server from before the network

A server set up before the Dreamshift network (it used Tailscale, gone since TAS-298) switches over by itself on its next update: `update-server.sh` runs `scripts/server/mesh-auto.sh` after every run that ended well (the timer's, Update now's and one by hand). It runs `mesh.sh` once, without questions, when:

- the server has no network yet (no `TASKDESK_MESH_CONTROL` in `/etc/taskdesk/env`, the line `mesh.sh` writes last);
- it is not a machine image or a test (`TASKDESK_IMAGE_BUILD=1`, no systemd, or the 1-Click image's first login is still to come, which sets the network up itself);
- it is due: never tried, Update now, a new version at least an hour after the last try, or a day since it (Let's Encrypt allows only a few failed tries per name in an hour).

Before it, it checks that nothing else listens on 443/tcp (a web server or proxy there is never taken over; Dreamshift's own old `tailscale serve --https=443` to the service's socket, whose address stopped working with TAS-298, is turned off first, only when every 443 handler of it is Dreamshift's) and that the server has a public IPv4 address (or a `TASKDESK_MESH_HOST` kept in `/etc/taskdesk/mesh.conf`). `mesh.sh` opens the ports in ufw when ufw is active. A failure never fails the update. The result goes to `/var/lib/taskdesk-update/mesh.json` (`{ok, at, commit, reason, detail}`, root's, readable by the service, no secrets); `TASKDESK_MESH_AUTO=off` in `/etc/taskdesk/env` turns the step and its notice off. `doctor-server.sh` names the last failed try too, for admins who cannot reach the app yet.

Nothing changes for a team server against a one-person one: `mesh.sh` sets up Headscale and the server's node only, and each person's network user (`<id>@taskdesk.invalid`, `owner` without people.json) is made with their first invite link.

The admins (everyone on a one-person server, `admin` in people.json on a team server) see it at the top of the app, on the web, the desktop app, the iPhone and Android alike (`meshSwitch` in `GET /api/me`, `server/meshswitch.ts`; the words in `web/serverinfo.ts` `meshNotice`, cases `web/serverinfo.cases.json`, run by the phones too):

- while the server has no network: "No Dreamshift network on this server", the reason in plain words (port 443 is already used by another program, the server has no public IPv4 address, port 443 is blocked from outside by a firewall in front of the server, or the server could not set up the Dreamshift network), that phones and computers pair again with Settings › Environments › Add, and `sudo /opt/taskdesk-deploy/scripts/server/mesh.sh` as a copy line. Its close hides it until the app starts again.
- once after the switch: "This server now uses the Dreamshift network. Pair your phone and other computers again: Settings › Environments › Add". Its close is kept per person (`POST /api/mesh/switch-seen`), so it is gone on every app.

## Security

- Headscale listens publicly. It serves only the control protocol (Noise, inside TLS), the relay (WireGuard packets it cannot read) and STUN; its admin API is only on its unix socket. The web UI and the API stay behind the mesh node (`serve`), never public.
- A join key is one device, 30 minutes, made only by the person's own click or by root. The key is never logged or put into a chat event.
- Devices see only the server. Another person's device cannot reach yours.
- On the device, the proxy listens on loopback only and requires the per-start secret on every request.
- Whom you trust: this server's Headscale, no outside coordination server. Whoever is root on the server can add nodes; they can already read everything Dreamshift has.

Tests: `server/mesh.test.ts` (invite links, devices, logins), `mesh/meshclient/e2e_test.go` (a real Headscale, a server node, a client: identity, the secret, Host, forged headers, the access rule; CI job "Dreamshift network (Go)").
