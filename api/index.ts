// Vercel's function entry point. deploy/vercel/build.mjs (run by the vercel-build script) writes the
// self-contained handler next to this file's project, outside api/ so it is not detected as a second
// function. The relative import is traced and included by Vercel's Node.js builder.
// @ts-ignore generated at build time
import handler from "../deploy/vercel/dist/handler.js";

export default handler;
