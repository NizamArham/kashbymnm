// The first login the seed script creates (db/seed.ts). Kept in its own file so the server can also recognise it:
// a login still using this password is made to choose its own at the next sign-in.
export const DEFAULT_USERNAME = "admin";
export const DEFAULT_PASSWORD = "changeme123";
