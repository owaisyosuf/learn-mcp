-- 0011: AN INDEX FOR THE NEAREST PASSAGES (HNSW).
--
-- Without it, a search compares the question with every passage of the company: exact, and
-- fast while there are few. HNSW is a map of neighbours that finds the nearest ones by
-- looking at a small part, at the price of now and then missing one. Postgres decides per
-- query which way is cheaper: `npm run explain:search` shows its choice at two sizes.

CREATE INDEX policy_passages_embedding ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- The index holds every company's passages, and the company filter runs AFTER it. The 40
-- nearest passages could all be another company's, and ours would get no answer at all. With
-- an iterative scan, the index keeps looking until it has enough rows that pass the filter.
-- Set on the server's role, so every connection starts with it.
SELECT '[1]'::vector;  -- loads pgvector, so Postgres knows the setting
ALTER ROLE sales_connector SET hnsw.iterative_scan = 'strict_order';
