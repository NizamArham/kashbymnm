/// <reference types="vite/client" />

interface ImportMetaEnv {
  // Set when the app is built, to point it at a server on another address (normally unset: see lib/api.ts).
  readonly VITE_API_BASE?: string;
}
