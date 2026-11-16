-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "scope" TEXT,
    "expires" TIMESTAMP(3),
    "accessToken" TEXT NOT NULL,
    "userId" BIGINT,
    "firstName" TEXT,
    "lastName" TEXT,
    "email" TEXT,
    "accountOwner" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT,
    "collaborator" BOOLEAN DEFAULT false,
    "emailVerified" BOOLEAN DEFAULT false,
    "refreshToken" TEXT,
    "refreshTokenExpires" TIMESTAMP(3),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductMapping" (
    "id" SERIAL NOT NULL,
    "masterProductId" TEXT NOT NULL,
    "childShop" TEXT NOT NULL,
    "childProductId" TEXT NOT NULL,
    "imagesHash" TEXT,
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastStatus" TEXT,
    "lastError" TEXT,

    CONSTRAINT "ProductMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Account" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreConfig" (
    "id" SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "shop" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'child',
    "syncEnabled" BOOLEAN NOT NULL DEFAULT true,
    "syncSchedule" TEXT NOT NULL DEFAULT 'off',
    "inventoryMode" TEXT NOT NULL DEFAULT 'independent',
    "fields" TEXT NOT NULL DEFAULT '{}',
    "lastScheduledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "autoSync" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "StoreConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LocationMapping" (
    "id" SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "masterLocationId" TEXT NOT NULL,
    "childShop" TEXT NOT NULL,
    "childLocationId" TEXT NOT NULL,

    CONSTRAINT "LocationMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncLog" (
    "id" SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "action" TEXT NOT NULL,
    "childShop" TEXT NOT NULL,
    "childProductId" TEXT,
    "masterShop" TEXT,
    "masterProductId" TEXT NOT NULL,
    "productTitle" TEXT,
    "trigger" TEXT NOT NULL,
    "userId" TEXT,
    "userName" TEXT,
    "userEmail" TEXT,
    "message" TEXT,

    CONSTRAINT "SyncLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CollectionAssignment" (
    "id" SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "childShop" TEXT NOT NULL,
    "masterCollectionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollectionAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductAssignment" (
    "id" SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "childShop" TEXT NOT NULL,
    "masterProductId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProductMapping_masterProductId_childShop_key" ON "ProductMapping"("masterProductId", "childShop");

-- CreateIndex
CREATE UNIQUE INDEX "StoreConfig_shop_key" ON "StoreConfig"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "LocationMapping_masterLocationId_childShop_key" ON "LocationMapping"("masterLocationId", "childShop");

-- CreateIndex
CREATE INDEX "SyncLog_createdAt_idx" ON "SyncLog"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CollectionAssignment_childShop_masterCollectionId_key" ON "CollectionAssignment"("childShop", "masterCollectionId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductAssignment_childShop_masterProductId_key" ON "ProductAssignment"("childShop", "masterProductId");

-- AddForeignKey
ALTER TABLE "StoreConfig" ADD CONSTRAINT "StoreConfig_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
