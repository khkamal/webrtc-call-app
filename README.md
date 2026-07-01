# WebRTC 2-Person Video/Audio Call App

A production-ready, minimal-dependency peer-to-peer video calling app.
Two people join the same room ID and get a direct WebRTC audio/video
connection, with a lightweight Node.js + Socket.IO server handling only
the signaling handshake.

```
webrtc-call-app/
├── server/
│   ├── server.js        # Express + Socket.IO signaling server
│   └── package.json
├── public/
│   ├── index.html        # Lobby + call UI
│   ├── style.css         # Styling, animations, responsive layout
│   └── client.js          # getUserMedia, RTCPeerConnection, signaling logic
└── README.md
```

## 1. Setup

Requires Node.js 16+.

```bash
cd webrtc-call-app/server
npm install
node server.js
```

The server starts on **http://localhost:3000** by default (override with
the `PORT` env var) and serves the frontend from `../public` automatically
— there's no separate frontend build step or dev server needed.

## 2. Try it out

1. Open `http://localhost:3000` in two different browser tabs/windows
   (or two devices on the same network, using your machine's LAN IP
   instead of `localhost`).
2. Enter the **same room ID** in both tabs and click **Join Room**.
3. Grant camera/microphone permissions when prompted.
4. Within a second or two, both tabs should show each other's video.

To test on a phone/second device on the same Wi-Fi, use your computer's
LAN IP (e.g. `http://192.168.1.20:3000`) instead of `localhost`. Camera
access over plain HTTP only works for `localhost`/LAN in Chrome's
permissive dev mode — for real remote deployment, put this behind HTTPS
(see Production Notes below).

## 3. Architecture

### Signaling vs. media — two separate paths

- **Signaling** (this server): a small amount of JSON metadata — SDP
  offers/answers and ICE candidates — sent over Socket.IO/WebSocket to
  help two browsers discover each other's network paths and negotiate a
  shared session description.
- **Media** (peer-to-peer): once negotiation finishes, actual audio/video
  packets flow **directly between the two browsers** using WebRTC/SRTP.
  The server never sees or touches the video/audio stream itself — this
  keeps latency low and server bandwidth costs at effectively zero.

### Room lifecycle

1. Client emits `join-room` with a room ID.
2. Server checks the room's current size:
   - **0 users** → client is admitted, told nobody else is present yet,
     and waits for the next joiner.
   - **1 user** → client is admitted; server tells the *new* client who's
     already in the room, and tells the *existing* client that someone new
     connected. The new client creates the `RTCPeerConnection` and sends
     the SDP **offer**; the existing client replies with an **answer**.
     This "newcomer sends the offer" convention avoids race conditions
     ("glare") since only one side is ever the offerer.
   - **2 users (full)** → server emits `room-full` and rejects the join.
3. ICE candidates are exchanged continuously in the background via the
   `ice-candidate` event, relayed by socket ID, until a direct P2P path is
   found (or a TURN relay is used as fallback).
4. On disconnect (tab close, network drop, explicit "Leave"), the server
   removes the socket from its room, deletes the room entirely if empty
   (no memory leaks), and notifies the remaining peer via
   `user-disconnected` so it can tear down its `RTCPeerConnection` and
   clear the remote video tile.

### Signaling events

| Event | Direction | Purpose |
|---|---|---|
| `join-room` | client → server | Request to join a room by ID |
| `joined-room` | server → client | Confirms join; lists other users already present |
| `room-full` | server → client | Room already has 2 participants |
| `user-connected` | server → client | A new peer joined the room |
| `offer` / `answer` | client ↔ server ↔ client | SDP negotiation, relayed by target socket ID |
| `ice-candidate` | client ↔ server ↔ client | ICE candidate relay |
| `leave-room` | client → server | Explicit leave |
| `user-disconnected` | server → client | Peer left or dropped connection |

### NAT traversal: STUN and TURN

- **STUN** (`stun:stun.l.google.com:19302`) is used to discover each
  browser's public-facing IP/port so a direct P2P connection can usually
  be established even behind typical home/office NAT.
- **TURN-ready**: for restrictive networks (symmetric NAT, corporate
  firewalls) where a direct P2P path isn't possible, WebRTC falls back to
  relaying media through a TURN server. This app's `ICE_SERVERS` array in
  `client.js` is already structured to accept TURN credentials — just
  uncomment and fill in your [coturn](https://github.com/coturn/coturn)
  server details:

  ```js
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    {
      urls: 'turn:your-turn-server.example.com:3478',
      username: 'turnUser',
      credential: 'turnPassword',
    },
  ];
  ```

### Resilience features

- **Reconnect handling**: Socket.IO's client auto-reconnects on network
  drops. On `reconnect`, the client automatically re-emits `join-room`
  for the same room ID.
- **ICE restart**: if a peer connection's state goes to `failed`, the
  client attempts an ICE restart (renegotiates without a full teardown)
  before giving up.
- **Late joiners**: if the first user is alone in a room, they simply
  wait — as soon as the second user's `join-room` succeeds, the flow
  above kicks in automatically.
- **Refresh/rejoin**: refreshing the page tears down that socket
  (server cleans up the room), then the lobby screen re-acquires camera
  access and the user can rejoin the same room ID normally.
- **Cleanup**: `RTCPeerConnection`s are explicitly `.close()`d and all
  event handlers nulled out on leave/disconnect; local media tracks are
  `.stop()`ed to release the camera/mic; empty rooms are deleted from the
  server's in-memory map — no lingering references, no memory leaks.

## 4. Production notes

- **HTTPS is required** for `getUserMedia()` on any non-localhost origin.
  Put this behind a reverse proxy (nginx/Caddy) with a TLS certificate,
  or deploy to a platform that provides HTTPS out of the box.
- **TURN server**: for reliable connectivity across all networks, run
  [coturn](https://github.com/coturn/coturn) and add its credentials to
  `ICE_SERVERS` as shown above. Without TURN, some fraction of users
  behind restrictive NATs won't be able to connect peer-to-peer at all.
- **Scaling beyond one server process**: the current room registry is a
  simple in-memory `Map`, which works great for a single Node process.
  If you need multiple server instances behind a load balancer, swap the
  room registry for Redis and use the
  [`socket.io-redis` adapter](https://socket.io/docs/v4/redis-adapter/)
  so `io.to(roomId)` broadcasts work across instances.
- **CORS**: `origin: '*'` in `server.js` is convenient for local dev —
  lock this down to your actual frontend domain before going live.

## 5. Troubleshooting

- **Black remote video / stuck on "Connecting…"**: usually a NAT
  traversal issue — you likely need a TURN server (see above).
- **"Could not access camera/microphone"**: check browser permissions,
  and confirm no other app is holding the camera exclusively.
- **`room-full` immediately**: someone else (or a stale tab) is already
  in that room — try a different room ID or close other tabs using it.
