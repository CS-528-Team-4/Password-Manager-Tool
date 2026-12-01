import { defineConfig } from 'vite';

// IndexedDB belongs to an origin. Keep dev and preview on the same address.
// WebAuthn (biometric unlock) rejects IP-address origins, so the canonical
// local address is http://localhost:5173. The server stays loopback-only.
const localServer = {
  host: 'localhost',
  port: 5173,
  strictPort: true,
};

export default defineConfig({
  server: { ...localServer },
  preview: { ...localServer },
});
