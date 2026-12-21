import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async rewrites() {
    return {
      beforeFiles: [
        { source: '/', destination: '/_web/index.html' },
        { source: '/calendar', destination: '/_web/calendar.html' },
        { source: '/finance', destination: '/_web/finance.html' },
        { source: '/goals', destination: '/_web/goals.html' },
        { source: '/login', destination: '/_web/login.html' },
        { source: '/settings', destination: '/_web/settings/index.html' },
        { source: '/settings/sms', destination: '/_web/settings/sms.html' },
        { source: '/settings/import', destination: '/_web/settings/import.html' },
        { source: '/settings/email', destination: '/_web/settings/email.html' },
        { source: '/settings/gmail', destination: '/_web/settings/gmail.html' },
        { source: '/settings/whatsapp', destination: '/_web/settings/whatsapp.html' },
        { source: '/settings/security', destination: '/_web/settings/security.html' },
        { source: '/settings/notifications', destination: '/_web/settings/notifications.html' },
        { source: '/wallet', destination: '/_web/wallet.html' },
        { source: '/invest', destination: '/_web/invest.html' },
        { source: '/buy', destination: '/_web/buy.html' },
        { source: '/settings/link', destination: '/_web/settings/link.html' },
        { source: '/settings/data', destination: '/_web/settings/data.html' },
        { source: '/reset-pin', destination: '/_web/reset-pin.html' },
      ],
      afterFiles: [],
      fallback: [
        { source: '/:path*', destination: '/_web/index.html' },
      ],
    };
  },
  async headers() {
    return [
      {
        source: '/sw.js',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate',
          },
          {
            key: 'Content-Type',
            value: 'application/javascript; charset=utf-8',
          },
        ],
      },
      {
        source: '/_web/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate',
          },
        ],
      },
    ];
  },
};

export default nextConfig;

