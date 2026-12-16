-- Existing recipes keep their values. Unknown details stay null.
ALTER TABLE public."Recipe"
  ALTER COLUMN "difficulty" DROP NOT NULL,
  ALTER COLUMN "totalMinutes" DROP NOT NULL,
  ALTER COLUMN "servings" DROP NOT NULL;
