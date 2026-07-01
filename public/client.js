/**
 * WebRTC 2-Person Call Client
 * ----------------------------
 * Flow:
 *   1. User enters a room ID and clicks "Join".
 *   2. We grab local camera/mic via getUserMedia().
 *   3. We connect to the signaling server (Socket.IO) and emit 'join-room'.
 *   4. Server tells us who else is already in the room ('joined-room').
 *      - If someone is already there, WE create the RTCPeerConnection and
 *        send them an SDP offer.
 *      - If we're first, we just wait for 'offer' to come in from the
 *        next joiner.
 *   5. SDP offer/answer and ICE candidates are relayed through the server
 *      and applied to RTCPeerConnection. Once negotiation completes,
 *      audio/video flows directly peer-to-peer.
 */

(() => {
  'use strict';

  // ---------- Configuration ----------
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    // TURN-ready: add your coturn server here for production use, e.g.:
    // {
    //   urls: 'turn:your-turn-server.example.com:3478',
    //   username: 'turnUser',
    //   credential: 'turnPassword',
    // },
  ];

  // ---------- DOM references ----------
  const lobbyScreen = document.getElementById('lobby-screen');
  const callScreen = document.getElementById('call-screen');
  const joinForm = document.getElementById('join-form');
  const roomInput = document.getElementById('room-input');
  const joinBtn = document.getElementById('join-btn');
  const joinBtnText = document.getElementById('join-btn-text');
  const joinSpinner = document.getElementById('join-spinner');
  const lobbyError = document.getElementById('lobby-error');
  const lobbyPreview = document.getElementById('lobby-preview');

  const roomNameLabel = document.getElementById('room-name-label');
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const localVideo = document.getElementById('local-video');
  const remoteVideo = document.getElementById('remote-video');
  const remotePlaceholder = document.getElementById('remote-placeholder');
  const localMutedBadge = document.getElementById('local-muted-badge');

  const toggleMicBtn = document.getElementById('toggle-mic-btn');
  const micIcon = document.getElementById('mic-icon');
  const toggleCamBtn = document.getElementById('toggle-cam-btn');
  const camIcon = document.getElementById('cam-icon');
  const leaveBtn = document.getElementById('leave-btn');

  // ---------- State ----------
  let socket = null;
  let localStream = null;
  let currentRoomId = null;
  let micEnabled = true;
  let camEnabled = true;

  /** Map<remoteSocketId, RTCPeerConnection> */
  const peerConnections = new Map();
  /** Map<remoteSocketId, RTCIceCandidateInit[]> — candidates queued until remote description is set */
  const pendingCandidates = new Map();
  /** Track the single remote peer id for this 2-person app (undefined if none yet) */
  let remotePeerId = null;

  // ============================================================
  // Lobby: get camera preview as soon as the page loads (best UX)
  // ============================================================
  async function initPreview() {
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: true,
      });
      lobbyPreview.srcObject = localStream;
      localVideo.srcObject = localStream;
    } catch (err) {
      showLobbyError(
        'Could not access camera/microphone. Please grant permission and reload.'
      );
      console.error('getUserMedia error:', err);
    }
  }

  function showLobbyError(msg) {
    lobbyError.textContent = msg;
    lobbyError.classList.remove('hidden');
  }

  function clearLobbyError() {
    lobbyError.classList.add('hidden');
    lobbyError.textContent = '';
  }

  // ============================================================
  // Join flow
  // ============================================================
  joinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearLobbyError();

    const roomId = roomInput.value.trim();
    if (!roomId) return;

    setJoinLoading(true);

    // Ensure we have local media before proceeding.
    if (!localStream) {
      try {
        localStream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: true,
        });
        localVideo.srcObject = localStream;
      } catch (err) {
        setJoinLoading(false);
        showLobbyError('Camera/microphone access is required to join a call.');
        return;
      }
    }

    connectSignaling(roomId);
  });

  function setJoinLoading(isLoading) {
    joinBtn.disabled = isLoading;
    joinBtnText.textContent = isLoading ? 'Joining…' : 'Join Room';
    joinSpinner.classList.toggle('hidden', !isLoading);
  }

  // ============================================================
  // Socket.IO signaling
  // ============================================================
  function connectSignaling(roomId) {
    currentRoomId = roomId;
    socket = io("https://webrtc-call-app-voag.onrender.com", {
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 5000,
});
    socket.on('connect', () => {
      console.log('[socket] connected', socket.id);
      socket.emit('join-room', currentRoomId);
    });

    socket.on('joined-room', ({ roomId, otherUsers }) => {
      setJoinLoading(false);
      enterCallScreen(roomId);

      if (otherUsers.length === 0) {
        setStatus('connecting', 'Waiting for someone to join…');
      } else {
        // Someone is already here — we initiate the offer.
        setStatus('connecting', 'Connecting…');
        otherUsers.forEach((peerId) => {
          remotePeerId = peerId;
          callPeer(peerId);
        });
      }
    });

    socket.on('room-full', () => {
      setJoinLoading(false);
      showLobbyError('This room already has 2 participants. Try another room ID.');
      socket.disconnect();
    });

    socket.on('room-error', (msg) => {
      setJoinLoading(false);
      showLobbyError(msg || 'Unable to join room.');
    });

    socket.on('user-connected', (peerId) => {
      console.log('[signal] user-connected', peerId);
      remotePeerId = peerId;
      setStatus('connecting', 'Peer joined — negotiating…');
      // We do NOT create an offer here; the newly-joined peer initiates
      // the offer (see 'joined-room' handler above) to avoid glare.
    });

    socket.on('offer', async ({ from, offer }) => {
      console.log('[signal] offer from', from);
      remotePeerId = from;
      const pc = getOrCreatePeerConnection(from);
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      await flushPendingCandidates(from);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('answer', { to: from, answer });
    });

    socket.on('answer', async ({ from, answer }) => {
      console.log('[signal] answer from', from);
      const pc = peerConnections.get(from);
      if (!pc) return;
      await pc.setRemoteDescription(new RTCSessionDescription(answer));
      await flushPendingCandidates(from);
    });

    socket.on('ice-candidate', async ({ from, candidate }) => {
      const pc = peerConnections.get(from);
      if (pc && pc.remoteDescription && pc.remoteDescription.type) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
          console.error('addIceCandidate error:', err);
        }
      } else {
        // Remote description not set yet — queue it.
        if (!pendingCandidates.has(from)) pendingCandidates.set(from, []);
        pendingCandidates.get(from).push(candidate);
      }
    });

    socket.on('user-disconnected', (peerId) => {
      console.log('[signal] user-disconnected', peerId);
      teardownPeer(peerId);
      remoteVideo.srcObject = null;
      remotePlaceholder.classList.remove('hidden');
      setStatus('disconnected', 'Peer disconnected');
    });

    socket.io.on('reconnect_attempt', () => {
      setStatus('connecting', 'Reconnecting…');
    });

    socket.io.on('reconnect', () => {
      console.log('[socket] reconnected, rejoining room');
      // Rejoin the same room — server treats this as a fresh join since
      // the socket has a new id after reconnecting.
      if (currentRoomId) {
        socket.emit('join-room', currentRoomId);
      }
    });

    socket.on('disconnect', (reason) => {
      console.log('[socket] disconnected:', reason);
      setStatus('disconnected', 'Connection lost — retrying…');
    });

    socket.on('connect_error', (err) => {
      console.error('[socket] connect_error', err.message);
      setJoinLoading(false);
      showLobbyError('Could not reach the signaling server. Is it running?');
    });
  }

  // ============================================================
  // RTCPeerConnection management
  // ============================================================
  function getOrCreatePeerConnection(peerId) {
    if (peerConnections.has(peerId)) return peerConnections.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    // Attach local tracks so they get sent to the remote peer.
    localStream.getTracks().forEach((track) => {
      pc.addTrack(track, localStream);
    });

    // Remote tracks arrive here.
    pc.ontrack = (event) => {
      remotePlaceholder.classList.add('hidden');
      if (remoteVideo.srcObject !== event.streams[0]) {
        remoteVideo.srcObject = event.streams[0];
      }
    };

    // Send our ICE candidates to the peer as they're discovered.
    pc.onicecandidate = (event) => {
      if (event.candidate && socket) {
        socket.emit('ice-candidate', { to: peerId, candidate: event.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      console.log(`[pc:${peerId}] state:`, pc.connectionState);
      switch (pc.connectionState) {
        case 'connected':
          setStatus('connected', 'Connected');
          break;
        case 'disconnected':
          setStatus('connecting', 'Reconnecting to peer…');
          break;
        case 'failed':
          setStatus('disconnected', 'Connection failed');
          // Attempt an ICE restart rather than dropping the call entirely.
          restartIce(peerId);
          break;
        case 'closed':
          setStatus('disconnected', 'Call ended');
          break;
      }
    };

    peerConnections.set(peerId, pc);
    return pc;
  }

  async function callPeer(peerId) {
    const pc = getOrCreatePeerConnection(peerId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit('offer', { to: peerId, offer });
  }

  async function flushPendingCandidates(peerId) {
    const queued = pendingCandidates.get(peerId);
    if (!queued || queued.length === 0) return;
    const pc = peerConnections.get(peerId);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.error('Error flushing ICE candidate:', err);
      }
    }
    pendingCandidates.delete(peerId);
  }

  async function restartIce(peerId) {
    const pc = peerConnections.get(peerId);
    if (!pc || !socket) return;
    try {
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);
      socket.emit('offer', { to: peerId, offer });
    } catch (err) {
      console.error('ICE restart failed:', err);
    }
  }

  function teardownPeer(peerId) {
    const pc = peerConnections.get(peerId);
    if (pc) {
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.close();
      peerConnections.delete(peerId);
    }
    pendingCandidates.delete(peerId);
    if (remotePeerId === peerId) remotePeerId = null;
  }

  // ============================================================
  // UI: screen transitions + status indicator
  // ============================================================
  function enterCallScreen(roomId) {
    lobbyScreen.classList.remove('active');
    callScreen.classList.add('active');
    roomNameLabel.textContent = `Room: ${roomId}`;
  }

  function enterLobbyScreen() {
    callScreen.classList.remove('active');
    lobbyScreen.classList.add('active');
    remotePlaceholder.classList.remove('hidden');
  }

  function setStatus(state, text) {
    statusDot.className = `status-dot ${state}`;
    statusText.textContent = text;
  }

  // ============================================================
  // Controls: mute, camera toggle, leave
  // ============================================================
  toggleMicBtn.addEventListener('click', () => {
    if (!localStream) return;
    micEnabled = !micEnabled;
    localStream.getAudioTracks().forEach((track) => (track.enabled = micEnabled));
    micIcon.textContent = micEnabled ? '🎤' : '🔇';
    toggleMicBtn.classList.toggle('active-off', !micEnabled);
    localMutedBadge.classList.toggle('hidden', micEnabled);
  });

  toggleCamBtn.addEventListener('click', () => {
    if (!localStream) return;
    camEnabled = !camEnabled;
    localStream.getVideoTracks().forEach((track) => (track.enabled = camEnabled));
    camIcon.textContent = camEnabled ? '📷' : '🚫';
    toggleCamBtn.classList.toggle('active-off', !camEnabled);
  });

  leaveBtn.addEventListener('click', () => {
    leaveCall();
  });

  function leaveCall() {
    if (socket) {
      socket.emit('leave-room');
      socket.disconnect();
      socket = null;
    }

    // Close and clean up all peer connections.
    for (const peerId of Array.from(peerConnections.keys())) {
      teardownPeer(peerId);
    }

    // Stop local media tracks entirely (releases camera/mic hardware).
    if (localStream) {
      localStream.getTracks().forEach((track) => track.stop());
      localStream = null;
    }

    remoteVideo.srcObject = null;
    localVideo.srcObject = null;
    lobbyPreview.srcObject = null;
    currentRoomId = null;
    remotePeerId = null;

    // Reset control button visuals.
    micEnabled = true;
    camEnabled = true;
    micIcon.textContent = '🎤';
    camIcon.textContent = '📷';
    toggleMicBtn.classList.remove('active-off');
    toggleCamBtn.classList.remove('active-off');
    localMutedBadge.classList.add('hidden');

    enterLobbyScreen();
    setJoinLoading(false);
    roomInput.value = '';

    // Re-acquire a fresh preview stream for the lobby.
    initPreview();
  }

  // Clean up properly if the user closes/refreshes the tab mid-call.
  window.addEventListener('beforeunload', () => {
    if (socket) {
      socket.emit('leave-room');
    }
    if (localStream) {
      localStream.getTracks().forEach((track) => track.stop());
    }
  });

  // ============================================================
  // Boot
  // ============================================================
  initPreview();
})();
