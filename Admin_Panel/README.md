# SnapVerify Admin Panel

React + TypeScript + Vite admin console for platform administrators.

## Setup

```bash
npm install
cp .env.example .env
```

Set `VITE_API_URL` to the backend base URL:

- local: `http://localhost:3000`
- staging: `https://snapverify-backend-staging.onrender.com`
- production: `https://snapverify.onrender.com`

The app fails fast at build/startup when `VITE_API_URL` is missing or when a non-localhost URL does not use HTTPS. Vite exposes `VITE_` variables to the browser, so never put secrets in this file.

## Commands

```bash
npm run dev
npm run build
npm run lint
npm run preview
```

## Deployment

Deploy to Vercel with `VITE_API_URL` configured in the project environment. `vercel.json` provides SPA rewrites plus production headers: CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, a strict referrer policy, and disabled camera/microphone/geolocation/payment permissions. `index.html` also carries a compatible CSP meta policy for other static hosts.

## Security notes

Admin access and refresh tokens are currently stored in `localStorage` because the backend admin auth flow returns tokens in the response body. This exposes them to any XSS that executes in the admin origin. Keep the strict CSP, avoid third-party scripts, and restrict admin access to trusted operators. Migrating admin auth to backend-set HttpOnly, Secure, SameSite cookies is required before treating the admin session as XSS-resistant.
