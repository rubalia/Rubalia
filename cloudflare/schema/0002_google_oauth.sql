
-- RUBALIA NETWORK
-- Migration: Direct Google OAuth account linking
-- Safe additive migration: preserves existing users and passwords.

ALTER TABLE users
ADD COLUMN google_sub TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
ON users (google_sub)
WHERE google_sub IS NOT NULL;
