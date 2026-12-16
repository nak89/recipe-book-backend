BEGIN;
CREATE TABLE public."AccountDeletion" (
  "userId" text PRIMARY KEY,
  "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
  "retryAt" timestamptz(3) NOT NULL DEFAULT now(),
  "completedAt" timestamptz(3),
  attempts integer NOT NULL DEFAULT 0
);
ALTER TABLE public."AccountDeletion" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."AccountDeletion" FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public."AccountDeletion" TO recipe_book_runtime;
GRANT DELETE ON public."RecipeDraftQuota" TO recipe_book_runtime;
CREATE POLICY recipe_book_runtime_access ON public."AccountDeletion" TO recipe_book_runtime USING (true) WITH CHECK (true);

-- A request may already have passed auth when erasure begins. Serialize its
-- write with enrollment, even on another API instance. No FK to auth.users.
CREATE FUNCTION public.guard_account_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id text;
BEGIN
  IF TG_TABLE_NAME = 'RecipeDraftQuota' THEN
    IF NEW.key NOT LIKE '%:user:%' THEN RETURN NEW; END IF;
    owner_id := split_part(NEW.key, ':', 3);
  ELSIF TG_TABLE_NAME = 'RecipeShare' THEN
    SELECT "userId" INTO owner_id FROM public."Recipe" WHERE id = NEW."recipeId";
  ELSE
    owner_id := NEW."userId";
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(owner_id, 0));
  IF EXISTS (SELECT FROM public."AccountDeletion" WHERE "userId" = owner_id) THEN
    RAISE EXCEPTION 'Account closed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DO $$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['Recipe','RecipeShare','MealPlan','GroceryItem','GroceryLine','RecipeDraftQuota'] LOOP
    EXECUTE format('CREATE TRIGGER guard_account_write BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.guard_account_write()', tab);
  END LOOP;
END $$;
COMMIT;
