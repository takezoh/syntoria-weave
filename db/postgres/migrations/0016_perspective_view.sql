-- A saved perspective may render as a reading Timeline instead of the Action List.
-- The default `list` view stores nothing, so existing rows keep their null value and
-- every applied migration and recorded receipt remains valid without rewriting.
ALTER TABLE state.perspectives
 ADD COLUMN IF NOT EXISTS view text;
