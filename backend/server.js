// backend/server.js
require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const crypto = require('crypto');
const { Server } = require('socket.io');
const axios = require('axios'); // <-- added for Zoom API requests

const app = express();
app.use(cors());
app.use(express.json());

// serve frontend static files
app.use(express.static(path.join(__dirname, '..', 'frontend')));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.FRONTEND_URL || '*' }
});

const PORT = process.env.PORT || 5000;
const ZOOM_API_KEY = process.env.ZOOM_API_KEY || '';
const ZOOM_API_SECRET = process.env.ZOOM_API_SECRET || '';
const ZOOM_OAUTH_TOKEN = process.env.ZOOM_OAUTH_TOKEN || ''; // <-- add this to .env
const ZOOM_USER_ID    = process.env.ZOOM_USER_ID || '';      // <-- add this to .env

/* --------------------------
  Zoom signature generator
---------------------------*/
function generateZoomSignature(meetingNumber, role) {
  const ts = new Date().getTime() - 30000;
  const msg = Buffer.from(ZOOM_API_KEY + meetingNumber + ts + role).toString('base64');
  const hash = crypto.createHmac('sha256', ZOOM_API_SECRET).update(msg).digest('base64');
  const signature = Buffer.from(`${ZOOM_API_KEY}.${meetingNumber}.${ts}.${role}.${hash}`).toString('base64');
  return signature;
}

// POST /signature -> { signature, apiKey, meetingNumber, role }
app.post('/signature', (req, res) => {
  const { meetingNumber, role } = req.body;
  if (!meetingNumber || typeof role === 'undefined') {
    return res.status(400).json({ error: 'meetingNumber and role are required' });
  }
  try {
    const signature = generateZoomSignature(String(meetingNumber), Number(role));
    return res.json({ signature, apiKey: ZOOM_API_KEY, meetingNumber, role });
  } catch (err) {
    console.error('signature error', err);
    return res.status(500).json({ error: 'signature error' });
  }
});

/* --------------------------
  New route: Create Zoom meeting
---------------------------*/
app.post('/api/zoom/create', async (req, res) => {
  const { topic, duration } = req.body;
  if (!topic || !duration) {
    return res.status(400).json({ error: 'topic and duration required' });
  }

  try {
    const url = `https://api.zoom.us/v2/users/${ZOOM_USER_ID}/meetings`;
    const body = {
      topic: topic,
      type: 2, // scheduled meeting
      duration: duration,
      settings: {
        host_video: true,
        participant_video: true,
        join_before_host: false,
        mute_upon_entry: true
      }
    };

    const response = await axios.post(url, body, {
      headers: {
        'Authorization': `Bearer ${ZOOM_OAUTH_TOKEN}`,
        'Content-Type': 'application/json'
      }
    });

    console.log('Zoom API response:', response.data);
    const meetingId = response.data.id;
    // Zoom may return join_url and/or a password field. Use what's provided when possible.
    const join_url = response.data.join_url || `https://zoom.us/j/${meetingId}`;
    const start_url = response.data.start_url || join_url;
    const meetingPassword = response.data.password || response.data.encrypted_password || response.data.psw || '';

    return res.json({ meetingId, start_url, join_url, password: meetingPassword });

  } catch (err) {
    console.error('Zoom create meeting error', err.response?.data || err.message);
    return res.status(500).json({ error: 'failed to create Zoom meeting', details: err.response?.data });
  }
});

/* --------------------------
  Socket.io realtime
---------------------------*/
const roomRequests = {}; // { meetingNumber: [ { socketId, name, time, source } ] }
const meetingSockets = {}; // { meetingNumber: { socketId: { name, role } } }

io.on('connection', (socket) => {
  console.log('Socket connected', socket.id);

  socket.on('joinRoom', ({ meetingNumber, role, name }) => {
    if (!meetingNumber) return;
    socket.join(meetingNumber);
    socket.join(meetingNumber + ':users');
    if (role === 'mentor') socket.join(meetingNumber + ':mentors');

    if (role === 'mentor') {
      const pending = roomRequests[meetingNumber] || [];
      socket.emit('pendingRequests', { pending });
    }

    console.log(`${name || socket.id} joined ${meetingNumber} as ${role}`);
    // store mapping so we can match zoom webhook participant names to socket ids
    if (!meetingSockets[meetingNumber]) meetingSockets[meetingNumber] = {};
    meetingSockets[meetingNumber][socket.id] = { name: name || '', role };
  });

  socket.on('requestLeave', ({ meetingNumber, name }) => {
    if (!meetingNumber) return;
    const reqObj = { socketId: socket.id, name: name || 'Student', time: Date.now(), source: 'socket' };
    if (!roomRequests[meetingNumber]) roomRequests[meetingNumber] = [];
    roomRequests[meetingNumber].push(reqObj);

    io.in(meetingNumber + ':mentors').emit('leaveRequested', { request: reqObj });
    io.in(meetingNumber + ':mentors').emit('pendingRequests', { pending: roomRequests[meetingNumber] });
    socket.emit('requestSent', { message: 'Leave request sent to mentor' });

    console.log(`Leave requested by ${reqObj.name} (${reqObj.socketId}) in ${meetingNumber}`);
  });

  socket.on('approveLeave', ({ meetingNumber, socketId }) => {
    if (!meetingNumber || !socketId) return;

    if (roomRequests[meetingNumber]) {
      roomRequests[meetingNumber] = roomRequests[meetingNumber].filter(r => r.socketId !== socketId);
    }

    io.in(meetingNumber + ':mentors').emit('pendingRequests', { pending: roomRequests[meetingNumber] || [] });
    io.to(socketId).emit('leaveApproved', { message: 'Mentor approved leave' });

    console.log(`Mentor approved leave for ${socketId} in ${meetingNumber}`);
  });

  socket.on('denyLeave', ({ meetingNumber, socketId }) => {
    if (!meetingNumber || !socketId) return;

    if (roomRequests[meetingNumber]) {
      roomRequests[meetingNumber] = roomRequests[meetingNumber].filter(r => r.socketId !== socketId);
    }

    io.in(meetingNumber + ':mentors').emit('pendingRequests', { pending: roomRequests[meetingNumber] || [] });
    io.to(socketId).emit('leaveDenied', { message: 'Mentor denied leave' });
  });

  socket.on('disconnect', () => {
    for (const m in roomRequests) {
      roomRequests[m] = (roomRequests[m] || []).filter(r => r.socketId !== socket.id);
      io.in(m + ':mentors').emit('pendingRequests', { pending: roomRequests[m] || [] });
    }
    // remove from meetingSockets mapping
    for (const m in meetingSockets) {
      if (meetingSockets[m] && meetingSockets[m][socket.id]) {
        delete meetingSockets[m][socket.id];
      }
    }

    console.log('Socket disconnected', socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});

// Zoom webhook endpoint - handle participant left (user left) events
// To enable this: create a Webhook-only app in Zoom Marketplace or enable webhooks for your OAuth app
// and point the event notifications to /webhook/zoom on this server.
app.post('/webhook/zoom', (req, res) => {
  try {
    const event = req.body?.event;
    // event could be 'meeting.participant_left' or similar - check payload
    const meetingNumber = req.body?.payload?.object?.id || req.body?.payload?.object?.uuid;
    // participant info
    const participant = req.body?.payload?.object?.participant || req.body?.payload?.object?.participantIdentity;
    const name = participant?.user_name || participant?.name || participant?.email || 'Unknown';

    if (!meetingNumber) return res.status(200).send('ignored');

    if (!roomRequests[meetingNumber]) roomRequests[meetingNumber] = [];

    // try to match a socket id with the same name
    let matchedSocketId = null;
    const sockets = meetingSockets[meetingNumber] || {};
    for (const sid of Object.keys(sockets)) {
      if (sockets[sid] && sockets[sid].name === name) { matchedSocketId = sid; break; }
    }

    const reqObj = { socketId: matchedSocketId || null, name, time: Date.now(), source: 'zoom' };
    roomRequests[meetingNumber].push(reqObj);
    io.in(meetingNumber + ':mentors').emit('leaveRequested', { request: reqObj });
    io.in(meetingNumber + ':mentors').emit('pendingRequests', { pending: roomRequests[meetingNumber] });

    console.log('Zoom webhook - participant left:', name, 'meeting', meetingNumber);
    return res.status(200).send('ok');
  } catch (err) {
    console.error('Zoom webhook error', err);
    return res.status(500).send('error');
  }
});
