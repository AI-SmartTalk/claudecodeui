// The HTTP surface of the mascot conversations, mounted by the app under /api/mascot.
export { default as mascotRoutes } from './mascot.routes.js';

// Called by the server at boot: attaches the mascot's personality to its sessions' turns.
export { initializeMascot } from './mascot.module.js';
