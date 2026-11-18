-- Ledger integrity check, run by restore-drill.sh against the restored database (and by hand any time).
-- Returns ZERO rows when the books are sound; every row is a problem:
--   unbalanced_entry  a journal entry whose postings do not sum to zero in some currency
--   balance_mismatch  an account whose account_balances projection differs from the sum of its postings
-- Read-only. Run as the database owner (or any role that can read the ledger tables).
SELECT 'unbalanced_entry' AS problem,
       p.entry_id::text   AS ref,
       a.currency         AS detail,
       sum(p.amount)::text AS amount
FROM postings p
JOIN ledger_accounts a ON a.key = p.account_key
GROUP BY p.entry_id, a.currency
HAVING sum(p.amount) <> 0

UNION ALL

SELECT 'balance_mismatch' AS problem,
       COALESCE(s.account_key, b.account_key) AS ref,
       'projection=' || COALESCE(b.sum, 0)::text AS detail,
       COALESCE(s.total, 0)::text AS amount
FROM (SELECT account_key, sum(amount) AS total FROM postings GROUP BY account_key) s
FULL JOIN account_balances b ON b.account_key = s.account_key
WHERE COALESCE(s.total, 0) <> COALESCE(b.sum, 0)

ORDER BY 1, 2;
