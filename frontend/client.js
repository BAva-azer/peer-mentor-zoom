// frontend/client.js
const socket = io();

// helper to join socket room
function joinSocketRoom(meetingNumber, role, name) {
  socket.emit('joinRoom', { meetingNumber: String(meetingNumber), role, name });
}

// student requests leave
function requestLeave(meetingNumber, name) {
  socket.emit('requestLeave', { meetingNumber: String(meetingNumber), name });
}

// mentor approves leave
function approveLeave(meetingNumber, socketId) {
  socket.emit('approveLeave', { meetingNumber: String(meetingNumber), socketId });
}

// listen events
function onLeaveRequested(cb) {
  socket.on('leaveRequested', (data) => { if (cb) cb(data.request); });
}

function onPendingRequests(cb) {
  socket.on('pendingRequests', (data) => { if (cb) cb(data.pending || []); });
}

function onRequestSent(cb) {
  socket.on('requestSent', (data) => { if (cb) cb; });
}

function onLeaveApproved(cb) {
  socket.on('leaveApproved', (data) => { if (cb) cb(data); });
}

function onLeaveDenied(cb) {
  socket.on('leaveDenied', (data) => { if (cb) cb(data); });
}
