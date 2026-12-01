import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  async rewrites() {
    const api = process.env.STUDY_API_ORIGIN || 'http://127.0.0.1:3000'
    return [{ source: '/api/:path*', destination: `${api.replace(/\/$/, '')}/api/:path*` }]
  },
  experimental: { proxyClientMaxBodySize: '14mb' },
}

export default nextConfig
