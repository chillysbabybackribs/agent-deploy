CREATE TYPE "RuntimeType" AS ENUM ('cloud', 'local', 'container');

ALTER TABLE "Agent"
ADD COLUMN "runtimeType" "RuntimeType" NOT NULL DEFAULT 'cloud';
