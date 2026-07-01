/**
 * WebRTC Signaling Server
 * ------------------------
 * Responsibilities:
 *   - Serve the static frontend (public/)
 *   - Manage rooms (max 2 users per room)
 *   - Relay SDP offers/answers and ICE candidates between peers via Socket.IO
 *
 * This server never touches actual audio/video data — that flows
 * peer-to-peer (P2P) once WebRTC negotiation is complete. The server's
 * only job is signaling: helping two browsers find each other and
 * exchange connection metadata.
 */

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*', // In production, restrict this to your actual frontend origin
  },
});

const PORT = process.env.PORT || 3000;
const MAX_USERS_PER_ROOM = 2;

// In-memory room registry: roomId -> Set<socket.id>
// (For multi-instance/production deployments, back this with Redis instead.)
const rooms = new Map();

app.use(express.static(path.join(__dirname, '..', 'public')));

// Simple health check endpoint (useful for uptime monitors / load balancers)
app.get('/health', (req, res) => {
  res.json({ status: 'ok', rooms: rooms.size, uptime: process.uptime() });
});

io.on('connection', (socket) => {
  console.log(`[connect] ${socket.id}`);

  /**
   * A client wants to join a room.
   */
  socket.on('join-room', (roomId) => {
    if (!roomId || typeof roomId !== 'string' || !roomId.trim()) {
      socket.emit('room-error', 'Please provide a valid room ID.');
      return;
    }
    roomId = roomId.trim();

    // If this socket is already in a room, clean that up first (handles
    // rejoin/refresh edge cases gracefully).
    if (socket.data.roomId) {
      leaveCurrentRoom(socket);
    }

    const room = rooms.get(roomId) || new Set();

    if (room.size >= MAX_USERS_PER_ROOM) {
      socket.emit('room-full', roomId);
      console.log(`[room-full] ${socket.id} rejected from ${roomId}`);
      return;
    }

    const otherUsers = Array.from(room); // users already present

    room.add(socket.id);
    rooms.set(roomId, room);

    socket.join(roomId);
    socket.data.roomId = roomId;

    // Tell the joining client who is already in the room (empty array if first).
    socket.emit('joined-room', { roomId, otherUsers });

    // Tell everyone else in the room that a new peer arrived.
    socket.to(roomId).emit('user-connected', socket.id);

    console.log(`[join-room] ${socket.id} -> ${roomId} (${room.size}/${MAX_USERS_PER_ROOM})`);
  });

  /**
   * --- Signaling relay events ---
   * The server does not inspect or validate SDP/ICE payloads; it just
   * forwards them to the intended recipient by socket id.
   */
  socket.on('offer', ({ to, offer }) => {
    if (!to || !offer) return;
    io.to(to).emit('offer', { from: socket.id, offer });
  });

  socket.on('answer', ({ to, answer }) => {
    if (!to || !answer) return;
    io.to(to).emit('answer', { from: socket.id, answer });
  });

  socket.on('ice-candidate', ({ to, candidate }) => {
    if (!to || !candidate) return;
    io.to(to).emit('ice-candidate', { from: socket.id, candidate });
  });

  /**
   * Explicit leave (user clicked "Leave Call").
   */
  socket.on('leave-room', () => {
    leaveCurrentRoom(socket);
  });

  /**
   * Handles tab close, network drop, refresh, etc.
   */
  socket.on('disconnect', () => {
    console.log(`[disconnect] ${socket.id}`);
    leaveCurrentRoom(socket);
  });

  function leaveCurrentRoom(socket) {
    const roomId = socket.data.roomId;
    if (!roomId) return;

    const room = rooms.get(roomId);
    if (room) {
      room.delete(socket.id);
      if (room.size === 0) {
        rooms.delete(roomId); // prevent memory leaks — no dangling empty rooms
      } else {
        rooms.set(roomId, room);
      }
    }

    socket.to(roomId).emit('user-disconnected', socket.id);
    socket.leave(roomId);
    socket.data.roomId = null;

    console.log(`[leave-room] ${socket.id} <- ${roomId}`);
  }
});

server.listen(PORT, () => {
  console.log(`Signaling server running at http://localhost:${PORT}`);
});
