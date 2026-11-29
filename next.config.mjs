import { execSync } from 'node:child_process';

/**
 * The commit being built, stored with every analysis (lib/vision/provenance.ts)
 * so a price can be traced to the code that computed it. BUILD_COMMIT wins when
 * the host sets it; otherwise git is asked, and a build without git simply has
 * no commit — never a failed build.
 */
function buildCommit() {
  if (process.env.BUILD_COMMIT) return process.env.BUILD_COMMIT;
  try {
    return execSync('git rev-parse --short=12 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  env: { BUILD_COMMIT: buildCommit() },
  poweredByHeader: false,
  compress: true,
  images: {
    formats: ['image/avif', 'image/webp'],
    remotePatterns: [
      { protocol: 'https', hostname: 'images.unsplash.com' },
      { protocol: 'https', hostname: 'lh3.googleusercontent.com' },
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // `camera=()` and `microphone=()` deny the feature to *everyone*,
          // this origin included — which silently killed the two things the
          // field tools depend on: hands-free voice correction, and any
          // getUserMedia capture. `(self)` still blocks every embedded frame
          // and third party, which is the actual threat, while letting our own
          // pages ask the user. A header that disables your own product is not
          // a security win.
          {
            key: 'Permissions-Policy',
            value: 'camera=(self), microphone=(self), geolocation=(self)',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
