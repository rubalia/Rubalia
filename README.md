RUBALIA NETWORK

A complete web application platform powered by Cloudflare Workers and Cloudflare D1.

Project Architecture

- Frontend: GitHub Pages
- Backend: Cloudflare Workers
- Database: Cloudflare D1 (SQLite)
- Repository: "rubalia/Rubalia"
- Production Branch: "main"

Cloudflare Configuration

- Worker Name: "rubalia-network-api"
- Worker Entry Point: "cloudflare/worker.js"
- Worker Configuration: "wrangler.toml"
- D1 Database: "rubalia_network"
- D1 Binding: "DB"

Backend Structure

cloudflare/
├── worker.js
└── schema/
    └── 0001_auth.sql

wrangler.toml

Authentication

The initial authentication system includes:

- Super Admin bootstrap
- Secure password hashing using PBKDF2
- JWT authentication
- User sessions
- Login and logout
- Current user verification
- Password reset token storage

Security

- Secrets are stored in Cloudflare Worker Secrets.
- Passwords are never stored in plaintext.
- Super Admin creation is restricted to a protected setup endpoint.
- Database access is handled through the Cloudflare D1 binding.

Deployment

Production deployment is connected to GitHub.

- Repository: "rubalia/Rubalia"
- Branch: "main"
- Deploy command: "npx wrangler deploy"

A commit to the production branch triggers the configured Cloudflare build workflow.

API Health Check

GET /api/health

Development Rules

1. Preserve existing frontend design and functionality.
2. Keep backend operations on Cloudflare Workers.
3. Use Cloudflare D1 as the application database.
4. Maintain API compatibility during migration.
5. Complete and verify one module before starting the next.
6. Never commit passwords, API keys, or private secrets.

Migration Roadmap

1. Super Admin
2. Users
3. Moderator
4. Products
5. Packages
6. Orders
7. Payments
8. Wallet and Transactions
9. Other application modules

---

RUBALIA NETWORK — Cloudflare Migration Project

Cloudflare Workers deployment enabled.
