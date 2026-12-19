-- CreateEnum
CREATE TYPE "VerificationClaimStatus" AS ENUM ('PROCESSING', 'COMPLETED');

-- CreateTable
CREATE TABLE "payment_verification_claims" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "normalizedReference" TEXT NOT NULL,
    "provider" "PaymentProvider",
    "branchId" TEXT,
    "status" "VerificationClaimStatus" NOT NULL DEFAULT 'PROCESSING',
    "claimToken" TEXT NOT NULL,
    "claimedByUserId" TEXT,
    "paymentId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_verification_claims_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_verification_claims_expiresAt_idx" ON "payment_verification_claims"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "payment_verification_claims_organizationId_normalizedRefere_key" ON "payment_verification_claims"("organizationId", "normalizedReference");

-- AddForeignKey
ALTER TABLE "payment_verification_claims" ADD CONSTRAINT "payment_verification_claims_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

