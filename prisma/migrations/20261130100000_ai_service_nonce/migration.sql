CREATE TABLE "AiServiceNonce" (
    "id" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "nonceHash" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "menuId" TEXT NOT NULL,
    "expectedBlock" TEXT NOT NULL,
    "expectedMessage" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "recoverExpiresAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AiServiceNonce_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiServiceNonce_environment_nonceHash_key" ON "AiServiceNonce"("environment", "nonceHash");
CREATE INDEX "AiServiceNonce_environment_state_expiresAt_idx" ON "AiServiceNonce"("environment", "state", "expiresAt");
CREATE INDEX "AiServiceNonce_environment_expiresAt_idx" ON "AiServiceNonce"("environment", "expiresAt");

ALTER TABLE "AiServiceNonce" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "AiServiceNonce" FROM anon, authenticated;
