import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Browser-side protections for the pages themselves (the server sets its own for the data): no guessing file types, no embedding the app
// inside another site, no sending the address to other sites. (A content policy is added where the built app is served, not here: the
// development server needs inline scripts.)
const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

export default defineConfig({
  plugins: [react()],
  server: {
    host:true,
    port: 5173,
    headers: securityHeaders,
  },
  preview: {
    headers: securityHeaders,
  },
});
