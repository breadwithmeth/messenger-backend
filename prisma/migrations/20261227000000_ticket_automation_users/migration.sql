-- Только добавления: существующие данные и поведение не меняются.
ALTER TABLE "User" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "User" ADD COLUMN "lastSeenAt" TIMESTAMP(3);

CREATE TABLE "OrganizationSettings" (
    "organizationId" INTEGER NOT NULL,
    "slaMinutes" INTEGER NOT NULL DEFAULT 15,
    "autoCloseEnabled" BOOLEAN NOT NULL DEFAULT false,
    "autoCloseHours" INTEGER NOT NULL DEFAULT 24,
    "closeResolvedEnabled" BOOLEAN NOT NULL DEFAULT false,
    "closeResolvedHours" INTEGER NOT NULL DEFAULT 24,
    "autoReleaseEnabled" BOOLEAN NOT NULL DEFAULT false,
    "autoReleaseMinutes" INTEGER NOT NULL DEFAULT 60,
    "escalateEnabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OrganizationSettings_pkey" PRIMARY KEY ("organizationId")
);

CREATE TABLE "QuickReply" (
    "id" SERIAL NOT NULL,
    "organizationId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "QuickReply_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "QuickReply_organizationId_idx" ON "QuickReply"("organizationId");
ALTER TABLE "OrganizationSettings" ADD CONSTRAINT "OrganizationSettings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "QuickReply" ADD CONSTRAINT "QuickReply_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
