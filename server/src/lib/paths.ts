import path from "path";

// WHERE THE SHOP'S DATA LIVES. By default `server/data` beside the code (how it has always been run). An installed copy sets DATA_DIR in
// its config file to a folder of its own, outside the program folder, so updating the program never touches the data.
// (Relative to this file, which sits two folders below server/ both as source and as compiled code.)
export const DATA_DIR = process.env.DATA_DIR?.trim() ? path.resolve(process.env.DATA_DIR.trim()) : path.join(__dirname, "..", "..", "data");

// The web app (client/dist) as built beside the server: <install>/client/dist, three folders up from here in both layouts.
export const CLIENT_DIST = process.env.CLIENT_DIR?.trim() ? path.resolve(process.env.CLIENT_DIR.trim()) : path.join(__dirname, "..", "..", "..", "client", "dist");
