CREATE TABLE "Runtime" (
  "runtimeId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "machineId" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "capabilities" TEXT[] NOT NULL,
  "lastHeartbeatAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Runtime_pkey" PRIMARY KEY ("runtimeId")
);

ALTER TABLE "Runtime"
ADD CONSTRAINT "Runtime_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Run"
ADD COLUMN "runtimeId" TEXT,
ADD COLUMN "runtimeLeaseExpiresAt" TIMESTAMP(3);

CREATE INDEX "Run_status_runtimeLeaseExpiresAt_idx" ON "Run"("status", "runtimeLeaseExpiresAt");
