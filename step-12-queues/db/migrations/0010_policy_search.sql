-- 0010: SEARCH BY MEANING. Company policies, one rule per row, each with its embedding.
--
-- An embedding is a list of 1,024 numbers that stands for a text's meaning. Texts that mean
-- the same get similar numbers, so "can I bring back an open box?" lands near the rule
-- "opened items cannot be returned", though they share almost no words.
--
-- pgvector adds the column type for such a list, and the operator <=> (cosine distance:
-- 0 is the same direction, a larger number is further away in meaning).

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
	org_id        text        NOT NULL,
	document_id   bigint      GENERATED ALWAYS AS IDENTITY,
	name          text        NOT NULL CHECK (length(trim(name)) > 0),   -- the name in a citation: returns.md
	title         text        NOT NULL CHECK (length(trim(title)) > 0),
	-- Which model made this document's embeddings. Numbers from two models can't be compared,
	-- so a search only looks at documents embedded with the model it uses for the question.
	embedded_with text        NOT NULL,
	updated_by    text        NOT NULL,
	updated_at    timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, document_id),
	UNIQUE (org_id, name)
);

CREATE TABLE policy_passages (
	org_id      text    NOT NULL,
	document_id bigint  NOT NULL,
	line        integer NOT NULL CHECK (line > 0),  -- the line in the document, so a person can check it
	content     text    NOT NULL CHECK (length(trim(content)) > 0),
	embedding   vector(1024) NOT NULL,  -- as long as bge-m3's list; any other length is refused
	PRIMARY KEY (org_id, document_id, line),
	FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id)
);

-- The same lock as on every business table (0007).
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON policy_documents
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON policy_passages
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO sales_connector;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER, PUBLIC;

-- Products get a sentence that says what they are for, and its embedding. products has its
-- row-level security and its grants already, and new columns are covered by both.
ALTER TABLE products
	ADD COLUMN description           text CHECK (length(trim(description)) > 0),
	ADD COLUMN description_embedding vector(1024),
	ADD COLUMN embedded_with         text,
	ADD CHECK ((description_embedding IS NULL) = (embedded_with IS NULL));

-- For every company that sells the sample products. This changes rows of many companies at
-- once, which works only because the owner bypasses row-level security on Neon.
UPDATE products AS p SET description = d.description
FROM (VALUES
	('Basmati Rice 5kg',       'Long-grain fragrant rice for biryani and pulao at weddings and family dinners.'),
	('Sella Rice 5kg',         'Parboiled rice whose grains stay separate, good for cooking in large pots.'),
	('Chakki Atta 10kg',       'Stone-ground whole wheat flour for making roti, chapati and paratha.'),
	('Cooking Oil 1L',         'Vegetable oil for frying and everyday cooking.'),
	('Desi Ghee 1kg',          'Pure clarified butter that gives halwa, sweets and parathas a rich taste.'),
	('Daal Chana 1kg',         'Split chickpeas, a cheap source of protein for daal and soup.'),
	('Haldi Powder 200g',      'Ground turmeric that gives curry its yellow colour, also stirred into warm milk for a cold.'),
	('Red Chilli Powder 200g', 'Hot ground red chilli that makes food spicy.'),
	('Sugar 1kg',              'White sugar for sweetening tea, desserts and drinks.'),
	('Black Tea 500g',         'Strong black tea leaves for milky chai in the morning.'),
	('Green Tea 100g',         'Light green tea without milk, a low-calorie hot drink after a meal.')
) AS d (name, description)
WHERE p.name = d.name;

-- If the owner could not see the rows, the update above changed nothing without an error.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM products WHERE description IS NOT NULL) THEN
		RAISE EXCEPTION 'No product got a description: does this role bypass row-level security?';
	END IF;
END $$;
