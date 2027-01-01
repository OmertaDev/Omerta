-- R3-H3-002: Enforce one email_verified=true owner per lowercased email across account_persistent.
-- First clear duplicate email_verified flags if any exist, preferring the email-auth owner then earliest account.
WITH ranked AS (
  SELECT ap.account_id,
         ROW_NUMBER() OVER (
           PARTITION BY lower(ap.email)
           ORDER BY
             CASE WHEN a.auth_provider = 'email' AND lower(a.auth_subject) = lower(ap.email) THEN 0 ELSE 1 END,
             a.created_at ASC NULLS LAST,
             ap.account_id ASC
         ) AS rn
    FROM account_persistent ap
    LEFT JOIN accounts a ON a.id = ap.account_id
   WHERE ap.email IS NOT NULL AND ap.email_verified
)
UPDATE account_persistent ap
   SET email_verified = false
  FROM ranked r
 WHERE ap.account_id = r.account_id
   AND r.rn > 1;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_account_persistent_verified_email
  ON account_persistent (lower(email))
  WHERE email IS NOT NULL AND email_verified;
