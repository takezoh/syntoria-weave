-- A saved Perspective may render as a reading Timeline instead of the Item list.
-- The default list stores nothing, so existing rows keep NULL and every
-- applied migration, receipt and delta remains valid without rewriting.
ALTER TABLE perspectives ADD COLUMN view TEXT CHECK (view IS NULL OR view = 'timeline');
