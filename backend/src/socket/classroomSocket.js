const { Server }  = require('socket.io');
const jwt         = require('jsonwebtoken');
const Classroom   = require('../models/Classroom');
const User        = require('../models/User');

/**
 * Parse allowed origins from env var.
 * CLIENT_URL can be a comma-separated list for multiple frontend URLs.
 * e.g. "https://app.vercel.app,https://custom-domain.com"
 */
function getAllowedOrigins() {
  const raw = process.env.CLIENT_URL || 'http://localhost:5173';
  return raw.split(',').map((u) => u.trim()).filter(Boolean);
}

const initSocket = (httpServer) => {
  const allowedOrigins = getAllowedOrigins();
  console.log('🔌 Socket.io allowed origins:', allowedOrigins);

  const io = new Server(httpServer, {
    // ── CORS — must match the Express CORS config exactly ──────────────
    cors: {
      origin: (origin, callback) => {
        // Allow requests with no origin (mobile apps, curl, Postman)
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        console.warn(`Socket.io CORS blocked: ${origin}`);
        callback(new Error(`Origin ${origin} not allowed`));
      },
      credentials: true,
      methods: ['GET', 'POST'],
    },

    // ── Transport settings ──────────────────────────────────────────────
    // Allow both polling AND websocket.
    // Clients start with polling (works through every proxy/CDN),
    // then automatically upgrade to websocket.
    transports: ['polling', 'websocket'],

    // Required for Render's reverse proxy — sets the path explicitly
    path: '/socket.io',

    // Ping settings to keep connections alive through Render's idle timeout
    pingTimeout:  60000,   // 60s before considering the connection dead
    pingInterval: 25000,   // send a ping every 25s

    // Allow upgrades from polling → websocket
    allowUpgrades: true,

    // Larger buffer for the chess board state payloads
    maxHttpBufferSize: 1e6,  // 1 MB
  });

  /* ── Auth middleware ── */
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token
        || socket.handshake.headers?.authorization?.replace('Bearer ', '');
      if (!token) return next(new Error('Authentication required'));

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const user = await User.findById(decoded.id).select('-password -refreshToken');
      if (!user) return next(new Error('User not found'));
      if (user.status === 'inactive') return next(new Error('Account deactivated'));

      socket.user = user;
      next();
    } catch (err) {
      console.error('Socket auth error:', err.message);
      next(new Error('Invalid or expired token'));
    }
  });

  /* ── Connection ── */
  io.on('connection', (socket) => {
    const { user } = socket;
    console.log(`🔌 Socket connected: ${user.username} (${user.role}) [${socket.id}]`);

    /* ── JOIN ROOM ── */
    socket.on('room:join', async ({ classroomId }) => {
      try {
        const classroom = await Classroom.findById(classroomId)
          .populate('host', 'username firstName lastName')
          .populate('invitedStudents', '_id username firstName lastName')
          .populate('activeParticipants.userId', 'username firstName lastName');

        if (!classroom) return socket.emit('error', { message: 'Classroom not found' });

        const isHost  = classroom.host._id.toString() === user._id.toString();
        const invited = classroom.invitedStudents.some(
          (s) => s._id.toString() === user._id.toString()
        );
        if (!isHost && !invited)
          return socket.emit('error', { message: 'Not authorized to join this room' });

        socket.join(classroomId);
        socket.currentRoom = classroomId;

        // Upsert participant record
        const existing = classroom.activeParticipants.find(
          (p) => p.userId?._id?.toString() === user._id.toString()
        );
        if (!existing) {
          classroom.activeParticipants.push({
            userId:          user._id,
            socketId:        socket.id,
            canControlBoard: isHost,
          });
        } else {
          existing.socketId = socket.id;
        }
        await classroom.save();

        socket.emit('room:state', {
          classroom: {
            _id:             classroom._id,
            title:           classroom.title,
            code:            classroom.code,
            status:          classroom.status,
            boardFen:        classroom.boardFen,
            moveHistory:     classroom.moveHistory.slice(-50),
            host:            classroom.host,
            invitedStudents: classroom.invitedStudents,
          },
          participants:  classroom.activeParticipants,
          myPermissions: {
            canControlBoard: isHost || (existing?.canControlBoard ?? false),
          },
        });

        io.to(classroomId).emit('participants:update', {
          participants: classroom.activeParticipants,
        });

        console.log(`➡️  ${user.username} joined room ${classroom.code}`);
      } catch (err) {
        console.error('room:join error', err);
        socket.emit('error', { message: 'Failed to join room' });
      }
    });

    /* ── BOARD DRAG TRACKING ── */
    socket.on('board:dragUpdate', ({ classroomId, from, square }) => {
      socket.to(classroomId).emit('board:dragUpdate', { from, square, movedBy: user._id });
    });

    socket.on('board:select', ({ classroomId, square }) => {
      socket.to(classroomId).emit('board:select', { square, movedBy: user._id });
    });

    socket.on('board:dragCancel', ({ classroomId }) => {
      socket.to(classroomId).emit('board:dragCancel');
    });

    /* ── BOARD MOVE ── */
    socket.on('board:move', async ({ classroomId, from, to, san, fen }) => {
      try {
        const classroom = await Classroom.findById(classroomId);
        if (!classroom) return;

        const isHost      = classroom.host.toString() === user._id.toString();
        const participant = classroom.activeParticipants.find(
          (p) => p.userId?.toString() === user._id.toString()
        );
        if (!isHost && !participant?.canControlBoard)
          return socket.emit('error', { message: 'You do not have board control' });

        classroom.boardFen = fen;
        classroom.moveHistory.push({ from, to, san, fen, movedBy: user._id });
        await classroom.save();

        io.to(classroomId).emit('board:move', { from, to, san, fen, movedBy: user._id });
      } catch {
        socket.emit('error', { message: 'Move failed' });
      }
    });

    /* ── BOARD RESET ── */
    socket.on('board:reset', async ({ classroomId }) => {
      try {
        const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        await Classroom.findByIdAndUpdate(classroomId, {
          boardFen: startFen, $set: { moveHistory: [] },
        });
        io.to(classroomId).emit('board:reset', { fen: startFen });
      } catch {
        socket.emit('error', { message: 'Reset failed' });
      }
    });

    /* ── SET FEN ── */
    socket.on('board:setFen', async ({ classroomId, fen }) => {
      try {
        await Classroom.findByIdAndUpdate(classroomId, { boardFen: fen });
        io.to(classroomId).emit('board:fen', { fen });
      } catch {
        socket.emit('error', { message: 'Failed to set FEN' });
      }
    });

    /* ── PERMISSIONS ── */
    socket.on('permission:board', async ({ classroomId, targetUserId, grant }) => {
      try {
        const classroom = await Classroom.findById(classroomId);
        if (!classroom || classroom.host.toString() !== user._id.toString()) return;
        const p = classroom.activeParticipants.find(
          (p) => p.userId?.toString() === targetUserId
        );
        if (p) { p.canControlBoard = grant; await classroom.save(); }
        io.to(classroomId).emit('permission:update', { userId: targetUserId, canControlBoard: grant });
      } catch {
        socket.emit('error', { message: 'Permission update failed' });
      }
    });

    socket.on('permission:mute', async ({ classroomId, targetUserId, mute }) => {
      try {
        const classroom = await Classroom.findById(classroomId);
        if (!classroom || classroom.host.toString() !== user._id.toString()) return;
        const p = classroom.activeParticipants.find(
          (p) => p.userId?.toString() === targetUserId
        );
        if (p) { p.isMuted = mute; await classroom.save(); }
        io.to(classroomId).emit('permission:update', { userId: targetUserId, isMuted: mute });
        if (mute && p?.socketId) {
          io.to(p.socketId).emit('voice:force-mute', { muted: true });
        }
      } catch {
        socket.emit('error', { message: 'Mute update failed' });
      }
    });

    /* ── WebRTC Voice Signaling ── */
    socket.on('voice:ready',         ({ classroomId }) => {
      socket.to(classroomId).emit('voice:ready', {
        userId: user._id.toString(), socketId: socket.id,
        name: user.firstName ? `${user.firstName} ${user.lastName || ''}`.trim() : user.username,
      });
    });
    socket.on('voice:offer',         ({ targetSocketId, offer })     => io.to(targetSocketId).emit('voice:offer',         { offer, fromUserId: user._id.toString(), fromSocketId: socket.id }));
    socket.on('voice:answer',        ({ targetSocketId, answer })    => io.to(targetSocketId).emit('voice:answer',        { answer, fromUserId: user._id.toString(), fromSocketId: socket.id }));
    socket.on('voice:ice-candidate', ({ targetSocketId, candidate }) => io.to(targetSocketId).emit('voice:ice-candidate', { candidate, fromUserId: user._id.toString(), fromSocketId: socket.id }));
    socket.on('voice:leave',         ({ classroomId }) => {
      socket.to(classroomId).emit('voice:leave', { userId: user._id.toString(), socketId: socket.id });
    });

    /* ── SESSION CONTROL ── */
    socket.on('session:start', async ({ classroomId }) => {
      try {
        await Classroom.findByIdAndUpdate(classroomId, { status: 'live', startedAt: new Date() });
        io.to(classroomId).emit('session:started', { startedAt: new Date() });
      } catch {
        socket.emit('error', { message: 'Could not start session' });
      }
    });

    socket.on('session:end', async ({ classroomId }) => {
      try {
        await Classroom.findByIdAndUpdate(classroomId, {
          status: 'ended', endedAt: new Date(), $set: { activeParticipants: [] },
        });
        io.to(classroomId).emit('session:ended');
      } catch {
        socket.emit('error', { message: 'Could not end session' });
      }
    });

    /* ── CHAT ── */
    socket.on('chat:send', ({ classroomId, message }) => {
      if (!message?.trim()) return;
      io.to(classroomId).emit('chat:message', {
        userId:    user._id,
        username:  user.username,
        name:      user.firstName ? `${user.firstName} ${user.lastName || ''}` : user.username,
        role:      user.role,
        message:   message.trim().slice(0, 500),
        timestamp: new Date().toISOString(),
      });
    });

    /* ── DISCONNECT ── */
    socket.on('disconnect', async (reason) => {
      console.log(`🔌 Disconnected: ${user.username} — reason: ${reason}`);
      if (!socket.currentRoom) return;
      try {
        await Classroom.findByIdAndUpdate(socket.currentRoom, {
          $pull: { activeParticipants: { socketId: socket.id } },
        });
        const updated = await Classroom.findById(socket.currentRoom);
        if (updated) {
          io.to(socket.currentRoom).emit('participants:update', {
            participants: updated.activeParticipants,
          });
        }
      } catch {}
    });
  });

  return io;
};

module.exports = initSocket;
