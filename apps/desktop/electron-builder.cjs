// Builds the installers into release/: `pnpm package` at the repo root. Releases are built by
// .github/workflows/release.yml, see contexts/local-first.md.
//
// Not .js: Windows looks for `electron-builder` in the current folder first, so it would open this file with its own
// script host instead of the packager, build nothing and report success.

// Set by the release workflow when it has a certificate. Without one the app still builds, but it can't update itself:
// macOS refuses to, and on Windows nothing would prove an update came from us.
const signed = Boolean(process.env.CSC_LINK);

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: "app.orca.desktop",
  productName: "Orca",
  extraMetadata: {
    // The data folder is named after productName. Without it an installed Orca would use the development app's,
    // "@orca/desktop".
    name: "orca",
    productName: "Orca",
    // Read by src/updates.ts.
    autoUpdate: signed,
  },
  directories: { output: "release", buildResources: "assets" },
  icon: "assets/icon.png",
  // A certificate that can't be used fails the build instead of quietly making an unsigned one.
  forceCodeSigning: signed,

  files: [
    "dist",
    "drizzle",
    "assets/icon.png",
    "package.json",
    // The web app, served to the window by src/page.ts.
    { from: "../web/dist", to: "web" },
    // Never a key from packages/engine/.env, and nothing of the engine but its build.
    "!**/.env*",
    "!node_modules/@orca/*/{src,test,evals,fixtures}{,/**}",
    // Claude Code itself (300 MB, not ours to redistribute): runs use the copy the user installed and signed in to.
    "!node_modules/@anthropic-ai/claude-agent-sdk-*{,/**}",
    "!**/*.{map,d.ts,d.mts,d.cts}",
  ],

  // No native modules to rebuild: SQLite is Electron's own.
  npmRebuild: false,

  // Where installed apps look for updates. The workflow uploads the files itself (`--publish never` in package.json).
  publish: { provider: "github", owner: "Sagar9980", repo: "orca" },

  mac: {
    category: "public.app-category.developer-tools",
    // Updates install from the zip.
    target: (signed ? ["dmg", "zip"] : ["dmg"]).map((target) => ({ target, arch: ["arm64", "x64"] })),
    // "-" signs for this computer only ("ad hoc"), which Apple silicon needs to run the app at all.
    ...(signed ? { hardenedRuntime: true, notarize: true } : { identity: "-", hardenedRuntime: false }),
    artifactName: "Orca-${version}-${arch}.${ext}",
  },

  // Built on Windows only: the installer's compiler crashes on Apple silicon.
  win: {
    target: { target: "nsis", arch: ["x64"] },
    artifactName: "Orca-${version}-${arch}-setup.${ext}",
  },
  nsis: { oneClick: true, perMachine: false },
};
