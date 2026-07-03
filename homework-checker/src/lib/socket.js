import { io } from 'socket.io-client'

let socket = null

/**
 * Build the base server URL from the API URL env var.
 * e.g. VITE_API_URL = "https://chessmaster-n3af.onrender.com/api"
 *      → server URL = "https://chessmaster-n3af.onrender.com"
 */
function getServerUrl() {
  const apiUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000/api'
  // Strip trailing "/api" (or "/api/") to get the bare origin
  return apiUrl.replace(/\/api\/?$/, '')
}

export const getSocket = () => {
  if (!socket) {
    const token = localStorage.getItem('accessToken')

    socket = io(getServerUrl(), {
      auth: { token },

      /**
       * CRITICAL for Render (and most cloud hosts):
       * Start with HTTP long-polling first — this always works through
       * reverse proxies and load balancers. Socket.io will automatically
       * upgrade to WebSocket once the initial handshake succeeds.
       *
       * Using ['websocket'] only causes a 400 error because Render's
       * proxy doesn't forward the raw WebSocket upgrade before the
       * HTTP session is established.
       */
      transports: ['polling', 'websocket'],

      // Reconnection settings for production reliability
      reconnection: true,
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: 20000,
      autoConnect: false,

      // Required so cookies/credentials work across origins
      withCredentials: true,
    })
  }
  return socket
}

export const connectSocket = () => {
  const s = getSocket()
  if (!s.connected) s.connect()
  return s
}

/**
 * Full reset — call this on logout so the next login gets a fresh socket
 * with a fresh auth token.
 */
export const disconnectSocket = () => {
  if (socket) {
    socket.disconnect()
    socket = null
  }
}

/**
 * Update the auth token on an existing socket (e.g. after token refresh).
 */
export const updateSocketToken = (token) => {
  if (socket) {
    socket.auth = { token }
  }
}
