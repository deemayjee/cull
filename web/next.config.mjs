/** @type {import('next').NextConfig} */
const nextConfig = {
  // The game logic lives in ../backend and is imported directly rather than copied,
  // so the pipeline the browser plays against is the same one the tests cover.
  experimental: {
    externalDir: true,
    // Two packages must be required at runtime rather than bundled. better-sqlite3 is a
    // native addon, and a bundled copy cannot find its own .node binary. Anchor maps its
    // NodeWallet to an empty browser stub, and webpack honours that mapping even when it
    // is building for the server — which turns `new Wallet(...)` into a TypeError on a
    // path that only ever runs in Node.
    serverComponentsExternalPackages: ["better-sqlite3", "@coral-xyz/anchor"],
  },

  webpack: (config, { isServer }) => {
    if (isServer) {
      // `serverComponentsExternalPackages` alone is not enough here: the import comes
      // from ../backend, so the package resolves out of backend/node_modules and Next's
      // matcher never sees it. Without this, webpack bundles the addon's loader and it
      // looks for a .node binary relative to a __dirname that no longer exists.
      config.externals = [
        ...(config.externals ?? []),
        {
          "better-sqlite3": "commonjs better-sqlite3",
          "@coral-xyz/anchor": "commonjs @coral-xyz/anchor",
        },
      ];
    }

    // Backend modules use ESM-correct `./games.js` specifiers that resolve to .ts
    // sources. Vite does this mapping natively; webpack has to be told.
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
};

export default nextConfig;
